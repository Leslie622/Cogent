/** 主窗重建、文档失效与托盘恢复的生命周期回归；IPC 身份本身另由 trusted.test.ts 覆盖。 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { IPC } from '../../../src/shared/ipc'

const mocks = vi.hoisted(() => ({
  app: { quit: vi.fn(), on: vi.fn(), once: vi.fn(), getFileIcon: vi.fn() },
  getAllWindows: vi.fn<() => BrowserWindow[]>(),
  handlers: new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => unknown>(),
  handle: vi.fn(), settings: { closeBehavior: 'ask' },
  tray: { on: vi.fn(), setToolTip: vi.fn(), setContextMenu: vi.fn(), destroy: vi.fn() },
  menu: vi.fn()
}))
vi.mock('electron', () => ({
  app: mocks.app, BrowserWindow: { getAllWindows: mocks.getAllWindows },
  Menu: { buildFromTemplate: mocks.menu }, nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
  Tray: class { constructor() { return mocks.tray } }
}))
vi.mock('../../../src/electron/main/app-paths', () => ({ resolveExistingIconPath: () => '/tray.png' }))
vi.mock('../../../src/electron/main/ipc/settings', () => ({ readSettingsFile: () => mocks.settings }))
vi.mock('../../../src/electron/main/ipc/trusted', () => ({
  handleTrusted: (channel: string, listener: (event: IpcMainInvokeEvent, raw: unknown) => unknown) => {
    if (mocks.handlers.has(channel)) throw new Error('重复注册全局 IPC')
    mocks.handlers.set(channel, listener); mocks.handle(channel)
  }
}))

function makeWindow() {
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: vi.fn(), isCrashed: vi.fn(() => false) }),
    isDestroyed: vi.fn(() => false), isMinimized: vi.fn(() => false),
    restore: vi.fn(), show: vi.fn(), hide: vi.fn(), focus: vi.fn(),
    // show() 只请求激活：前台锁生效时窗口不置顶，故恢复路径还要 moveTop + 判焦点
    moveTop: vi.fn(), isFocused: vi.fn(() => false), destroy: vi.fn()
  })
  return { win, native: win as unknown as BrowserWindow }
}
type TestWindow = ReturnType<typeof makeWindow>
let lifecycle: typeof import('../../../src/electron/main/window-close')
let current: TestWindow | null
let createWindow: ReturnType<typeof vi.fn<() => void>>
function close(win = current!) {
  const event = { preventDefault: vi.fn() }
  win.win.emit('close', event)
  return event
}
function answer(action: 'cancel' | 'minimize' | 'quit', win = current!) {
  return mocks.handlers.get(IPC.windowConfirmClose)!({ sender: win.native.webContents } as IpcMainInvokeEvent, { action, remember: false })
}
function appEvent(name: string) {
  for (const [event, listener] of [...mocks.app.on.mock.calls, ...mocks.app.once.mock.calls]) {
    if (event === name) (listener as () => void)()
  }
}
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); mocks.handlers.clear()
  mocks.settings.closeBehavior = 'ask'
  current = makeWindow()
  createWindow = vi.fn(() => { current = makeWindow(); lifecycle.installCloseBehavior(current.native) })
  mocks.getAllWindows.mockImplementation(() => current === null ? [] : [current.native])
  lifecycle = await import('../../../src/electron/main/window-close')
  lifecycle.registerCloseBehavior({ getWindow: () => current?.native ?? null, createWindow })
  lifecycle.installCloseBehavior(current.native)
})

it('重建主窗只装本窗监听，全局IPC与before-quit保持一次，旧询问不能给新窗代答', () => {
  const previous = current!
  close(); previous.win.emit('closed'); current = null
  lifecycle.restoreMainWindow()
  expect(createWindow).toHaveBeenCalledOnce()
  expect(mocks.handle).toHaveBeenCalledExactlyOnceWith(IPC.windowConfirmClose)
  expect(mocks.app.on.mock.calls.filter(([event]) => event === 'before-quit')).toHaveLength(1)
  expect(() => answer('quit', previous)).toThrow('正在被询问')
  close(); expect(answer('cancel')).toEqual({ ok: true })
  expect(current!.win.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC.windowAskClose)
})

it('询问防重入，取消后可再次询问；未询问和旁窗裁决均拒绝', () => {
  expect(() => answer('quit')).toThrow('正在被询问')
  expect(close().preventDefault).toHaveBeenCalledOnce()
  close()
  expect(current!.win.webContents.send).toHaveBeenCalledOnce()
  expect(() => answer('quit', makeWindow())).toThrow('正在被询问')
  expect(mocks.app.quit).not.toHaveBeenCalled()
  answer('cancel'); close()
  expect(current!.win.webContents.send).toHaveBeenCalledTimes(2)
})

it('主文档重载和崩溃撤销询问；子frame导航与同文档跳转不影响当前弹窗', () => {
  const contents = current!.win.webContents
  close()
  contents.emit('did-start-navigation', {}, 'app://page', false, false); close()
  contents.emit('did-start-navigation', {}, 'app://page#hash', true, true); close()
  expect(contents.send).toHaveBeenCalledOnce()
  contents.emit('did-start-navigation', {}, 'app://page', false, true)
  expect(() => answer('quit')).toThrow('正在被询问')
  close(); expect(contents.send).toHaveBeenCalledTimes(2)
  contents.emit('render-process-gone', {}, { reason: 'crashed' })
  expect(() => answer('quit')).toThrow('正在被询问')
  close(); expect(contents.send).toHaveBeenCalledTimes(3)
})

it('恢复只寻址主窗，先还原最小化再显示、置顶/聚焦；副窗不会被选中', () => {
  const auxiliary = makeWindow()
  mocks.getAllWindows.mockReturnValue([auxiliary.native, current!.native])
  current!.win.isMinimized.mockReturnValue(true)
  lifecycle.restoreMainWindow()
  expect(current!.win.restore).toHaveBeenCalledOnce()
  expect(current!.win.show).toHaveBeenCalledOnce()
  expect(current!.win.moveTop).toHaveBeenCalledOnce()
  expect(current!.win.focus).toHaveBeenCalledOnce()
  expect(current!.win.restore.mock.invocationCallOrder[0]).toBeLessThan(current!.win.show.mock.invocationCallOrder[0])
  expect(current!.win.show.mock.invocationCallOrder[0]).toBeLessThan(current!.win.moveTop.mock.invocationCallOrder[0])
  expect(auxiliary.win.show).not.toHaveBeenCalled()
  expect(createWindow).not.toHaveBeenCalled()
})

it('已激活的窗口不重复抢焦点，只补 z 序', () => {
  current!.win.isFocused.mockReturnValue(true)
  lifecycle.restoreMainWindow()
  expect(current!.win.moveTop).toHaveBeenCalledOnce()
  expect(current!.win.focus).not.toHaveBeenCalled()
})

it('minimize保留主窗和副窗；主窗实际销毁时回收所有存活副窗', () => {
  const auxiliary = makeWindow(), destroyed = makeWindow()
  destroyed.win.isDestroyed.mockReturnValue(true)
  mocks.getAllWindows.mockReturnValue([auxiliary.native, current!.native, destroyed.native])
  mocks.settings.closeBehavior = 'minimize'
  close()
  expect(current!.win.hide).toHaveBeenCalledOnce()
  expect(auxiliary.win.destroy).not.toHaveBeenCalled()
  expect(mocks.app.quit).not.toHaveBeenCalled()
  current!.win.emit('closed')
  expect(auxiliary.win.destroy).toHaveBeenCalledOnce()
  expect(destroyed.win.destroy).not.toHaveBeenCalled()
  expect(current!.win.destroy).not.toHaveBeenCalled()
})

it('崩溃主窗先创建替代再销毁，旧窗closed不误杀新主窗或健康副窗', () => {
  const previous = current!, auxiliary = makeWindow()
  previous.win.webContents.isCrashed.mockReturnValue(true)
  previous.win.destroy.mockImplementation(() => previous.win.emit('closed'))
  mocks.getAllWindows.mockImplementation(() => [auxiliary.native, current!.native])
  lifecycle.restoreMainWindow()
  expect(createWindow).toHaveBeenCalledOnce()
  expect(previous.win.destroy).toHaveBeenCalledOnce()
  expect(createWindow.mock.invocationCallOrder[0]).toBeLessThan(previous.win.destroy.mock.invocationCallOrder[0])
  expect(previous.win.show).not.toHaveBeenCalled()
  expect(current!.win.show).toHaveBeenCalledOnce()
  expect(current!.win.destroy).not.toHaveBeenCalled()
  expect(auxiliary.win.destroy).not.toHaveBeenCalled()
  expect(mocks.app.quit).not.toHaveBeenCalled()
})

it.each(['setting', 'answer', 'tray'] as const)('%s退出走标准app.quit，不受副窗存活或窗口数影响', source => {
  if (source === 'setting') { mocks.settings.closeBehavior = 'quit'; close() }
  if (source === 'answer') { close(); answer('quit') }
  if (source === 'tray') {
    lifecycle.ensureTray()
    const template = mocks.menu.mock.calls[0][0] as Array<{ label: string; click: () => void }>
    template.find(item => item.label === '退出')!.click()
  }
  expect(mocks.app.quit).toHaveBeenCalledOnce()
  expect(close().preventDefault).not.toHaveBeenCalled()
  lifecycle.restoreMainWindow()
  expect(createWindow).not.toHaveBeenCalled()
  expect(current!.win.show).not.toHaveBeenCalled()
})

it('外部before-quit同样解除拦截，will-quit销毁托盘，晚到激活不能重建主窗', () => {
  lifecycle.ensureTray(); close(); appEvent('before-quit')
  expect(close().preventDefault).not.toHaveBeenCalled()
  current = null; lifecycle.restoreMainWindow()
  expect(createWindow).not.toHaveBeenCalled()
  appEvent('will-quit'); expect(mocks.tray.destroy).toHaveBeenCalledOnce()
})

it('最小化裁决消费当前询问，重复裁决不能再次执行', () => {
  close(); expect(answer('minimize')).toEqual({ ok: true })
  expect(current!.win.hide).toHaveBeenCalledOnce()
  expect(() => answer('minimize')).toThrow('正在被询问')
  expect(current!.win.hide).toHaveBeenCalledOnce()
})

it.each([null, 'quit', {}, { action: 'quit', remember: 'yes' }])('非法裁决%j保留当前询问与窗口', raw => {
  close()
  expect(() => mocks.handlers.get(IPC.windowConfirmClose)!({ sender: current!.native.webContents } as IpcMainInvokeEvent, raw)).toThrow('载荷')
  expect(answer('cancel')).toEqual({ ok: true })
  expect(mocks.app.quit).not.toHaveBeenCalled()
})
