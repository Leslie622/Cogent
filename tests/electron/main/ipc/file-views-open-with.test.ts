/** 打开方式 IPC 边界：只认当前租约路径，策略拒绝返回空列表，动作错误原样返回。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { EventEmitter } from 'node:events'
import type { IpcDeps } from '../../../../src/electron/main/ipc'
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>>(),
  query: vi.fn(() => Promise.resolve([{ id: 'file-app:' + 'a'.repeat(64), name: 'Visual Studio Code', isDefault: true }])),
  open: vi.fn(() => Promise.resolve())
}))
vi.mock('../../../../src/electron/main/ipc/trusted', async () => {
  const { ipcMain } = await import('electron')
  return { handleTrusted: (...args: Parameters<typeof ipcMain.handle>) => ipcMain.handle(...args), registerTrustedContents: vi.fn(), checkCurrentCaller: vi.fn() }
})
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, callback: (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>) => mocks.handlers.set(name, callback) },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() }
}))
vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>(), copyFile: vi.fn() }))
vi.mock('../../../../src/electron/main/ipc/settings', () => ({ readSettingsFile: () => ({ version: 1 }), writeSettingsFile: vi.fn() }))
vi.mock('../../../../src/electron/main/file-open-with', () => ({
  createFileOpenWithService: () => ({ query: mocks.query, open: mocks.open })
}))
import { registerFileViewsIpc } from '../../../../src/electron/main/ipc/file-views'
const frame = {}; const sender = Object.assign(new EventEmitter(), { id: 11, mainFrame: frame })
const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
const request = vi.fn()
let lifetime: AbortController
const invoke = (payload: unknown): Promise<unknown> => mocks.handlers.get('fileViews:request')!(event, payload)

beforeEach(() => {
  vi.clearAllMocks()
  sender.removeAllListeners()
  mocks.handlers.clear()
  lifetime = new AbortController()
  request.mockResolvedValue({ path: 'C:/docs/sample.md', name: 'sample.md', kind: 'text' })
  registerFileViewsIpc({ host: { request }, getWindow: () => ({ webContents: sender }) } as unknown as IpcDeps, lifetime.signal)
})

describe('打开方式 IPC', () => {
  it('查询用 Host 复核后的租约路径，返回应用列表', async () => {
    await expect(invoke({ method: 'fileViews.openWithApps', params: { leaseId: 'lease' } })).resolves.toMatchObject({ apps: [{ name: 'Visual Studio Code' }] })
    expect(request).toHaveBeenCalledWith('fileViews.actionTarget', { windowId: 11, windowEpoch: 0, leaseId: 'lease' })
    expect(mocks.query).toHaveBeenCalledWith('C:/docs/sample.md')
  })

  it('目录与被禁止的可执行后缀不列应用，也不发起系统查询', async () => {
    request.mockResolvedValueOnce({ path: 'C:/docs', name: 'docs', kind: 'directory' })
    await expect(invoke({ method: 'fileViews.openWithApps', params: { leaseId: 'dir' } })).resolves.toEqual({ apps: [] })
    request.mockResolvedValueOnce({ path: 'C:/docs/start.cmd', name: 'start.cmd', kind: 'text' })
    await expect(invoke({ method: 'fileViews.openWithApps', params: { leaseId: 'script' } })).resolves.toEqual({ apps: [] })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('用应用打开必须带 appId，错误由服务层返回', async () => {
    const appId = 'file-app:' + 'b'.repeat(64)
    await expect(invoke({ method: 'fileViews.action', params: { leaseId: 'lease', action: 'openWith', appId } })).resolves.toEqual({ canceled: false })
    expect(mocks.open).toHaveBeenCalledWith(appId, 'C:/docs/sample.md')
    await expect(invoke({ method: 'fileViews.action', params: { leaseId: 'lease', action: 'openWith' } })).rejects.toThrow('appId')
    mocks.open.mockRejectedValueOnce(new Error('该应用已不可用，请重新选择打开方式'))
    await expect(invoke({ method: 'fileViews.action', params: { leaseId: 'lease', action: 'openWith', appId } })).rejects.toThrow('已不可用')
  })

  it('被禁止的后缀不能借 openWith 绕过系统打开底线', async () => {
    request.mockResolvedValue({ path: 'C:/docs/setup.lnk', name: 'setup.lnk', kind: 'other' })
    await expect(invoke({ method: 'fileViews.action', params: { leaseId: 'lease', action: 'openWith', appId: 'file-app:' + 'c'.repeat(64) } })).rejects.toThrow('不能通过文件预览执行')
    expect(mocks.open).not.toHaveBeenCalled()
  })
})
