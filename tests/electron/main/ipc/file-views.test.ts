/** 真实注册器验证能力只属于主窗口顶层帧，renderer无法自带windowId/路径扩大授权。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { EventEmitter } from 'node:events'
import type { IpcDeps } from '../../../../src/electron/main/ipc'
const mocks = vi.hoisted(() => ({ handlers: new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>>(), open: vi.fn(), save: vi.fn(), shell: vi.fn().mockResolvedValue(''), copy: vi.fn(), writeSettings: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, callback: (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>) => mocks.handlers.set(name, callback) }, dialog: { showOpenDialog: mocks.open, showSaveDialog: mocks.save }, shell: { openPath: mocks.shell, showItemInFolder: vi.fn() } }))
vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>(), copyFile: mocks.copy }))
vi.mock('../../../../src/electron/main/ipc/settings', () => ({ readSettingsFile: () => ({ version: 1 }), writeSettingsFile: mocks.writeSettings }))
import { registerFileViewsIpc } from '../../../../src/electron/main/ipc/file-views'
import { FileViewGrants } from '../../../../src/electron/main/file-views/grants'
const frame = {}; const sender = Object.assign(new EventEmitter(), { id: 11, mainFrame: frame })
const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
const request = vi.fn()
let lifetime: AbortController
beforeEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); sender.removeAllListeners(); mocks.handlers.clear(); request.mockResolvedValue({ ok: true }); lifetime = new AbortController(); registerFileViewsIpc({ host: { request }, getWindow: () => ({ webContents: sender, isDestroyed: () => false }) } as unknown as IpcDeps, lifetime.signal) })
describe('文件视图IPC边界', () => {
  it('Host 已复核的 lease 仍不能用系统打开执行脚本或快捷方式', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    request.mockResolvedValueOnce({ path: 'C:/actual/start.cmd', name: 'start.cmd', kind: 'text' })
    await expect(invoke(event, { method: 'fileViews.action', params: { leaseId: 'script', action: 'open' } })).rejects.toThrow('不能通过文件预览执行')
    expect(mocks.shell).not.toHaveBeenCalled()
  })
  it('guest/iframe在Host请求前就被拒绝', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    for (const untrusted of [{ sender: {}, senderFrame: frame }, { sender, senderFrame: {} }]) await expect(invoke(untrusted as IpcMainInvokeEvent, { method: 'fileViews.acquire', params: { source: { kind: 'session', sessionId: 's', rawTarget: '/x' }, operationId: 'op' } })).rejects.toThrow('主窗口顶层')
    expect(request).not.toHaveBeenCalled()
  })
  it('内部方法不能转发，合法调用的windowId由main覆盖', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    await expect(invoke(event, { method: 'fileViews.registerContext', params: { roots: [{ path: 'C:/private' }] } })).rejects.toThrow('白名单')
    await invoke(event, { method: 'fileViews.release', params: { windowId: 999, leaseId: 'lease' } })
    expect(request).toHaveBeenCalledWith('fileViews.release', { windowId: 11, windowEpoch: 0, leaseId: 'lease' })
    await invoke(event, { method: 'fileViews.renderOfficePdf', params: { leaseId: 'lease', version: 'v1', operationId: 'op1' } })
    expect(request).toHaveBeenCalledWith('fileViews.renderOfficePdf', { windowId: 11, windowEpoch: 0, leaseId: 'lease', version: 'v1', operationId: 'op1' })
  })
  it('项目根从Host当前项目求值，不采纳renderer传入的roots', async () => {
    request.mockImplementation((method: string, params: unknown) => Promise.resolve(method === 'project.list' ? [{ id: 'p', cwds: ['C:/trusted'] }] : { contextId: 'ctx', roots: (params as { roots: unknown }).roots }))
    const result = await mocks.handlers.get('fileViews:request')!(event, { method: 'fileViews.openContext', params: { scopeId: 'draft', projectId: 'p', roots: ['C:/untrusted'] } })
    expect(result).toMatchObject({ roots: [{ path: 'C:/trusted' }] })
    expect(mocks.open).not.toHaveBeenCalled()
  })
  it('无项目草稿只让 Host 准备稳定目录，不创建会话且忽略自报路径', async () => {
    request.mockImplementation((method: string, params: unknown) => Promise.resolve(method === 'session.prepareDraft'
      ? { draftId: 'draft-a', cwd: 'C:/data/workspace/draft-a', created: true }
      : { contextId: 'ctx', roots: (params as { roots: unknown }).roots }))
    const result = await mocks.handlers.get('fileViews:request')!(event, { method: 'fileViews.openContext', params: {
      scopeId: 'draft:draft-a', draftId: 'draft-a', cwd: 'C:/untrusted', roots: ['C:/untrusted']
    } })
    expect(result).toMatchObject({ roots: [{ path: 'C:/data/workspace/draft-a' }] })
    expect(request).toHaveBeenCalledWith('session.prepareDraft', { draftId: 'draft-a' })
    expect(request.mock.calls.some(([method]) => method === 'session.create')).toBe(false)
  })
  it('草稿身份不能跨scope或冒充正式会话；选项目不顺带新建默认目录', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    for (const params of [{ scopeId: 'draft:other', draftId: 'mine' }, { scopeId: 'draft:mine', draftId: 'mine', sessionId: 'draft:mine' }]) {
      await expect(invoke(event, { method: 'fileViews.openContext', params })).rejects.toThrow('草稿目录不属于')
    }
    expect(request).not.toHaveBeenCalled()
    request.mockImplementation((method: string, params: unknown) => Promise.resolve(method === 'project.list'
      ? [{ id: 'p', cwds: ['C:/project'] }] : { roots: (params as { roots: unknown }).roots }))
    expect(await invoke(event, { method: 'fileViews.openContext', params: { scopeId: 'draft:mine', draftId: 'mine', projectId: 'p' } })).toMatchObject({ roots: [{ path: 'C:/project' }] })
    expect(request.mock.calls.some(([method]) => method === 'session.prepareDraft')).toBe(false)
  })
  it('重载前草稿准备的迟到结果不再登记目录上下文', async () => {
    let finish!: (value: unknown) => void
    request.mockImplementation((method: string) => method === 'session.prepareDraft' ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ ok: true }))
    const pending = mocks.handlers.get('fileViews:request')!(event, { method: 'fileViews.openContext', params: { scopeId: 'draft:a', draftId: 'a' } })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    sender.emit('render-process-gone'); finish({ cwd: 'C:/data/workspace/draft-a' })
    await expect(pending).rejects.toThrow('重载')
    expect(request.mock.calls.some(([method]) => method === 'fileViews.registerContext')).toBe(false)
  })
  it('显式会话cwd排在项目根前；项目移除后保留显式cwd，不接受其他scope借用', async () => {
    let removed = false
    request.mockImplementation((method: string, params: unknown) => Promise.resolve(method === 'session.list' ? [{ id: 's', cwd: 'C:/explicit' }]
      : method === 'project.list' ? removed ? [] : [{ id: 'p', cwds: ['C:/project', 'C:/explicit'] }]
        : { contextId: 'ctx', roots: (params as { roots: unknown }).roots }))
    const invoke = mocks.handlers.get('fileViews:request')!
    const payload = { method: 'fileViews.openContext', params: { scopeId: 's', sessionId: 's', projectId: 'p' } }
    expect(await invoke(event, payload)).toMatchObject({ roots: [{ path: 'C:/explicit' }, { path: 'C:/project' }] })
    removed = true
    expect(await invoke(event, payload)).toMatchObject({ roots: [{ path: 'C:/explicit' }] })
    await expect(invoke(event, { ...payload, params: { ...payload.params, scopeId: 'other' } })).rejects.toThrow('不属于')
  })
  it('取消原生选择返回取消结果，不写授权或登记新上下文', async () => {
    mocks.open.mockResolvedValue({ canceled: true, filePaths: [] })
    const add = vi.spyOn(FileViewGrants.prototype, 'add')
    const result = await mocks.handlers.get('fileViews:request')!(event, { method: 'fileViews.openContext', params: { scopeId: 'draft', pick: 'directory' } })
    expect(result).toEqual({ canceled: true, selectedPaths: [] })
    expect(add).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })
  it('重载与崩溃推进代次，新请求等待Host清理ACK，iframe或页内导航不推进', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    await invoke(event, { method: 'fileViews.release', params: { leaseId: 'old' } })
    sender.emit('did-start-navigation', {}, '/frame', false, false)
    sender.emit('did-start-navigation', {}, '/#anchor', true, true)
    expect(request.mock.calls.filter(([method]) => method === 'fileViews.resetWindow')).toHaveLength(0)
    let ready!: () => void
    request.mockImplementation((method: string) => method === 'fileViews.resetWindow' ? new Promise<void>(resolve => { ready = resolve }) : Promise.resolve({ ok: true }))
    sender.emit('did-start-navigation', {}, '/app', false, true)
    const pending = invoke(event, { method: 'fileViews.release', params: { leaseId: 'new', windowEpoch: 900 } })
    await Promise.resolve()
    expect(request).not.toHaveBeenCalledWith('fileViews.release', expect.objectContaining({ leaseId: 'new' }))
    ready(); await pending
    expect(request).toHaveBeenCalledWith('fileViews.release', { windowId: 11, windowEpoch: 1, leaseId: 'new' })
    request.mockResolvedValue({ ok: true }); sender.emit('render-process-gone')
    await invoke(event, { method: 'fileViews.release', params: { leaseId: 'recovered' } })
    expect(request).toHaveBeenCalledWith('fileViews.release', { windowId: 11, windowEpoch: 2, leaseId: 'recovered' })
  })
  it('Host 已退出时，导航和销毁的清理回调不会同步抛出', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    const release = { method: 'fileViews.release', params: { leaseId: 'old' } }
    await invoke(event, release)
    request.mockImplementation(() => { throw new Error('host not running') })
    expect(() => sender.emit('render-process-gone')).not.toThrow()
    await expect(invoke(event, release)).rejects.toThrow('host not running')
    expect(() => sender.emit('destroyed')).not.toThrow()
  })
  it('应用退出期间已登记主窗口的 renderer 清理在 Host 收尾后安全结算', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    await invoke(event, { method: 'fileViews.release', params: { leaseId: 'active' } })
    request.mockClear()
    lifetime.abort()

    for (const method of ['fileViews.closeContext', 'fileViews.release', 'fileViews.cancel']) {
      await expect(invoke(event, { method, params: { contextId: 'old', leaseId: 'old', operationId: 'old' } })).resolves.toEqual({ ok: true })
    }
    expect(request).not.toHaveBeenCalled()
  })
  it('Host 退出期间迟到的打开方式查询返回空列表', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    await invoke(event, { method: 'fileViews.release', params: { leaseId: 'active' } })
    let rejectTarget!: (error: Error) => void
    request.mockImplementation(() => new Promise((_resolve, reject) => { rejectTarget = reject }))
    const pending = invoke(event, { method: 'fileViews.openWithApps', params: { leaseId: 'active' } })
    await vi.waitFor(() => expect(rejectTarget).toBeTypeOf('function'))
    lifetime.abort()
    rejectTarget(new Error('应用实例已停止'))

    await expect(pending).resolves.toEqual({ apps: [] })
  })
  it('重载前项目查询的迟到结果不再登记context', async () => {
    let finish!: (value: unknown) => void
    request.mockImplementation((method: string) => method === 'project.list' ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ ok: true }))
    const pending = mocks.handlers.get('fileViews:request')!(event, { method: 'fileViews.openContext', params: { scopeId: 'draft', projectId: 'p' } })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    sender.emit('did-start-navigation', {}, '/app', false, true)
    finish([{ id: 'p', cwds: ['C:/trusted'] }])
    await expect(pending).rejects.toThrow('重载')
    expect(request.mock.calls.some(([method]) => method === 'fileViews.registerContext')).toBe(false)
  })
  it('重载前的文件选择框迟到不写授权、不登记新上下文', async () => {
    let finish!: (value: unknown) => void
    mocks.open.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const add = vi.spyOn(FileViewGrants.prototype, 'add')
    const pending = mocks.handlers.get('fileViews:request')!(event, { method: 'fileViews.openContext', params: { scopeId: 'draft', pick: 'file' } })
    await vi.waitFor(() => expect(mocks.open).toHaveBeenCalled())
    sender.emit('render-process-gone'); finish({ canceled: false, filePaths: ['C:/late.txt'] })
    await expect(pending).rejects.toThrow('重载')
    expect(add).not.toHaveBeenCalled()
    expect(request.mock.calls.some(([method]) => method === 'fileViews.registerContext')).toBe(false)
  })
  it.each(['save', 'editor'])('重载前的%s对话框迟到不复制文件或保存编辑器设置', async action => {
    let finish!: (value: unknown) => void
    request.mockResolvedValue({ path: 'C:/source.txt', name: 'source.txt', kind: 'text' })
    const dialog = action === 'save' ? mocks.save : mocks.open
    dialog.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const pending = mocks.handlers.get('fileViews:request')!(event, { method: 'fileViews.action', params: { leaseId: 'old', action } })
    await vi.waitFor(() => expect(dialog).toHaveBeenCalled())
    sender.emit('did-start-navigation', {}, '/app', false, true)
    finish({ canceled: false, filePath: 'C:/dest.txt', filePaths: ['C:/editor.exe'] })
    await expect(pending).rejects.toThrow('重载')
    expect(mocks.copy).not.toHaveBeenCalled(); expect(mocks.writeSettings).not.toHaveBeenCalled()
  })
  it('Host原生目标的迟到响应不触发open，reset内部方法不对renderer开放', async () => {
    const invoke = mocks.handlers.get('fileViews:request')!
    await expect(invoke(event, { method: 'fileViews.resetWindow', params: { windowEpoch: 88 } })).rejects.toThrow('白名单')
    let finish!: (value: unknown) => void
    request.mockImplementation((method: string) => method === 'fileViews.actionTarget' ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ ok: true }))
    const pending = invoke(event, { method: 'fileViews.action', params: { leaseId: 'old', action: 'open' } })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    sender.emit('render-process-gone'); finish({ path: 'C:/late.txt', kind: 'text' })
    await expect(pending).rejects.toThrow('重载'); expect(mocks.shell).not.toHaveBeenCalled()
  })
})

// 入口身份合同由 trusted.test.ts 直接验证；本件保留各域参数与资源 owner 回归。
vi.mock('../../../../src/electron/main/ipc/trusted', async () => {
  const { ipcMain } = await import('electron')
  return { handleTrusted: (...args: Parameters<typeof ipcMain.handle>) => ipcMain.handle(...args), registerTrustedContents: vi.fn(), checkCurrentCaller: vi.fn() }
})
