/** 工作线程背压的黑盒合同：同源仅最新、不同主体隔离、超时终止后可重启。 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionSearchService } from '../../../../src/host/runtime/search/service'

const state = vi.hoisted(() => ({ workers: [] as Array<EventEmitter & { requests: Array<{ id: number; query?: { query: string } }>; terminate: ReturnType<typeof vi.fn> }> }))
vi.mock('node:worker_threads', () => ({ Worker: class extends EventEmitter {
  requests: Array<{ id: number; query?: { query: string } }> = []
  stdout = new EventEmitter(); stderr = new EventEmitter(); terminate = vi.fn(() => Promise.resolve(0))
  constructor() { super(); state.workers.push(this) }
  postMessage(value: { id: number; query?: { query: string } }) { this.requests.push(value) }
  ref() {} unref() {}
} }))
const empty = { items: [], issues: [], total: 0 }
beforeEach(() => { state.workers.length = 0; vi.useFakeTimers() })
afterEach(() => vi.useRealTimers())
const tick = async () => { for (let index = 0; index < 8; index++) await Promise.resolve() }
it('快速输入替代旧等待者，只派发最后查询，不影响另一主体', async () => {
  const service = new SessionSearchService('unused')
  const first = service.search({ query: 'a' }, []).catch(error => error as Error)
  const second = service.search({ query: 'ab' }, []).catch(error => error as Error)
  const other = service.search({ query: 'private' }, [], ['private-session'], 'other')
  const last = service.search({ query: 'abc' }, [])
  expect(await first).toBeInstanceOf(Error); expect(await second).toBeInstanceOf(Error)
  const worker = state.workers[0]; expect(worker.requests).toHaveLength(1)
  worker.emit('message', { id: worker.requests[0].id, result: empty }); await tick()
  expect(worker.requests[1].query?.query).toBe('private')
  worker.emit('message', { id: worker.requests[1].id, result: empty }); await other; await tick()
  expect(worker.requests[2].query?.query).toBe('abc')
  worker.emit('message', { id: worker.requests[2].id, result: empty }); expect(await last).toEqual(empty)
  service.dispose()
})
it('超时终止旧线程、忽略迟到回包，下一请求重建；dispose拒绝全部等待者', async () => {
  const service = new SessionSearchService('unused')
  const old = service.search({ query: 'blocked' }, []).catch(error => error as Error)
  await vi.advanceTimersByTimeAsync(60_000)
  const expired = await old
  expect(expired instanceof Error && expired.message).toContain('超时'); expect(state.workers[0].terminate).toHaveBeenCalledOnce()
  const current = service.search({ query: 'retry' }, []).catch(error => error as Error)
  const queued = service.search({ query: 'other' }, [], undefined, 'other').catch(error => error as Error)
  expect(state.workers).toHaveLength(2)
  state.workers[0].emit('message', { id: 1, result: empty })
  service.dispose()
  const stopped = await current, waiting = await queued
  expect(stopped instanceof Error && stopped.message).toContain('关闭'); expect(waiting instanceof Error && waiting.message).toContain('关闭')
  await expect(service.search({ query: '' }, [])).rejects.toThrow('关闭')
})
