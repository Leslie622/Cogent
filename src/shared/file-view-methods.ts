/** renderer到main的文件视图合同；可转发读方法复用Host协议。 */
import type { FileViewReadMethods, FileViewOpenResult, FileLocation } from '../protocol'
import type { FileAction } from './file-actions'
export interface FileViewMethods extends FileViewReadMethods {
  'fileViews.openContext': { params: { scopeId: string; projectId?: string; sessionId?: string; grantIds?: string[]; pick?: 'file' | 'directory' }; result: FileViewOpenResult }
  'fileViews.action': { params: { leaseId: string; action: FileAction; location?: FileLocation }; result: { canceled: boolean } }
}
export type FileViewMethod = keyof FileViewMethods
