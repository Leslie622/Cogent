/** Host 退出时仍清理 main 资源，但不让撤销后的 renderer 重启清理请求。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcEvent } from '../../../../src/protocol'
import { IPC } from '../../../../src/shared/ipc'
import type { IpcDeps } from '../../../../src/electron/main/ipc/context'
import { isTrustedContents } from '../../../../src/electron/main/ipc/trusted'
import { registerEngineIpc } from '../../../../src/electron/main/ipc/engine'

const { allWindows } = vi.hoisted(() => ({ allWindows: vi.fn() }))

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: allWindows } }))
vi.mock('../../../../src/electron/main/application/context', () => ({ desktopInstance: () => undefined }))
vi.mock('../../../../src/electron/main/ipc/trusted', () => ({
  handleTrusted: vi.fn(),
  isTrustedContents: vi.fn(() => true)
}))

describe('engine IPC 生命周期', () => {
  beforeEach(() => vi.clearAllMocks())

  it('撤销实例后保留文件视图清理，不再广播 Host 事件给已关闭 renderer', () => {
    const contents = { id: 17, isDestroyed: () => false, send: vi.fn() }
    allWindows.mockReturnValue([{ isDestroyed: () => false, webContents: contents }])
    const revokeWindow = vi.fn()
    const mcpApps = { get: vi.fn(), revokeWindow }
    let eventSink: ((event: RpcEvent) => void) | undefined
    const host = { setEventSink: (sink: (event: RpcEvent) => void) => { eventSink = sink } }
    const lifetime = new AbortController()
    registerEngineIpc({ host, mcpApps } as unknown as IpcDeps, lifetime.signal)
    const emit = (event: RpcEvent): void => {
      if (eventSink === undefined) throw new Error('Host 事件出口尚未注册')
      eventSink(event)
    }

    const disconnected: RpcEvent = { jsonrpc: '2.0', method: 'host.disconnected', params: { message: 'Host 已停止' } }
    emit(disconnected)
    expect(contents.send).toHaveBeenCalledExactlyOnceWith(IPC.engineEvent, disconnected)

    lifetime.abort()
    vi.mocked(isTrustedContents).mockReturnValue(false)
    const invalidated: RpcEvent = { jsonrpc: '2.0', method: 'files.invalidated', params: {} }
    emit(invalidated)
    expect(revokeWindow).toHaveBeenCalledExactlyOnceWith(contents.id)
    expect(contents.send).toHaveBeenCalledOnce()
    expect(isTrustedContents).toHaveBeenCalled()
  })
})
