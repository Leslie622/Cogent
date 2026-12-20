/** 桌面浏览器操作。只有编号进入模型参数，站点、实例和输入能力留在桌面。 */
export const BROWSER_TOOLS = ['browser_observe', 'browser_act', 'browser_verify'] as const
export type BrowserTool = typeof BROWSER_TOOLS[number]
export const isBrowserTool = (name: string): name is BrowserTool => BROWSER_TOOLS.some(tool => name === tool)
export const BROWSER_ACTIONS = ['display', 'reload', 'reveal', 'batch', 'click', 'scroll', 'open', 'follow', 'back', 'forward', 'upload', 'download'] as const
export type BrowserAction = typeof BROWSER_ACTIONS[number]
export interface BrowserCapabilities { version: 1; actions: BrowserAction[] }

export type BrowserStep =
  | { op: 'fill' | 'select'; control: number; value: string }
  | { op: 'check'; control: number; checked: boolean }
export type BrowserCommand =
  | { kind: 'act'; target: string; action: 'batch'; observation: string; steps: BrowserStep[] }
  | { kind: 'act'; target: string; action: 'open' }
  | { kind: 'act'; target: string; action: 'click'; observation: string; control: number }
  | { kind: 'act'; target: string; action: 'upload'; observation: string; control: number }
  | { kind: 'act'; target: string; action: 'download'; observation: string; control: number }
  | { kind: 'act'; target: string; action: 'follow'; observation: string; control: number }
  | { kind: 'act'; target: string; action: 'scroll'; observation: string; delta: number }
  | { kind: 'observe'; target: string; picture?: boolean; diagnostics?: boolean; cursor?: string }
  | { kind: 'act'; target: string; action: 'display' | 'reveal' }
  | { kind: 'act'; target: string; action: 'reload' | 'back' | 'forward'; observation: string }
  | { kind: 'verify'; target: string; observation: string; control: number; property: string; expected: string }

export type BrowserOperation =
  | { type: 'prepare'; command: BrowserCommand }
  | { type: 'execute'; permit: string; actionId?: string; pending?: { action: string; timestamp: number } }

export interface BrowserRequest {
  bindingId: string
  sessionId: string
  runId: string
  requestId: string
  deadline: number
  operation: BrowserOperation
}
export type BrowserReply =
  | { state: 'prepared'; permit: string; summary: string; scope: string; site?: string; object?: string }
  | { state: 'done' | 'conflict' | 'pending'; data: string; image?: string }
  | { state: 'blocked'; reason: string; unsent?: true }
export interface BrowserResult { requestId: string; value: BrowserReply }
export interface BrowserControlEvents {
  'browser.control.request': BrowserRequest
  'browser.control.cancel': { bindingId: string; requestId: string }
}
export interface BrowserInterruption { bindingId: string; action: 'take' | 'resume' | 'stop' | 'restrict' | 'settle'; record?: string }
export type BrowserPendingState = { action: string; timestamp: number } | null
export const browserBlocked = (reason: string): BrowserReply => ({ state: 'blocked', reason })
export const browserLabels = { browser_act: '操作内置网页', browser_observe: '查看内置网页', browser_verify: '核对网页效果' } as const
