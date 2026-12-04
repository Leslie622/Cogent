/** 浏览器资源身份与文档代次；各责任 owner 共享，不依赖装配器实现。 */
import { BrowserWindow, type DownloadItem, type Session, type WebContents } from 'electron'
import { type BrowserCloseResult, type BrowserDownload, type BrowserHistory, type BrowserState } from '../../../shared/browser'
export interface Profile { id: string; partition: string; session: Session; private: boolean; grants: Map<number, Set<string>>; decisions: Map<string, 'ask' | 'allow' | 'deny'>; certificates: Set<string>; inflight: Map<string, Promise<number>>; lifetime: AbortController }
export interface Tab {
  owner: WebContents
  profile: Profile
  state: BrowserState
  guest?: WebContents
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
export interface Download { profile: Profile; tab?: Tab; item: DownloadItem; state: BrowserDownload; done: boolean }
export interface Prompt { tab: Tab; sender: WebContents; replies: Array<(value: string | null) => void>; timer: ReturnType<typeof setTimeout>; document: number; key?: string }
export interface BrowserRuntimeDeps { getProtectedPorts: () => number[] }