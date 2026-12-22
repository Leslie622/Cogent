/** 展示请求绑定工作区和租约。不拦截用户手势、不劫持页面 Escape，仅核实标签挂载与可见区域。 */
import { create } from 'zustand'
import type { ControlNotice, ControlResponse } from '@shared/browser/control'
import { useWorkspaceStore } from '@/stores/workspace'
import { useUiStore } from '@/stores/ui'

type State = { notice: ControlNotice | null; previous?: ControlNotice['previous'] }
export const useBrowserControl = create<State>(() => ({ notice: null }))
const current = () => useBrowserControl.getState().notice
const pane = (lease: string) => Array.from(document.querySelectorAll<HTMLElement>('[data-browser-lease]')).find(el => el.dataset.browserLease === lease)

export function respondControl(notice: ControlNotice, action: ControlResponse['action']) {
  if (current() !== notice) return
  void window.cogent.browserControl?.respond({ key: notice.key, action }).catch(() => {
    if (current() === notice) useBrowserControl.setState({ notice: null })
  })
}

function visible(notice: ControlNotice) {
  const store = useWorkspaceStore.getState()
  const scope = Object.hasOwn(store.scopes, notice.sessionId) ? store.scopes[notice.sessionId] : undefined
  return store.activeScopeId === notice.sessionId && scope?.activeId === notice.tabId && !scope.collapsed &&
    !store.autoCollapsed && useUiStore.getState().view === 'home' && !document.hidden
}

function confirm(notice: ControlNotice) {
  const target = notice.state === 'open'
    ? [...document.querySelectorAll<HTMLElement>('[data-browser-pane]')].find(el => el.dataset.browserPane === notice.tabId)
    : pane(notice.lease)
  const surface = target?.querySelector('[data-browser-surface]')
  if (!visible(notice) || !surface) return false
  const { x, y, width, height } = surface.getBoundingClientRect()
  if (width <= 0 || height <= 0) return false
  const cx = Math.min(window.innerWidth - 1, Math.max(0, x + width * 0.5))
  const cy = Math.min(window.innerHeight - 1, Math.max(0, y + height * 0.5))
  const hit = document.elementFromPoint(cx, cy)
  return Boolean(hit && surface.contains(hit))
}

export function subscribeBrowserControl() {
  const api = window.cogent.browserControl
  if (!api) return
  let frame = 0
  const off = api.subscribe(notice => {
    if (notice.state === 'probe') {
      void api.respond({ key: notice.key, action: confirm(notice) ? 'ready' : 'hidden' }).catch(() => {})
      return
    }
    const last = current()
    if (notice.state === 'end') {
      if (last?.key === notice.key) useBrowserControl.setState({ notice: null, previous: notice.previous })
      return
    }
    const store = useWorkspaceStore.getState()
    const selected = Object.hasOwn(store.scopes, notice.sessionId) ? store.scopes[notice.sessionId].activeId : null
    if (notice.expectedTabId && selected !== notice.expectedTabId && selected !== notice.tabId) {
      void api.respond({ key: notice.key, action: 'hidden' }).catch(() => {})
      return
    }
    if (notice.state === 'open' && store.activeScopeId === notice.sessionId &&
        useUiStore.getState().view === 'home' && !document.hidden) {
      store.openBrowser('', undefined, notice.sessionId, false, notice.tabId)
    }
    const tab = Object.hasOwn(useWorkspaceStore.getState().scopes, notice.sessionId) ? useWorkspaceStore.getState().scopes[notice.sessionId].tabs.find(t => t.id === notice.tabId) : undefined
    if (store.activeScopeId !== notice.sessionId || tab?.kind !== 'browser' || tab.privateGroupId !== undefined ||
        useUiStore.getState().view !== 'home' || (notice.state !== 'open' && pane(notice.lease)?.dataset.browserPane !== notice.tabId)) {
      void api.respond({ key: notice.key, action: 'hidden' }).catch(() => {})
      return
    }
    if (notice.state === 'show') store.activate(notice.tabId)
    useBrowserControl.setState({ notice, previous: notice.previous })
    cancelAnimationFrame(frame)
    let attempts = 0
    const ready = () => {
      if (current() !== notice) return
      if (++attempts > 1 && confirm(notice)) respondControl(notice, 'ready')
      else if (attempts > 15 || !visible(notice)) respondControl(notice, 'hidden')
      else frame = requestAnimationFrame(ready)
    }
    frame = requestAnimationFrame(ready)
  })
  const check = () => {
    const notice = current()
    if (notice && !visible(notice)) respondControl(notice, 'hidden')
  }
  const unwatch = useWorkspaceStore.subscribe(check)
  const unwatchView = useUiStore.subscribe(check)
  return () => {
    off()
    unwatch()
    unwatchView()
    cancelAnimationFrame(frame)
    useBrowserControl.setState({ notice: null, previous: undefined })
  }
}

export function returnToPrevious() {
  const { previous } = useBrowserControl.getState()
  if (!previous || pane(previous.lease)?.dataset.browserPane !== previous.tabId) return
  useWorkspaceStore.getState().activate(previous.tabId)
  useBrowserControl.setState({ previous: undefined })
}
