/** 导航沿用浏览器历史和页面就绪事件。已离开旧文档的回执只核对新文档。 */
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserTabRuntime } from '../runtime'
import type { Tab } from '../state'
import { ControlError } from './targets'

export function sameSite(current: string, destination: string): boolean {
  try {
    const a = new URL(current), b = new URL(destination)
    return a.protocol === b.protocol && a.host === b.host && !b.username && !b.password
  } catch { return false }
}

type Navigation = { command: 'reload' | 'back' | 'forward' } | { url: string }
export async function navigateControl(runtime: BrowserTabRuntime, tab: Tab, operation: Navigation,
    source: string, signal: AbortSignal, check: () => void) {
  const { guest, owner, state: { lease, scopeId } } = tab
  if (!guest || !tab.control) throw new ControlError('网页实例或控制权已失效')
  const contents = guest
  const control = tab.control
  const before = tab.document
  const previousUrl = guest.getURL()
  check()
  if ('command' in operation && operation.command !== 'reload') {
    if (operation.command === 'back' && !tab.state.canGoBack || operation.command === 'forward' && !tab.state.canGoForward)
      throw new ControlError('没有相邻历史记录')
    const { entries, index } = runtime.history(owner, lease)
    const nextIndex = index + (operation.command === 'back' ? -1 : 1)
    const next = nextIndex >= 0 ? entries.at(nextIndex) : undefined
    if (!next || index < 0 || !sameSite(source, next.url)) throw new ControlError('历史位置已变化或将离开当前站点')
  }
  const allowed = (url: string) => sameSite(source, url)
  control.allowsNavigation = allowed
  let cleanup = () => {}
  const change = new Promise<void>((resolve, reject) => {
    function abort() { reject(new ControlError('导航已中断，请核对当前页')) }
    function done() {
      if (tab.document !== before || contents.getURL() !== previousUrl) resolve()
    }
    function failed(_event: Electron.Event, _code: number, _reason: string, _url: string, mainFrame: boolean) {
      if (mainFrame) reject(new ControlError('网页加载失败或跳转超出授权范围'))
    }
    cleanup = () => {
      signal.removeEventListener('abort', abort)
      contents.removeListener('did-finish-load', done)
      contents.removeListener('did-navigate-in-page', inPage)
      contents.removeListener('did-fail-load', failed)
    }
    function inPage(_event: Electron.Event, _url: string, mainFrame: boolean) { if (mainFrame) done() }
    signal.addEventListener('abort', abort, { once: true })
    contents.on('did-finish-load', done)
    contents.on('did-navigate-in-page', inPage)
    contents.on('did-fail-load', failed)
  })
  try {
    const dispatch = 'url' in operation
      ? runtime.navigate(owner, lease, operation.url)
      : Promise.resolve(runtime.command(owner, lease, operation.command))
    await Promise.all([dispatch, change])
    check()
    if (!allowed(guest.getURL())) throw new ControlError('实际页面已超出本次授权')
    while (contents.isLoadingMainFrame()) {
      await delay(25, undefined, { signal })
      check()
    }
    try { runtime.referenceContext(owner, lease, scopeId) }
    catch { throw new ControlError('导航已发出，但新页未进入可操作状态，请核对当前页') }
  } finally {
    cleanup()
    if (control.allowsNavigation === allowed) delete control.allowsNavigation
  }
}
