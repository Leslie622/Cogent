/** 主窗口仅负责展示真实标签并回报挂载就绪；不再拦截用户点击或维护防重核对状态。 */
export type ControlNotice = {
  key: string
  sessionId: string
  tabId: string
  lease: string
  title: string
  state: 'open' | 'show' | 'check' | 'probe' | 'end'
  expectedTabId?: string
  previous?: { tabId: string; lease: string }
}
export type ControlResponse = { key: string; action: 'ready' | 'stop' | 'hidden' }
export interface ControlApi {
  subscribe: (listener: (notice: ControlNotice) => void) => () => void
  respond: (answer: ControlResponse) => Promise<void>
}
