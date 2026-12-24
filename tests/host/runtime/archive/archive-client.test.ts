/** Worker 生命周期用受控 terminate 核顺序：不能先拒绝让 store 删目录，再等待解压线程停止。 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { spawned } = vi.hoisted(() => ({ spawned: vi.fn() }))
vi.mock('node:worker_threads', () => ({ Worker: class { constructor(...args: unknown[]) { return spawned(...args) as object } } }))
import { createArchiveExtractor } from '../../../../src/host/runtime/archive/client'

function thread() {
  let stop!: () => void
  return Object.assign(new EventEmitter(), { terminate: vi.fn(() => new Promise<number>(resolve => { stop = () => resolve(0) })), stopped: () => stop() })
}
const request = { sourcePath: '/fixture/archive.zip', destination: '/fixture/private', limits: { compressedBytes: 100, entries: 10, entryBytes: 100, totalBytes: 100 } }
beforeEach(() => { vi.useFakeTimers(); spawned.mockReset() })
afterEach(() => vi.useRealTimers())

it('取消在途任务后等待 terminate 完成才拒绝并启动下一任务，队列有界', async () => {
  const first = thread(), second = thread()
  spawned.mockReturnValueOnce(first).mockReturnValueOnce(second)
  const client = createArchiveExtractor({ maxWorkers: 1, maxQueued: 1 })
  const signal = new AbortController()
  const pending = client.extract({ ...request, signal: signal.signal }).catch((error: unknown) => error)
  const next = client.extract(request)
  await expect(client.extract(request)).rejects.toThrow('队列已满')
  let settled = false; void pending.then(() => { settled = true })
  signal.abort(); await Promise.resolve()
  expect(first.terminate).toHaveBeenCalledOnce()
  expect(settled).toBe(false); expect(spawned).toHaveBeenCalledOnce()
  first.stopped()
  expect(await pending).toEqual(new Error('归档解压已取消'))
  expect(spawned).toHaveBeenCalledTimes(2)
  second.emit('message', { ok: true, stats: { entries: 1, totalBytes: 5, compressedBytesRead: 5 } })
  second.stopped()
  expect(await next).toEqual({ entries: 1, totalBytes: 5, compressedBytesRead: 5 })
  await client.dispose()
})

it('排队取消不产生 Worker，timeout 与 dispose 都等待在途线程停止', async () => {
  const worker = thread(); spawned.mockReturnValue(worker)
  const client = createArchiveExtractor({ timeoutMs: 100 })
  const pending = client.extract(request).catch((error: unknown) => error)
  const cancel = new AbortController()
  const queued = client.extract({ ...request, signal: cancel.signal }).catch((error: unknown) => error)
  cancel.abort()
  expect(await queued).toEqual(new Error('归档解压已取消'))
  await vi.advanceTimersByTimeAsync(100)
  expect(worker.terminate).toHaveBeenCalledOnce()
  let disposed = false; const closing = client.dispose().then(() => { disposed = true })
  await Promise.resolve(); expect(disposed).toBe(false)
  worker.stopped()
  expect(await pending).toEqual(new Error('归档解压超时'))
  await closing
  await expect(client.extract(request)).rejects.toThrow('已关闭')
  expect(spawned).toHaveBeenCalledOnce()
})

it('Worker 错误、异常退出或解码失败都先收敛线程，dispose 清空队列', async () => {
  for (const kind of ['error', 'exit', 'message'] as const) {
    const worker = thread(); spawned.mockReturnValue(worker)
    const client = createArchiveExtractor()
    const pending = client.extract(request).catch((error: unknown) => error)
    if (kind === 'error') worker.emit('error', new Error('worker broke'))
    else if (kind === 'exit') worker.emit('exit', 2)
    else worker.emit('message', { ok: false, error: 'CRC mismatch' })
    expect(worker.terminate).toHaveBeenCalledOnce()
    worker.stopped(); expect(await pending).toBeInstanceOf(Error)
    await client.dispose()
  }
  const worker = thread(); spawned.mockReturnValue(worker)
  const client = createArchiveExtractor()
  const active = client.extract(request).catch((error: unknown) => error)
  const queued = client.extract(request).catch((error: unknown) => error)
  const closing = client.dispose()
  expect(await queued).toEqual(new Error('归档服务已关闭'))
  worker.stopped(); await closing
  expect(await active).toEqual(new Error('归档服务已关闭'))
})

it('终止请求失败时不先拒绝交出 staging，等待真实 exit 确认', async () => {
  const worker = thread()
  worker.terminate.mockRejectedValueOnce(new Error('termination failed'))
  spawned.mockReturnValue(worker)
  const client = createArchiveExtractor(), signal = new AbortController()
  let settled = false
  const pending = client.extract({ ...request, signal: signal.signal }).catch((error: unknown) => { settled = true; return error })
  signal.abort(); await Promise.resolve(); await Promise.resolve()
  expect(settled).toBe(false)
  worker.emit('exit', 0)
  expect(await pending).toBeInstanceOf(Error)
  await client.dispose()
})

it('信号注册时已中止也不生成 Worker，避免检查与监听之间的竞态', async () => {
  const controller = new AbortController(), original = controller.signal.addEventListener.bind(controller.signal)
  vi.spyOn(controller.signal, 'addEventListener').mockImplementationOnce((...args) => { original(...args); controller.abort() })
  const client = createArchiveExtractor()
  await expect(client.extract({ ...request, signal: controller.signal })).rejects.toThrow('已取消')
  expect(spawned).not.toHaveBeenCalled()
  await client.dispose()
})

it('成功消息到达但线程尚未收敛时 dispose 仍拒绝，不能让 store 在退出期间提交', async () => {
  const worker = thread(); spawned.mockReturnValue(worker)
  const client = createArchiveExtractor()
  const pending = client.extract(request).catch((error: unknown) => error)
  worker.emit('message', { ok: true, stats: { entries: 1, totalBytes: 1, compressedBytesRead: 1 } })
  const closing = client.dispose()
  worker.stopped()
  await closing
  expect(await pending).toEqual(new Error('归档服务已关闭'))
})
