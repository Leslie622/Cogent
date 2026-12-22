/** 桌面浏览器操作。常规浏览与混合动作序列共用同一零依赖合同，站点实例和输入能力留在桌面。 */
export const BROWSER_TOOLS = ['browser_observe', 'browser_act', 'browser_verify'] as const
export type BrowserTool = typeof BROWSER_TOOLS[number]
export const isBrowserTool = (name: string): name is BrowserTool => BROWSER_TOOLS.some(tool => name === tool)
export const BROWSER_ACTIONS = [
  'display', 'reveal', 'reload', 'batch',
  'fill', 'select', 'check', 'click',
  'press', 'hover', 'drag', 'scroll',
  'open', 'navigate', 'follow', 'back', 'forward',
  'upload', 'download', 'wait', 'dialog',
  'resize', 'colorScheme'
] as const
export type BrowserAction = typeof BROWSER_ACTIONS[number]
export const BROWSER_FEATURES = ['mixed-batch', 'action-readback', 'page-results'] as const
export type BrowserFeature = typeof BROWSER_FEATURES[number]
export const BROWSER_MODIFIERS = ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'] as const
export type BrowserModifier = typeof BROWSER_MODIFIERS[number]
export const BROWSER_MOUSE_BUTTONS = ['left', 'right', 'middle'] as const
export type BrowserMouseButton = typeof BROWSER_MOUSE_BUTTONS[number]
export const BROWSER_COLOR_SCHEMES = ['light', 'dark', 'system'] as const
export type BrowserColorScheme = typeof BROWSER_COLOR_SCHEMES[number]
export const BROWSER_WAIT_STATES = ['domcontentloaded', 'load', 'changed', 'visible', 'hidden'] as const
export type BrowserWaitState = typeof BROWSER_WAIT_STATES[number]
export const BROWSER_DIALOG_DECISIONS = ['accept', 'dismiss'] as const
export type BrowserDialogDecision = typeof BROWSER_DIALOG_DECISIONS[number]
export const BROWSER_RETURN_OBSERVATIONS = ['summary', 'full', 'none'] as const
export type BrowserReturnObservation = typeof BROWSER_RETURN_OBSERVATIONS[number]
export interface BrowserPoint { x: number; y: number }
export interface BrowserCapabilities { version: 1; actions: BrowserAction[]; features?: BrowserFeature[] }
export interface BrowserPresentation {
  state: 'visible' | 'background' | 'unknown'
  visibleTarget?: string
}
export type BrowserDispatch = 'unsent' | 'sent' | 'unknown'
export type BrowserReadback = 'ready' | 'pending' | 'unavailable' | 'skipped'

export type BrowserStep =
  | { op: 'fill'; control: number; value: string; secret?: boolean }
  | { op: 'select'; control: number; value: string }
  | { op: 'check'; control: number; checked: boolean }
  | { op: 'click'; control?: number; x?: number; y?: number; button?: BrowserMouseButton; doubleClick?: boolean; modifiers?: BrowserModifier[] }
  | { op: 'hover'; control?: number; x?: number; y?: number }
  | { op: 'press'; key: string; control?: number; modifiers?: BrowserModifier[] }
  | { op: 'drag'; fromControl?: number; toControl?: number; from?: BrowserPoint; to?: BrowserPoint; steps?: number; modifiers?: BrowserModifier[] }
  | { op: 'scroll'; delta?: number; deltaX?: number; deltaY?: number; control?: number; x?: number; y?: number }
  | { op: 'wait'; text?: string; urlIncludes?: string; state?: BrowserWaitState; control?: number; role?: string; name?: string; timeoutMs?: number }

export type BrowserCommand =
  | { kind: 'act'; target: string; action: 'batch'; observation: string; steps: BrowserStep[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'fill'; observation: string; control: number; value: string; secret?: boolean; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'select'; observation: string; control: number; value: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'check'; observation: string; control: number; checked: boolean; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'open'; url?: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'navigate'; url: string; observation?: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'click'; observation: string; control?: number; x?: number; y?: number; button?: BrowserMouseButton; doubleClick?: boolean; modifiers?: BrowserModifier[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'press'; key: string; observation?: string; control?: number; modifiers?: BrowserModifier[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'hover'; observation: string; control?: number; x?: number; y?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'drag'; observation: string; fromControl?: number; toControl?: number; from?: BrowserPoint; to?: BrowserPoint; steps?: number; modifiers?: BrowserModifier[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'upload'; observation: string; control: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'download'; observation: string; control: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'follow'; observation: string; control: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'scroll'; observation?: string; delta?: number; deltaX?: number; deltaY?: number; control?: number; x?: number; y?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'wait'; observation?: string; text?: string; urlIncludes?: string; state?: BrowserWaitState; control?: number; role?: string; name?: string; timeoutMs?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'dialog'; decision: BrowserDialogDecision; promptText?: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'resize'; mode?: 'fill' | 'viewport'; width?: number; height?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'colorScheme'; scheme: BrowserColorScheme; returnObservation?: BrowserReturnObservation }
  | { kind: 'observe'; target: string; picture?: boolean; savePicture?: boolean; diagnostics?: boolean; cursor?: string; textOffset?: number }
  | { kind: 'act'; target: string; action: 'display'; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'reveal' }
  | { kind: 'act'; target: string; action: 'reload' | 'back' | 'forward'; observation?: string; returnObservation?: BrowserReturnObservation }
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
export interface BrowserInterruption { bindingId: string; action: 'cancel' | 'stop' | 'restrict' | 'settle' | 'take' | 'resume'; record?: string }
export type BrowserPendingState = { action: string; timestamp: number } | null
export const browserBlocked = (reason: string): BrowserReply => ({ state: 'blocked', reason })
export const browserLabels = { browser_act: '操作内置网页', browser_observe: '查看内置网页', browser_verify: '核对网页效果' } as const
