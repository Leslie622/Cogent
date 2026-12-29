/** Session 绑定来自 main 硬化时的真实分区；取消/反序附加不消费共享 FIFO。 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WebPreferences } from 'electron'

const mocks = vi.hoisted(() => ({
  app: { on: vi.fn<(name: string, listener: (event: unknown, contents: EventEmitter) => void) => void>() },
  trusted: vi.fn(), register: vi.fn(), browser: vi.fn(), generation: vi.fn(),
  sessions: new Map<string, object>(),
  fromPartition: vi.fn((partition: string) => ({ partition, setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDevicePermissionHandler: vi.fn() })),
}))
vi.mock('electron', () => ({ app: mocks.app, session: { fromPartition: mocks.fromPartition } }))
vi.mock('../../src/electron/main/ipc/trusted', () => ({
  appDocument: () => 'file:///app/demo.html', isAppDocument: (url: string) => url === 'file:///app/demo.html',
  isTrustedContents: mocks.trusted, registerTrustedContents: mocks.register, documentGeneration: mocks.generation,
}))
vi.mock('../../src/electron/main/browser/runtime', () => ({ configureBrowserAttachment: mocks.browser }))
import { guestPreloadPath, hardenWebviewAttachment } from '../../src/electron/main/webview-policy'

beforeEach(() => {
  vi.clearAllMocks(); mocks.sessions.clear(); vi.useFakeTimers()
  mocks.trusted.mockReturnValue(true); mocks.browser.mockReturnValue(undefined); mocks.generation.mockReturnValue(0)
  mocks.fromPartition.mockImplementation(partition => {
    const value = { partition, setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDevicePermissionHandler: vi.fn() }
    mocks.sessions.set(partition, value)
    return value
  })
})
afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers() })

function owner(): EventEmitter {
  hardenWebviewAttachment()
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  mocks.app.on.mock.calls[0][1]({}, contents)
  return contents
}
function prepare(contents: EventEmitter): object {
  const preferences: WebPreferences = { sandbox: false, nodeIntegration: true, partition: 'renderer-supplied' }
  contents.emit('will-attach-webview', { preventDefault: vi.fn() }, preferences, { src: 'file:///app/demo.html' })
  expect(preferences).toMatchObject({ sandbox: true, contextIsolation: true, webSecurity: true, preload: guestPreloadPath() })
  expect(preferences.partition).not.toBe('renderer-supplied')
  return mocks.sessions.get(preferences.partition!)!
}
function guest(contents: EventEmitter, nativeSession: object = {}) { return { hostWebContents: contents, session: nativeSession } }

it('取消的 demo 不将后来的普通网页误登记，后来的有效 demo 按自己的 Session 登记', () => {
  const contents = owner()
  prepare(contents)
  contents.emit('did-attach-webview', {}, guest(contents))
  expect(mocks.register).not.toHaveBeenCalled()
  const actualDemo = guest(contents, prepare(contents))
  contents.emit('did-attach-webview', {}, actualDemo)
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith(actualDemo, 'guest', 'file:///app/demo.html', contents)
})

it('有效 demo 反序完成时不消费另一份 Session，取消超时或 owner 销毁后不能迟到登记', () => {
  const contents = owner()
  const cancelled = guest(contents, prepare(contents))
  const actualDemo = guest(contents, prepare(contents))
  contents.emit('did-attach-webview', {}, actualDemo)
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith(actualDemo, 'guest', 'file:///app/demo.html', contents)
  vi.advanceTimersByTime(15000)
  contents.emit('did-attach-webview', {}, cancelled)
  expect(mocks.register).toHaveBeenCalledOnce()
  const late = guest(contents, prepare(contents))
  contents.emit('destroyed')
  contents.emit('did-attach-webview', {}, late)
  expect(mocks.register).toHaveBeenCalledOnce()
})

it('外来文档、跨 owner 和 owner 重载后的旧附加均拒绝', () => {
  const contents = owner(), prevented = vi.fn()
  contents.emit('will-attach-webview', { preventDefault: prevented }, {}, { src: 'file:///foreign/demo.html' })
  expect(prevented).toHaveBeenCalledOnce()
  const nativeSession = prepare(contents)
  contents.emit('did-attach-webview', {}, guest(new EventEmitter(), nativeSession))
  const stale = guest(contents, prepare(contents))
  mocks.generation.mockReturnValue(1)
  contents.emit('did-attach-webview', {}, stale)
  expect(mocks.register).not.toHaveBeenCalled()
})
