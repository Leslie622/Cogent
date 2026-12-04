/** 文件入口的客户端描述；类型不依赖React组件或具体store。 */
import type { FileReference } from '@shared/files'
import type { OutputTarget } from '@shared/outputs'
export interface FileTabSource { scope: FileLinkScope; target: string; outputTarget?: OutputTarget }
export type FileLinkScope = ({ sessionId: string; turnId?: string; contextId?: never } | { contextId: string; sessionId?: never; turnId?: never }) & {
  refs: readonly FileReference[]
  relativeTo?: string
  preview?: boolean
  workspaceScopeId?: string
  parentSource?: FileTabSource
}
