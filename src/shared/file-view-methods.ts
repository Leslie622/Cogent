/** renderer到main的文件视图合同；可转发读方法复用Host协议。 */
import type { FileViewReadMethods, FileViewOpenResult, FileLocation } from '../protocol'
import type { FileAction } from './file-actions'

/** 系统文件关联应用：id 由 main 生成，renderer 不持有可执行路径或命令。 */
export interface FileApplicationInfo {
  id: string
  name: string
  isDefault: boolean
  /** 系统资源提取的 PNG；失败时缺省，由 UI 用通用图标占位。 */
  iconDataUrl?: string
}

/** 文件动作：既有桌面对话动作 + 用系统关联应用打开。 */
export type FileViewAction = FileAction | 'openWith'

export interface FileViewMethods extends FileViewReadMethods {
  'fileViews.openContext': { params: { scopeId: string; projectId?: string; sessionId?: string; draftId?: string; grantIds?: string[]; pick?: 'file' | 'directory' }; result: FileViewOpenResult }
  'fileViews.openWithApps': { params: { leaseId: string }; result: { apps: FileApplicationInfo[] } }
  'fileViews.captureSlide': {
    params: { leaseId: string; rect: { x: number; y: number; width: number; height: number } }
    result: { data: string; mimeType: 'image/png' }
  }
  'fileViews.action': { params: { leaseId: string; action: FileViewAction; location?: FileLocation; appId?: string }; result: { canceled: boolean } }
}
export type FileViewMethod = keyof FileViewMethods
