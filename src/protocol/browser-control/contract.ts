/** 桌面浏览器操作。常规浏览与混合动作序列共用同一零依赖合同，站点实例和输入能力留在桌面。 */
export const BROWSER_TOOLS = ['browser_observe', 'browser_act', 'browser_verify', 'browser_evaluate'] as const
export type BrowserTool = typeof BROWSER_TOOLS[number]
export const isBrowserTool = (name: string): name is BrowserTool => BROWSER_TOOLS.some(tool => name === tool)
export const BROWSER_ACTIONS = [
  'display', 'reveal', 'reload', 'batch',
  'fill', 'select', 'check', 'click',
  'press', 'hover', 'drag', 'scroll',
  'open', 'navigate', 'follow', 'back', 'forward',
  'upload', 'download', 'wait', 'dialog',
  'resize', 'colorScheme', 'close'
] as const
export type BrowserAction = typeof BROWSER_ACTIONS[number]
export const BROWSER_FEATURES = ['mixed-batch', 'action-readback', 'page-results', 'playwright-locator', 'evaluate', 'external-browser'] as const
export type BrowserFeature = typeof BROWSER_FEATURES[number]
export const BROWSER_OPEN_TARGETS = ['builtin', 'chrome', 'edge'] as const
export type BrowserOpenTarget = typeof BROWSER_OPEN_TARGETS[number]
export const BROWSER_OPEN_ENVIRONMENTS = ['default', 'isolated'] as const
export type BrowserOpenEnvironment = typeof BROWSER_OPEN_ENVIRONMENTS[number]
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
export const BROWSER_VIEWPORT_PRESETS = ['desktop', 'tablet', 'mobile'] as const
export type BrowserViewportPreset = typeof BROWSER_VIEWPORT_PRESETS[number]
export const BROWSER_VIEWPORT_ORIENTATIONS = ['portrait', 'landscape'] as const
export type BrowserViewportOrientation = typeof BROWSER_VIEWPORT_ORIENTATIONS[number]

const VIEWPORT_PRESET_SIZES: Record<BrowserViewportPreset, { width: number; height: number }> = {
  desktop: { width: 1280, height: 800 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 }
}

/** 将视口预设与方向解析为真实像素宽高，保持协议层零依赖。 */
export function resolveViewportPreset(preset: BrowserViewportPreset, orientation?: BrowserViewportOrientation): { width: number; height: number } {
  const base = VIEWPORT_PRESET_SIZES[preset]
  if (orientation === undefined) return { ...base }
  const shortSide = Math.min(base.width, base.height)
  const longSide = Math.max(base.width, base.height)
  return orientation === 'portrait'
    ? { width: shortSide, height: longSide }
    : { width: longSide, height: shortSide }
}

/** 将 devServerPort（及可选相对路径）解析为回环开发服务 URL；禁止混入完整外站地址。 */
export function resolveDevServerUrl(port: number, rawPath?: string): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('devServerPort 须为 1 到 65535 的整数')
  const base = `http://127.0.0.1:${port}`
  if (rawPath === undefined || rawPath === '') return `${base}/`
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || /\s/.test(rawPath)) {
    throw new Error('搭配 devServerPort 时 url 仅允许以单个 / 开头的相对路径')
  }
  return new URL(rawPath, base).href
}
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
  | { kind: 'act'; target: string; action: 'open'; url?: string; devServerPort?: number; browser?: BrowserOpenTarget; environment?: BrowserOpenEnvironment; profile?: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'navigate'; url?: string; devServerPort?: number; observation?: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'click'; observation: string; control?: number; x?: number; y?: number; button?: BrowserMouseButton; doubleClick?: boolean; modifiers?: BrowserModifier[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'press'; key: string; observation?: string; control?: number; modifiers?: BrowserModifier[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'hover'; observation: string; control?: number; x?: number; y?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'drag'; observation: string; fromControl?: number; toControl?: number; from?: BrowserPoint; to?: BrowserPoint; steps?: number; modifiers?: BrowserModifier[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'upload'; observation: string; control: number; paths?: string[]; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'download'; observation: string; control: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'follow'; observation: string; control: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'scroll'; observation?: string; delta?: number; deltaX?: number; deltaY?: number; control?: number; x?: number; y?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'wait'; observation?: string; text?: string; urlIncludes?: string; state?: BrowserWaitState; control?: number; role?: string; name?: string; timeoutMs?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'dialog'; decision: BrowserDialogDecision; promptText?: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'resize'; mode?: 'fill' | 'viewport'; preset?: BrowserViewportPreset; orientation?: BrowserViewportOrientation; width?: number; height?: number; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'colorScheme'; scheme: BrowserColorScheme; returnObservation?: BrowserReturnObservation }
  | { kind: 'observe'; target: string; picture?: boolean; savePicture?: boolean; diagnostics?: boolean; aria?: boolean; cursor?: string; textOffset?: number }
  | { kind: 'evaluate'; target: string; expression: string; awaitPromise?: boolean; isolated?: boolean; timeoutMs?: number }
  | { kind: 'act'; target: string; action: 'display'; returnObservation?: BrowserReturnObservation }
  | { kind: 'act'; target: string; action: 'close' }
  | { kind: 'act'; target: string; action: 'reveal' }
  | { kind: 'act'; target: string; action: 'reload' | 'back' | 'forward'; observation?: string; returnObservation?: BrowserReturnObservation }
  | { kind: 'verify'; target: string; observation: string; control: number; property: string; expected: string }

export type BrowserOperation =
  | { type: 'prepare'; command: BrowserCommand }
  | { type: 'execute'; permit: string }

export interface BrowserRequest {
  bindingId: string
  sessionId: string
  runId: string
  requestId: string
  deadline: number
  operation: BrowserOperation
}
export type BrowserReply =
  | { state: 'prepared'; permit: string; summary: string; scope: string }
  | { state: 'done' | 'conflict' | 'pending'; data: string; image?: string }
  | { state: 'blocked'; reason: string; unsent?: true }
export interface BrowserResult { requestId: string; value: BrowserReply }
export interface BrowserControlEvents {
  'browser.control.request': BrowserRequest
  'browser.control.cancel': { bindingId: string; requestId: string }
}
export interface BrowserInterruption { bindingId: string; action: 'cancel' | 'stop' | 'restrict' | 'take' | 'resume' }
export const isBrowserReadOnlyCommand = (command: BrowserCommand): command is Extract<BrowserCommand, { kind: 'observe' | 'verify' }> =>
  command.kind === 'observe' || command.kind === 'verify'
export const browserBlocked = (reason: string): BrowserReply => ({ state: 'blocked', reason })
export const browserLabels = { browser_act: '操作网页', browser_observe: '查看网页', browser_verify: '核对网页效果', browser_evaluate: '执行网页脚本' } as const
