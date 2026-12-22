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
  control?: { cancel: (reason?: string) => void; stop: () => void; busy?: boolean; navigating?: boolean }
  controlEffects?: { source: WebContents; actionId: string; publish: (effect: PageEffect) => void }
  visibilityRevision?: number
  colorScheme?: BrowserColorScheme
  controlDiagnostics?: ControlDiagnostic[]
  controlTimeline?: ControlTimelineEntry[]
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
export interface BrowserRuntimeDeps { getProtectedPorts: () => number[] }
