/** 展示请求绑定工作区和租约。手动切走即撤销，迟到的布局确认不能交还控制权。 */
import { create } from 'zustand'
import type { ControlNotice, ControlResponse } from '@shared/browser-control'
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
  const shield = target?.querySelector('[data-browser-shield]')
  if (!visible(notice) || !surface || !shield) return false
  const { x, y, width, height } = surface.getBoundingClientRect()
  return width > 0 && height > 0 && [[0.5, 0.5], [0.05, 0.05], [0.95, 0.95]].every(([a, b]) =>
    document.elementFromPoint(x + width * a, y + height * b) === shield)
}

export function subscribeBrowserControl() {
  const api = window.cogent.browserControl
  if (!api) return
  let frame = 0
  const off = api.subscribe(notice => {
    const last = current()
    if (notice.state === 'end') {
      if (last?.key === notice.key) useBrowserControl.setState({ notice: null, previous: notice.previous })
      return
    }
    if (notice.state === 'paused') {
      useBrowserControl.setState({ notice })
      return
    }
    const store = useWorkspaceStore.getState()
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
    if (notice && notice.state !== 'paused' && !visible(notice)) respondControl(notice, 'hidden')
  }
  const unwatch = useWorkspaceStore.subscribe(check)
  const unwatchView = useUiStore.subscribe(check)
  const escape = (event: KeyboardEvent) => {
    const notice = current()
    if (notice && event.key === 'Escape' && !event.isComposing) {
      event.preventDefault()
      event.stopPropagation()
      respondControl(notice, 'stop')
    }
  }
  window.addEventListener('keydown', escape, true)
  return () => {
    off()
    unwatch()
    unwatchView()
    cancelAnimationFrame(frame)
    window.removeEventListener('keydown', escape, true)
    useBrowserControl.setState({ notice: null, previous: undefined })
  }
}

export function returnToPrevious() {
  const { previous, notice } = useBrowserControl.getState()
  if (!previous || pane(previous.lease)?.dataset.browserPane !== previous.tabId) return
  if (notice) respondControl(notice, 'take')
  useWorkspaceStore.getState().activate(previous.tabId)
  useBrowserControl.setState({ previous: undefined })
}
