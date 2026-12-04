/** 桌面系统动作属于壳合同，Host只提供受控路径与位置。 */
import type { FileHandle, FileLocation } from '../protocol'

export type FileAction = 'open' | 'reveal' | 'save' | 'editor'

export interface FileActionRequest extends FileHandle {
  action: FileAction
  location?: FileLocation
}
