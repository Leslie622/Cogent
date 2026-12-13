/** 原生交互由实例登记父页；迁移不得在系统模态操作尚未结束时销毁其父容器。 */
import { dialog, type BaseWindow } from 'electron'
import { desktopInstance } from './context'

function modal<T>(operation: () => Promise<T>): Promise<T> {
  const instance = desktopInstance()
  const contents = instance && [...instance.contents].find(item => !item.isDestroyed())
  return instance && contents ? instance.withModal(contents, operation) : operation()
}
export function showOpenDialog(parent: BaseWindow, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue>
export function showOpenDialog(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue>
export function showOpenDialog(parent: BaseWindow | Electron.OpenDialogOptions, options?: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
  return modal(() => options ? dialog.showOpenDialog(parent as BaseWindow, options) : dialog.showOpenDialog(parent as Electron.OpenDialogOptions))
}
export function showSaveDialog(parent: BaseWindow, options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue>
export function showSaveDialog(options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue>
export function showSaveDialog(parent: BaseWindow | Electron.SaveDialogOptions, options?: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> {
  return modal(() => options ? dialog.showSaveDialog(parent as BaseWindow, options) : dialog.showSaveDialog(parent as Electron.SaveDialogOptions))
}
export function showMessageBox(parent: BaseWindow, options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue>
export function showMessageBox(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue>
export function showMessageBox(parent: BaseWindow | Electron.MessageBoxOptions, options?: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return modal(() => options ? dialog.showMessageBox(parent as BaseWindow, options) : dialog.showMessageBox(parent as Electron.MessageBoxOptions))
}
