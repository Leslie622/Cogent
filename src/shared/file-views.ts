/** 多标签文件能力合同：桌面授权与运行期上下文分离，所有句柄只在本代 Host 有效。 */
import type { FileViewForwardMethod, FileViewRoot } from '../protocol'
import { SENSITIVE_FILE_PART } from './files'
export type {
  FileViewContext,
  FileViewDirectory,
  FileViewEntry,
  FileViewForwardMethod,
  FileViewHostMethods,
  FileViewLease,
  FileViewOpenResult,
  FileViewPreviewPolicy,
  FileViewRead,
  FileViewRoot,
  FileViewSearch,
  FileViewSource,
  OfficePdfRenderResult
} from '../protocol'

export const FILE_VIEWS_CHANNEL = 'fileViews:request'
/** 项目与受管会话根可导航；原生预览授权及改选项目前的草稿目录不进入树和搜索。 */
export function projectFileRoots<T extends FileViewRoot>(roots: readonly T[]): T[] {
  return roots.filter(root => root.kind === 'directory' && root.grantId === undefined && root.navigation !== false)
}
export const FILE_VIEW_PREVIEW_BLOCKED_NAMES = new RegExp(`^\\..+|${SENSITIVE_FILE_PART.source}`, 'i')
export function fileViewPreviewSensitivePath(path: string): boolean { return path.split(/[\\/]/).some(part => FILE_VIEW_PREVIEW_BLOCKED_NAMES.test(part)) }
export const FILE_VIEW_FORWARD_METHODS: FileViewForwardMethod[] = ['fileViews.closeContext', 'fileViews.acquire', 'fileViews.readText', 'fileViews.readChunk', 'fileViews.parseDocument', 'fileViews.inspectSelection', 'fileViews.renderOfficePdf', 'fileViews.release', 'fileViews.listDirectory', 'fileViews.search', 'fileViews.cancel']

export function fileViewObject(raw: unknown): Record<string, unknown> { if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('文件视图参数必须是对象'); return raw as Record<string, unknown> }
export function fileViewString(p: Record<string, unknown>, key: string, allowEmpty = false): string { const value = p[key]; if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > 32768 || value.includes('\0')) throw new Error(`文件视图参数 ${key} 不合法`); return value }

export type { FileViewMethods, FileViewMethod } from './file-view-methods'
