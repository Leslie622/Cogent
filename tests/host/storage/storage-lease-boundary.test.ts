/** macOS 探测状态机的受控故障：非产品平台不借 Windows 实测宣称通过，但超时/身份/监听有回归。 */
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ servers: [] as EventEmitter[], sockets: [] as EventEmitter[], listen: [] as Array<Error | undefined>, probe: 'stale', lstat: vi.fn(), unlink: vi.fn() }))
vi.mock('node:fs', () => ({ mkdirSync: vi.fn(), realpathSync: { native: () => '/short' }, lstatSync: mocks.lstat, unlinkSync: mocks.unlink }))
vi.mock('node:net', () => ({
  createServer: () => {
    const server = Object.assign(new EventEmitter(), {
      listen: () => { const error = mocks.listen.shift(); queueMicrotask(() => server.emit(error === undefined ? 'listening' : 'error', error)); return server },
      close: (callback: (error?: Error) => void) => { server.emit('close'); callback(); return server }
    })
    mocks.servers.push(server); return server
  },
  createConnection: () => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(() => { queueMicrotask(() => socket.emit('close')); return socket }) })
    if (mocks.probe !== 'timeout') queueMicrotask(() => socket.emit(mocks.probe === 'live' ? 'connect' : mocks.probe === 'closed' ? 'close' : 'error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })))
    mocks.sockets.push(socket); return socket
  }
}))
import { acquireStorageLease, closeStorageLease } from '../../../src/node/storage-lease'
const identity = (ino = 1, socket = true) => ({ ino, dev: 7, isSocket: () => socket })
beforeEach(() => {
  const original = process
  vi.stubGlobal('process', new Proxy(original, { get: (target, property): unknown => property === 'platform' ? 'darwin' : Reflect.get(target, property, target) }))
  mocks.servers.length = 0; mocks.sockets.length = 0; mocks.listen.length = 0
  mocks.probe = 'stale'; mocks.lstat.mockReset().mockReturnValue(identity()); mocks.unlink.mockClear()
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
it('成功与失败的监听都清掉临时error/listening监听，close撤销exit清理监听', async () => {
  const exits = process.listenerCount('exit')
  const lease = await acquireStorageLease('/short', 'host')
  expect(mocks.servers[0].listenerCount('error')).toBe(0)
  expect(mocks.servers[0].listenerCount('listening')).toBe(0)
  expect(process.listenerCount('exit')).toBe(exits + 1)
  await closeStorageLease(lease)
  expect(process.listenerCount('exit')).toBe(exits)
  mocks.listen.push(new Error('listen failed'))
  await expect(acquireStorageLease('/short', 'host')).rejects.toThrow('listen failed')
  expect(mocks.servers[1].listenerCount('error')).toBe(0)
  expect(mocks.servers[1].listenerCount('listening')).toBe(0)
})
it('连接不结束时在一秒内拒绝并销毁socket，不删除未确认的端点', async () => {
  vi.useFakeTimers(); mocks.probe = 'timeout'
  mocks.listen.push(Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }))
  const pending = acquireStorageLease('/short', 'host'), rejected = expect(pending).rejects.toThrow('探测超时')
  await vi.advanceTimersByTimeAsync(1_001); await rejected
  expect(mocks.unlink).not.toHaveBeenCalled()
  expect(mocks.sockets[0].listenerCount('error')).toBe(0)
  expect(mocks.sockets[0].listenerCount('connect')).toBe(0)
})
it('探测socket提前关闭也会拒绝，不留下永久等待', async () => {
  mocks.probe = 'closed'; mocks.listen.push(Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }))
  await expect(acquireStorageLease('/short', 'host')).rejects.toThrow('提前关闭')
  expect(mocks.unlink).not.toHaveBeenCalled()
})
it('探测期间换inode或非socket路径均不删除；原身份不变的stale才能清理重试', async () => {
  mocks.listen.push(Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }))
  mocks.lstat.mockReturnValueOnce(identity(1)).mockReturnValueOnce(identity(2))
  await expect(acquireStorageLease('/short', 'host')).rejects.toThrow('身份已变化')
  expect(mocks.unlink).not.toHaveBeenCalled()
  mocks.listen.push(Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }))
  mocks.lstat.mockReturnValueOnce(identity(1, false))
  await expect(acquireStorageLease('/short', 'host')).rejects.toThrow('不是 socket')
  expect(mocks.unlink).not.toHaveBeenCalled()
  mocks.listen.push(Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }), undefined)
  const lease = await acquireStorageLease('/short', 'host')
  expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(join('/short', '.cogent-host.sock'))
  await closeStorageLease(lease)
})
