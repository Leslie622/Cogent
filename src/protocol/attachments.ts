/** attachments领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { ComposerDraft } from './workspace-context/draft'


// ———— 附件 ————

export interface AttachmentRef {
  id: string
  name: string
  size: number
  mime: string
  sha256: string
}

export type AttachmentMetadata = Pick<AttachmentRef, 'name' | 'size' | 'mime'>

export type DirectoryOwner = { kind: 'draft'; draftId: string } | { kind: 'session'; sessionId: string; turnId: string }

/** 路径用于展示；访问使用 Host 登记的 id + owner。可选字段仅兼容旧磁盘资料。 */
export interface DirectoryRef { kind: 'directory'; name: string; path: string; id?: string; owner?: DirectoryOwner }

export type AttachmentPathInfo = AttachmentMetadata | DirectoryRef

export interface AttachmentRejection { name: string; reason: string }

export interface AttachmentDraft {
  id: string
  text: string
  attachments: AttachmentRef[]
  directories?: DirectoryRef[]
  composer?: ComposerDraft
  composerUnavailable?: true
  issues?: string[]
  /** 已经原生登记、尚未被草稿保存确认的目录；用于跨回包恢复。 */
  pendingDirectories?: DirectoryRef[]
}

export type MediaCapability = 'image' | 'video' | 'document'

export interface MediaBinding {
  server: string
  tool: string
  pathArgument: string
  questionArgument: string
  pagesArgument?: string
  formats: string[]
  maxBytes?: number
  audio?: boolean
}

export type MediaBindings = Partial<Record<MediaCapability, MediaBinding>>

export interface AttachmentMethods {
  'attachments.describe': { params: { path: string }; result: AttachmentPathInfo }
  'attachments.importPath': { params: { path: string; operationId?: string; draftId?: string }; result: AttachmentRef }
  /** 仅 main 可由原生选择登记目录；renderer 只能按已登记身份复查。 */
  'attachments.registerDirectory': { params: { draftId: string; path: string; expectedRealPath?: string }; result: DirectoryRef }
  'attachments.directory': { params: { id: string; owner: DirectoryOwner }; result: DirectoryRef }
  'attachments.directoryTarget': { params: { id: string; owner: DirectoryOwner }; result: { path: string } }
  'attachments.releaseDirectory': { params: { id: string; draftId: string }; result: { ok: true } }
  'attachments.begin': { params: { name: string; size: number; mime: string; draftId?: string }; result: { id: string } }
  'attachments.chunk': { params: { id: string; base64: string }; result: { ok: true } }
  'attachments.finish': { params: { id: string }; result: AttachmentRef }
  'attachments.cancel': { params: { id: string }; result: { ok: true } }
  'attachments.release': { params: { id: string }; result: { ok: true } }
  'attachments.exists': { params: { id: string }; result: { ref: AttachmentRef } }
  'attachments.resolve': { params: { id: string }; result: { ref: AttachmentRef; path: string } }
  'attachments.copyToDraft': { params: { id: string; draftId: string; sessionId: string }; result: AttachmentRef }
  'attachments.draft': { params: { id: string }; result: AttachmentDraft }
  'attachments.saveDraft': { params: { id: string; text: string; attachmentIds: string[]; directories?: DirectoryRef[]; composer?: ComposerDraft }; result: { ok: true; composerRevision?: number } }
  'attachments.media': { params: Record<string, never>; result: MediaBindings }
  'attachments.saveMedia': { params: { bindings: MediaBindings }; result: { ok: true } }
}
