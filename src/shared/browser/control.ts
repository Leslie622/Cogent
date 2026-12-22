/** 主窗口仅负责展示真实标签、回报挂载就绪以及回合外历史记录核对；不再拦截用户点击或进入等待交还态。 */
export type ControlNotice = {
  key: string
  sessionId: string
  tabId: string
  lease: string
  title: string
  state: 'open' | 'show' | 'check' | 'probe' | 'end'
  pendingSince?: number
  expectedTabId?: string
  previous?: { tabId: string; lease: string }
}
export type ControlResponse = { key: string; action: 'ready' | 'stop' | 'hidden' | 'settle' }
export type ControlPending = { action: string; timestamp: number } | null
export interface ControlApi {
  subscribe: (listener: (notice: ControlNotice) => void) => () => void
  respond: (answer: ControlResponse) => Promise<void>
  pending: (sessionId: string, lease: string) => Promise<ControlPending>
  settle: (sessionId: string, lease: string, action: string) => Promise<{ settled: boolean }>
}
