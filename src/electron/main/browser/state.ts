/** 浏览器资源身份与文档代次；各责任 owner 共享，不依赖装配器实现。 */
import { BrowserWindow, type DownloadItem, type Session, type WebContents } from 'electron'
import { type BrowserCloseResult, type BrowserDownload, type BrowserHistory, type BrowserState } from '../../../shared/browser'
import type { BrowserColorScheme } from '../../../protocol'

export interface ControlDiagnostic {
  type: string
  level?: 'error' | 'warning' | 'network'
  message?: string
  line?: number
  url?: string
  status?: number
  method?: string
  durationMs?: number
  redirected?: boolean
  resourceType?: string
  at: number
  document: number
}
export interface ControlTimelineEntry {
  action: string
  detail: string
  at: number
  document: number
  ok: boolean
}
export interface Profile { id: string; partition: string; session: Session; private: boolean; grants: Map<number, Set<string>>; decisions: Map<string, 'ask' | 'allow' | 'deny'>; certificates: Set<string>; inflight: Map<string, Promise<number>>; lifetime: AbortController }
export interface Tab {
  owner: WebContents
  profile: Profile
  state: BrowserState
  guest?: WebContents
  control?: { cancel: (reason?: string) => void; stop: () => void; busy?: boolean; navigating?: boolean; agentInputUntil?: number }
  /** 目标页面是否挂载了宿主原生桥（如未来 IM3 preload），用于 browser_evaluate 默认执行世界选择。 */
  hasNativeBridge?: boolean
  controlEffects?: { source: WebContents; actionId: string; publish: (effect: PageEffect) => void }
  visibilityRevision?: number
  colorScheme?: BrowserColorScheme
  controlDiagnostics?: ControlDiagnostic[]
  controlTimeline?: ControlTimelineEntry[]
  /** 本轮文档内经 secretRef 填入的控件语义身份（观察回读不暴露其值，导航后按 document 失效） */
  secretFields?: { document: number; identities: Set<string> }
  attaching: boolean
  document: number
  closing?: Promise<BrowserCloseResult>
  closeAttempt?: { canceled: boolean }
  closeResult?: (result: BrowserCloseResult) => void
  cleanup: (() => void)[]
  popups: Set<BrowserWindow>
  previewPath?: string
  previewRequest?: symbol
  restored?: BrowserHistory & { pending?: number; nativeIndex: number }
}
export type PageOpening = { kind: 'tab'; tabId: string; disposition: 'foreground' | 'background' } | { kind: 'popup' }
export type PageEffect = PageOpening | { kind: 'download'; item: BrowserDownload }
export interface Download { profile: Profile; tab?: Tab; item: DownloadItem; state: BrowserDownload; browserActionId?: string; done: boolean }
export interface Prompt { tab: Tab; sender: WebContents; kind: 'prompt' | 'alert' | 'confirm' | 'authentication'; message: string; defaultValue: string; replies: Array<(value: string | null) => void>; timer: ReturnType<typeof setTimeout>; document: number; key?: string }
export interface BrowserRuntimeDeps {
  getProtectedPorts: () => number[]
  authorizeUploadPaths?: (paths: readonly string[]) => Promise<void>
}

/** 记录经安全凭据填入的控件身份：只影响观察回读脱敏，不修改网页 DOM。 */
export function markSecretField(tab: Tab, identity: string): void {
  if (tab.secretFields?.document !== tab.document) tab.secretFields = { document: tab.document, identities: new Set() }
  tab.secretFields.identities.add(identity)
}

export function isSecretField(tab: Tab | undefined, identity: string): boolean {
  if (tab === undefined) return false
  const secretFields = tab.secretFields
  return secretFields !== undefined && secretFields.document === tab.document && secretFields.identities.has(identity)
}
