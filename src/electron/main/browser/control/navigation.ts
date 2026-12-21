/** 导航沿用浏览器历史和页面就绪事件。放行合法 http(s) 跳转与跨域重定向，不按域名硬锁。 */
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
    _source: string, signal: AbortSignal, check: () => void) {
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
    if (!next || index < 0 || !runtime.controlUrl(next.url)) throw new ControlError('历史位置已变化或目标地址不可浏览')
  }
  if ('url' in operation && !runtime.controlUrl(operation.url)) {
    throw new ControlError('目标地址的协议或受保护端口不允许打开')
  }
  control.navigating = true
  let cleanup = () => {}
  const change = new Promise<void>((resolve, reject) => {
    function abort() { reject(new ControlError('导航已中断，请核对当前页')) }
    function done() {
      if (tab.document !== before || contents.getURL() !== previousUrl) resolve()
    }
    function failed(_event: Electron.Event, code: number, reason: string, _url: string, mainFrame: boolean) {
      if (mainFrame && code !== -3) reject(new ControlError(`网页加载失败：${reason}（${code}）`))
    }
    function inPage(_event: Electron.Event, _url: string, mainFrame: boolean) { if (mainFrame) done() }
    cleanup = () => {
      signal.removeEventListener('abort', abort)
      contents.removeListener('did-finish-load', done)
      contents.removeListener('did-navigate-in-page', inPage)
      contents.removeListener('did-fail-load', failed)
    }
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
    while (contents.isLoadingMainFrame()) {
      await delay(25, undefined, { signal })
      check()
    }
    try { runtime.controlContext(owner, lease, scopeId, { requireActive: true, requireFocused: false, requireIdle: false }) }
    catch { throw new ControlError('导航已发出，但新页未进入可操作状态，请核对当前页') }
  } finally {
    cleanup()
    control.navigating = false
  }
}
