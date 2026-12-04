/** files领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { OutputTarget } from './outputs'

// ———— 文件与产物 ————

export interface FileContext {
  version: 1
  turnId: string
  userEntryId: string
  cwd: string
  roots: string[]
  platform: string
}

export interface FileLocation {
  line: number
  column?: number
  endLine?: number
}

export interface FileReference {
  path: string
  turnId?: string
}

export type FileKind =
  'text' | 'markdown' | 'image' | 'pdf' | 'office' | 'audio' | 'video' | 'directory' | 'other'

export interface FileDescriptor {
  /** Host 按真实目标计算；显示路径仍保留用户使用的别名。 */
  canonicalKey?: string
  fileId: string
  serviceId: string
  path: string
  name: string
  kind: FileKind
  mime: string
  size: number
  version: string
  location?: FileLocation
  locationWarning?: string
  source: 'saved' | 'current-workspace'
  delivery?: { sourcePath: string; confirmedAt: number; target: OutputTarget }
}

export interface FileHandle {
  sessionId: string
  fileId: string
}

export interface FileRead extends FileHandle {
  version: string
  operationId: string
}

export interface ParsedFile {
  text: string
  source: string
  warnings: string[]
  nextCursor?: number
  total?: number
  requiresVisual?: boolean
}

export interface FileMethods {
  'files.resolve': {
    params: { sessionId: string; turnId?: string; rawTarget: string; relativeTo?: string }
    result: FileDescriptor
  }
  'files.readText': {
    params: FileRead & { offset?: number }
    result: { text: string; encoding: string; nextOffset?: number }
  }
  'files.readChunk': {
    params: FileRead & { offset: number; length: number }
    result: { base64: string; nextOffset: number; done: boolean }
  }
  'files.parseDocument': {
    params: FileRead & { cursor: number; sheet?: string; range?: string }
    result: ParsedFile
  }
  'files.cancel': { params: { sessionId: string; operationId: string; fileId?: string }; result: { ok: true } }
}

/** main 专用能力不在 renderer 白名单；实际系统动作前再次复核目标。 */
export interface FileInternalMethods {
  'files.actionTarget': {
    params: FileHandle
    result: { path: string; name: string; kind: FileKind }
  }
}
