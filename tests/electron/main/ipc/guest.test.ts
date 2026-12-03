/** Guest 票据绑定可信文档和 Host 代次；旧文档撤销不依赖已失效的 IPC 调用身份。 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { IPC } from '../../../../src/shared/ipc'
import type { IpcDeps } from '../../../../src/electron/main/ipc'
const { handlers, trustedGuest } = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(), trustedGuest: vi.fn(() => true) }))
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) } }))
vi.mock('../../../../src/electron/main/webview-policy', () => ({ isTrustedAppGuest: trustedGuest }))
import { registerTrustedContents } from '../../../../src/electron/main/ipc/trusted'
import { registerGuestIpc } from '../../../../src/electron/main/ipc/guest'

const url = 'https://cogent.test/demo.html'
function setup() {
  const frame = { url, isDestroyed: () => false }
  const emitter = Object.assign(new EventEmitter(), { getURL: () => url, mainFrame: frame, isDestroyed: () => false, hostWebContents: {} })
  const contents = emitter as unknown as WebContents
  registerTrustedContents(contents, 'guest', url)
  let generation = 1
  const host = { getHttpPort: vi.fn(() => 12345), getGeneration: () => generation,
    issueCapability: vi.fn<(scope: string, constraints: { kind: 'guest'; subjectId: string }) => Promise<{ ticket: string; scope: string; expiresAt: number }>>().mockResolvedValue({ ticket: 'one-use', scope: 'write', expiresAt: 30000 }),
    revokeCapability: vi.fn<(subjectId: string, generation: number) => Promise<{ revoked: boolean }>>().mockResolvedValue({ revoked: true }) }
  registerGuestIpc({ host } as unknown as IpcDeps)
  const invoke = () => handlers.get(IPC.guestCredentials)!({ sender: contents, senderFrame: frame })
  return { host, emitter, contents, frame, invoke, restart: () => { generation++ } }
}

beforeEach(() => { handlers.clear(); trustedGuest.mockReturnValue(true) })
afterEach(() => vi.restoreAllMocks())

it('只有可信 Guest 主框架可以取票，同文档重签保留服务端主体且不接受页面输入', async () => {
  const app = setup()
  expect(await app.invoke()).toMatchObject({ ticket: 'one-use', scope: 'write', httpPort: 12345 })
  await app.invoke()
  expect(app.host.issueCapability.mock.calls[0]).toEqual(app.host.issueCapability.mock.calls[1])
  expect(app.host.issueCapability.mock.calls[0][1].kind).toBe('guest')
  expect(app.host.issueCapability.mock.calls[0][1].subjectId).toBeTypeOf('string')
  trustedGuest.mockReturnValue(false)
  await expect(app.invoke()).rejects.toThrow('可信应用')
  trustedGuest.mockReturnValue(true)
  await expect(handlers.get(IPC.guestCredentials)!({ sender: app.contents, senderFrame: {} })).rejects.toThrow('未获授权')
})

it('同 URL 重载撤销旧主体并为新文档创建不同主体，页内导航不撤销', async () => {
  const app = setup()
  await app.invoke()
  const old = app.host.issueCapability.mock.calls[0][1].subjectId
  app.emitter.emit('did-start-navigation', {}, url + '#section', true, true)
  expect(app.host.revokeCapability).not.toHaveBeenCalled()
  app.emitter.emit('did-start-navigation', {}, url, false, true)
  expect(app.host.revokeCapability).toHaveBeenCalledWith(old, 1)
  await app.invoke()
  const next = app.host.issueCapability.mock.calls[1][1].subjectId
  expect(next).not.toBe(old)
  app.emitter.emit('destroyed')
  expect(app.host.revokeCapability).toHaveBeenLastCalledWith(next, 1)
})

it('签票期间重载拒绝旧回包，其撤销只能指向旧主体', async () => {
  const app = setup()
  let release!: (value: { ticket: string; scope: string; expiresAt: number }) => void
  app.host.issueCapability.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const pending = app.invoke(), assertion = expect(pending).rejects.toThrow('文档已失效')
  const old = app.host.issueCapability.mock.calls[0][1].subjectId
  app.emitter.emit('did-start-navigation', {}, url, false, true)
  await app.invoke()
  const next = app.host.issueCapability.mock.calls[1][1].subjectId
  release({ ticket: 'late', scope: 'write', expiresAt: 30000 })
  await assertion
  expect(app.host.revokeCapability.mock.calls.every(([subjectId]) => subjectId === old)).toBe(true)
  expect(app.host.revokeCapability.mock.calls.some(([subjectId]) => subjectId === next)).toBe(false)
})

it('崩溃撤销当前文档，Host 重启后的新主体绑定新代次', async () => {
  const app = setup()
  await app.invoke()
  const old = app.host.issueCapability.mock.calls[0][1].subjectId
  app.emitter.emit('render-process-gone', {}, { reason: 'crashed' })
  expect(app.host.revokeCapability).toHaveBeenCalledWith(old, 1)
  app.restart(); await app.invoke()
  const next = app.host.issueCapability.mock.calls[1][1].subjectId
  app.emitter.emit('destroyed')
  expect(app.host.revokeCapability).toHaveBeenLastCalledWith(next, 2)
})

it('签票期间 Host 换代拒绝旧回包，旧清理仍绑定原 Host', async () => {
  const app = setup()
  let release!: (value: { ticket: string; scope: string; expiresAt: number }) => void
  app.host.issueCapability.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const pending = app.invoke(), assertion = expect(pending).rejects.toThrow('文档已失效')
  const old = app.host.issueCapability.mock.calls[0][1].subjectId
  app.restart(); release({ ticket: 'old-host', scope: 'write', expiresAt: 30000 })
  await assertion
  expect(app.host.revokeCapability).toHaveBeenCalledWith(old, 1)
  await app.invoke()
  expect(app.host.issueCapability.mock.calls[1][1].subjectId).not.toBe(old)
})
