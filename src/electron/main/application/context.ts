/** 桌面实例边界：独立壳与 IM3 适配共用业务模块，路径和 IPC 不借宿主全局环境。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { BrowserWindow, Session, WebContents, IpcMainInvokeEvent } from 'electron'

export interface DesktopInstance {
  readonly dataRoot: string
  readonly resourcesRoot: string
  readonly mainRoot: string
  readonly rendererRoot: string
  readonly rendererUrl?: string
  readonly desktopUserData: string
  readonly partitionPrefix: string
  readonly signal: AbortSignal
  readonly contents: Set<WebContents>
  readonly handlers: Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>
  readonly disposers: Array<() => void | Promise<void>>
  readonly uiSession: Session
  getContainer(contents?: WebContents): BrowserWindow | null
  controlWindow(contents: WebContents, action: 'close' | 'minimize' | 'maximize'): unknown
  openWindow(id: 'console' | 'embedded'): Promise<unknown>
  focus(): Promise<unknown>
  trackChild(window: BrowserWindow, parent: WebContents): void
  withModal<T>(contents: WebContents, operation: () => Promise<T>): Promise<T>
}
const instances = new AsyncLocalStorage<DesktopInstance>()
export function desktopInstance(): DesktopInstance | undefined { return instances.getStore() }
export function inDesktopInstance<T>(instance: DesktopInstance | undefined, work: () => T): T {
  return instance === undefined ? work() : instances.run(instance, work)
}
/** 短命资源正常结束时可提前解除登记，避免被实例持有到退出。 */
export function instanceDisposer(dispose: () => void | Promise<void>): () => void {
  const instance = desktopInstance()
  instance?.disposers.push(dispose)
  return () => {
    if (!instance) return
    const index = instance.disposers.indexOf(dispose)
    if (index !== -1) instance.disposers.splice(index, 1)
  }
}
