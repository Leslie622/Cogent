/** file-views领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { OutputTarget } from './outputs'
import type { InspectSheetSelection, SheetInspection } from './workspace-context/sheet-selection'
import type { FileDescriptor, FileMethods, ParsedFile } from './files'

// ———— 文件视图 ————

export interface FileViewRoot { id: string; path: string; name: string; kind: 'file' | 'directory'; grantId?: string; navigation?: false }

export interface FileViewContext { contextId: string; generation: number; roots: FileViewRoot[]; selectedPaths: string[]; grantIds: string[]; canceled: false }

export type FileViewOpenResult = FileViewContext | { canceled: true; selectedPaths: [] }

export interface FileViewEntry { id: string; rootId: string; path: string; relativePath: string; name: string; kind: 'file' | 'directory'; symlink: boolean; blockedReason?: string }

export interface FileViewDirectory { entries: FileViewEntry[]; generation: number; complete: boolean; nextCursor?: string; truncated: boolean; warning?: string }

export interface FileViewSearch { entries: FileViewEntry[]; generation: number; complete: boolean; nextCursor?: string; scanned: number; paused: boolean; truncated: boolean; warnings: string[] }

export type FileViewSource =
  | { kind: 'session'; sessionId: string; turnId?: string; rawTarget: string; relativeTo?: string }
  | { kind: 'output'; target: OutputTarget }
  | { kind: 'context'; contextId: string; path: string; relativeTo?: string }

/** managedRoot 只由Host在网页入口克隆时派生；后续传回的同名字段仍须按父lease活owner复核。 */
export interface FileViewLease { leaseId: string; descriptor: FileDescriptor; canonicalKey: string; ownerId: string; managedRoot?: { path: string; realPath: string } }

export interface FileViewRead { leaseId: string; version: string; operationId: string }

/** 仅main经可信选择生成；renderer不能提交路径来扩大网页资源授权。 */
export interface FileViewPreviewPolicy { root: { path: string; realPath: string }; blockedRoots: string[]; managedRoot?: { path: string; realPath: string } }

export type OfficePdfRenderResult = { ok: true; base64: string; bytes: number; backend: string } | { ok: false; reason: string }

export interface FileViewReadMethods {
  'fileViews.closeContext': { params: { contextId: string }; result: { ok: true } }
  'fileViews.acquire': { params: { source: FileViewSource; operationId: string }; result: FileViewLease }
  'fileViews.readText': { params: FileViewRead & { offset?: number }; result: FileMethods['files.readText']['result'] }
  'fileViews.readChunk': { params: FileViewRead & { offset: number; length: number }; result: FileMethods['files.readChunk']['result'] }
  'fileViews.parseDocument': { params: FileViewRead & { cursor: number; sheet?: string; range?: string }; result: ParsedFile }
  'fileViews.inspectSelection': { params: FileViewRead & InspectSheetSelection; result: SheetInspection }
  'fileViews.renderOfficePdf': { params: FileViewRead; result: OfficePdfRenderResult }
  'fileViews.release': { params: { leaseId: string }; result: { ok: true } }
  'fileViews.listDirectory': { params: { contextId: string; directoryId: string; cursor?: string; limit?: number; operationId: string; refresh?: boolean }; result: FileViewDirectory }
  'fileViews.search': { params: { contextId: string; query: string; includeIgnored?: boolean; cursor?: string; limit?: number; operationId: string }; result: FileViewSearch }
  'fileViews.cancel': { params: { operationId: string; contextId?: string }; result: { ok: true } }
}

export type FileViewForwardMethod = keyof FileViewReadMethods

export type FileViewHostMethods = {
  [K in FileViewForwardMethod]: { params: FileViewReadMethods[K]['params'] & { windowId: number; windowEpoch?: number }; result: FileViewReadMethods[K]['result'] }
} & {
  'fileViews.registerContext': { params: { windowId: number; windowEpoch?: number; scopeId: string; roots: FileViewRoot[] }; result: FileViewContext }
  'fileViews.resetWindow': { params: { windowId: number; windowEpoch: number }; result: { ok: true } }
  'fileViews.releaseWindow': { params: { windowId: number }; result: { ok: true } }
  'fileViews.cloneLease': { params: { windowId: number; leaseId: string }; result: FileViewLease }
  'fileViews.previewResource': { params: { windowId: number; leaseId: string; relativePath: string; policy?: FileViewPreviewPolicy }; result: FileViewLease }
  'fileViews.actionTarget': { params: { windowId: number; windowEpoch?: number; leaseId: string; current?: boolean }; result: { path: string; name: string; kind: FileDescriptor['kind'] } }
}
