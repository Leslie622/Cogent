/** 权限入口必须同时限定文档、主 frame 与显式白名单；默认 Session 的其他页面不能继承授权。 */
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
import { registerTrustedContents } from '../../../src/electron/main/ipc/trusted'
import { installApplicationPermissionHandlers } from '../../../src/electron/main/app-permissions'

const appUrl = 'https://cogent.test/index.html'
type Details = { isMainFrame: boolean; requestingUrl?: string }
type Check = (contents: WebContents | null, permission: string, origin: string, details: Details) => boolean
type Request = (contents: WebContents, permission: string, callback: (allowed: boolean) => void, details: Details) => void

function page(role: 'main' | 'console' | 'embedded' | 'guest' = 'main', document = appUrl) {
  let current = document, destroyed = false
  const emitter = Object.assign(new EventEmitter(), { getURL: () => {
    if (destroyed) throw new Error('WebContents 已销毁')
    return current
  }, isDestroyed: () => destroyed })
  const contents = emitter as unknown as WebContents
  registerTrustedContents(contents, role, document)
  return { contents, navigate: (url: string) => { current = url }, destroy: () => { destroyed = true } }
}

function setup() {
  const current = page()
  let main: WebContents | null = current.contents
  const session = { setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDevicePermissionHandler: vi.fn() }
  installApplicationPermissionHandlers(session, () => main)
  const check = session.setPermissionCheckHandler.mock.calls[0][0] as Check
  const request = session.setPermissionRequestHandler.mock.calls[0][0] as Request
  const requestAllowed = (permission: string, contents = current.contents, details: Details = { isMainFrame: true, requestingUrl: appUrl }) => {
    const callback = vi.fn()
    request(contents, permission, callback, details)
    expect(callback).toHaveBeenCalledOnce()
    return callback.mock.calls[0][0] as boolean
  }
  return { current, session, check, requestAllowed, setMain: (contents: WebContents | null) => { main = contents } }
}

beforeEach(() => vi.stubEnv('ELECTRON_RENDERER_URL', appUrl))
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

it.each(['local-fonts', 'clipboard-sanitized-write'])('可信主窗口顶层文档允许 %s，包括check缺少可选URL的正常形态', permission => {
  const { current, check, requestAllowed } = setup()
  expect(check(current.contents, permission, 'https://cogent.test', { isMainFrame: true, requestingUrl: appUrl })).toBe(true)
  expect(check(current.contents, permission, 'https://cogent.test', { isMainFrame: true })).toBe(true)
  expect(requestAllowed(permission)).toBe(true)
})

it.each(['media', 'display-capture', 'geolocation', 'clipboard-read', 'notifications', 'hid', 'usb', 'serial', 'unknown', 'future-permission'])('主窗口也默认拒绝未列白名单的 %s', permission => {
  const { current, check, requestAllowed } = setup()
  expect(check(current.contents, permission, 'https://cogent.test', { isMainFrame: true, requestingUrl: appUrl })).toBe(false)
  expect(requestAllowed(permission)).toBe(false)
})

it.each(['console', 'embedded', 'guest'] as const)('%s 窗口不能继承字体或剪贴板写权限', role => {
  const { check, requestAllowed } = setup()
  const other = page(role)
  for (const permission of ['local-fonts', 'clipboard-sanitized-write']) {
    expect(check(other.contents, permission, 'https://cogent.test', { isMainFrame: true, requestingUrl: appUrl })).toBe(false)
    expect(requestAllowed(permission, other.contents)).toBe(false)
  }
})

it('同源与跨源子frame均拒绝，check省略requestingUrl也不能借主窗口回退提权', () => {
  const { current, check, requestAllowed } = setup()
  for (const permission of ['local-fonts', 'clipboard-sanitized-write']) {
    for (const requestingUrl of [appUrl, 'https://untrusted.test/frame.html', undefined]) {
      const details = { isMainFrame: false, requestingUrl }
      expect(check(current.contents, permission, 'https://untrusted.test', details)).toBe(false)
      expect(requestAllowed(permission, current.contents, details)).toBe(false)
    }
  }
})

it('未知、已销毁、旧主窗口及导航后的文档均不能取得白名单权限', () => {
  const { current, check, requestAllowed, setMain } = setup()
  const details = { isMainFrame: true, requestingUrl: appUrl }
  expect(check(null, 'local-fonts', 'https://cogent.test', details)).toBe(false)
  expect(requestAllowed('local-fonts', current.contents, { isMainFrame: true, requestingUrl: 'https://untrusted.test/' })).toBe(false)
  expect(requestAllowed('local-fonts', current.contents, { isMainFrame: true })).toBe(false)
  current.navigate('https://untrusted.test/')
  expect(requestAllowed('local-fonts')).toBe(false)
  current.navigate(appUrl)
  setMain(page().contents)
  expect(requestAllowed('local-fonts')).toBe(false)
  setMain(current.contents)
  current.destroy()
  expect(requestAllowed('local-fonts')).toBe(false)
  expect(check(current.contents, 'local-fonts', 'https://cogent.test', { isMainFrame: true })).toBe(false)
  setMain(null)
  expect(check(current.contents, 'clipboard-sanitized-write', 'https://cogent.test', details)).toBe(false)
})

it('默认拒绝所有设备级授权', () => {
  const { session } = setup()
  expect(session.setDevicePermissionHandler).toHaveBeenCalledOnce()
  const device = session.setDevicePermissionHandler.mock.calls[0][0] as (details: unknown) => boolean
  expect(device({ deviceType: 'hid', origin: 'https://cogent.test' })).toBe(false)
  expect(device({ deviceType: 'usb', origin: 'https://untrusted.test' })).toBe(false)
})
