/** 主窗口只负责显示真实标签和接收用户交接，不能发送网页执行命令。 */
export type ControlNotice = {
  key: string
  sessionId: string
  tabId: string
  lease: string
  title: string
  state: 'open' | 'show' | 'check' | 'paused' | 'end'
  pendingSince?: number
  previous?: { tabId: string; lease: string }
}
export type ControlResponse = { key: string; action: 'ready' | 'take' | 'resume' | 'stop' | 'hidden' | 'settle' }
export type ControlPending = { action: string; timestamp: number } | null
export interface ControlApi {
  subscribe: (listener: (notice: ControlNotice) => void) => () => void
  respond: (answer: ControlResponse) => Promise<void>
  pending: (sessionId: string, lease: string) => Promise<ControlPending>
  settle: (sessionId: string, lease: string, action: string) => Promise<{ settled: boolean }>
}
