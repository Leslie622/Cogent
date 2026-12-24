/** CDP 传输抽象：解耦 GuestInspector 与 Electron WebContents.debugger，供内置页、IM3 与后续外部浏览器共用。 */
import type { WebContents } from 'electron'

export type CdpEventListener = (method: string, params: Record<string, unknown>, sessionId?: string) => void
export type CdpDetachListener = (reason?: string) => void

export interface CdpTransport {
  /** 为 true 时由 GuestInspector.close() 负责解除附加；外部回合级共享连接置 false，单次观察仅退订监听与取消等待。 */
  readonly ownsAttachment: boolean
  isAlive(): boolean
  isAttached(): boolean
  attach(): Promise<void> | void
  send<T = unknown>(method: string, params?: object, sessionId?: string): Promise<T>
  onEvent(listener: CdpEventListener): () => void
  onDetach(listener: CdpDetachListener): () => void
  detach(): Promise<void> | void
}

export function isCdpTransport(value: WebContents | CdpTransport): value is CdpTransport {
  return typeof value === 'object' && 'ownsAttachment' in value && typeof value.send === 'function'
}

export class ElectronCdpTransport implements CdpTransport {
  readonly ownsAttachment = true

  constructor(private readonly guest: WebContents) {}

  isAlive(): boolean {
    return !this.guest.isDestroyed()
  }

  isAttached(): boolean {
    return !this.guest.isDestroyed() && this.guest.debugger.isAttached()
  }

  attach(): void {
    if (!this.isAlive()) throw new Error('网页已关闭或销毁')
    if (this.guest.debugger.isAttached()) throw new Error('网页调试器正在使用中，请关闭开发者工具后重试')
    this.guest.debugger.attach('1.3')
  }

  send<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    return this.guest.debugger.sendCommand(method, params, sessionId) as Promise<T>
  }

  onEvent(listener: CdpEventListener): () => void {
    const handler = (_event: Electron.Event, method: string, params: Record<string, unknown>, sessionId?: string) => {
      listener(method, params, sessionId)
    }
    this.guest.debugger.on('message', handler)
    return () => {
      if (!this.guest.isDestroyed()) this.guest.debugger.removeListener('message', handler)
    }
  }

  onDetach(listener: CdpDetachListener): () => void {
    const handler = (_event: Electron.Event, reason?: string) => {
      listener(reason)
    }
    this.guest.debugger.on('detach', handler)
    return () => {
      if (!this.guest.isDestroyed()) this.guest.debugger.removeListener('detach', handler)
    }
  }

  detach(): void {
    if (!this.guest.isDestroyed() && this.guest.debugger.isAttached()) {
      this.guest.debugger.detach()
    }
  }
}
