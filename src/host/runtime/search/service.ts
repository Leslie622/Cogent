/** Host 搜索编排：worker 惰性启动、单连接复用；故障拒绝在途请求，下次可重新启动。 */
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import type { SearchPage, SearchQuery } from '../../../shared/session-search'
import type { SearchDescriptor } from './corpus'
import type { SearchWorkerRequest, SearchWorkerResponse } from './worker'

type Payload = Omit<SearchWorkerRequest, 'id'>
type Result = SearchPage | { ok: true }
interface QueuedSearch { source: string; payload: Payload; resolve: (result: Result) => void; reject: (error: Error) => void }

export class SessionSearchService {
  private worker?: Worker
  private nextId = 0
  private closed = false
  private current?: QueuedSearch
  private queue: QueuedSearch[] = []
  private pending = new Map<number, { resolve: (result: SearchPage | { ok: true }) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  constructor(private root: string) {}
  async search(query: SearchQuery, descriptors: SearchDescriptor[], allowedSessionIds?: string[], source = 'desktop'): Promise<SearchPage> {
    const key = JSON.stringify([source, query.projectId, query.sessionId, query.includeArchived, allowedSessionIds])
    return await this.enqueue(key, { query, descriptors, allowedSessionIds }) as SearchPage
  }
  async rebuild(): Promise<{ ok: true }> { return await this.enqueue(`rebuild:${++this.nextId}`, { descriptors: [], rebuild: true }) as { ok: true } }
  dispose(): void {
    this.closed = true
    for (const job of this.queue.splice(0)) job.reject(new Error('搜索服务已关闭'))
    this.current?.reject(new Error('搜索服务已关闭'))
    this.resetWorker(new Error('搜索服务已关闭'))
  }
  private resetWorker(error: Error): void {
    const worker = this.worker
    this.worker = undefined
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error) }
    this.pending.clear()
    if (worker !== undefined) void worker.terminate()
  }
  private enqueue(source: string, payload: Payload): Promise<Result> {
    if (this.closed) return Promise.reject(new Error('搜索服务已关闭'))
    const superseded = new Error('搜索已由更新的查询替代')
    const index = this.queue.findIndex(item => item.source === source)
    if (index >= 0) this.queue.splice(index, 1)[0].reject(superseded)
    if (this.current?.source === source) this.current.reject(superseded)
    if (this.queue.length >= 64) return Promise.reject(new Error('搜索队列已满，请稍后重试'))
    return new Promise((resolve, reject) => { this.queue.push({ source, payload, resolve, reject }); this.pump() })
  }
  private pump(): void {
    if (this.closed || this.current !== undefined) return
    const job = this.queue.shift()
    if (job === undefined) return
    this.current = job
    void this.request(job.payload).then(job.resolve, job.reject).finally(() => { this.current = undefined; this.pump() })
  }
  private request(payload: Payload): Promise<Result> {
    if (this.worker === undefined) {
      const worker = new Worker(process.env.COGENT_SEARCH_WORKER ?? join(import.meta.dirname, '..', 'search-worker.js'), { workerData: { root: this.root }, stdout: true, stderr: true })
      this.worker = worker
      worker.stdout.on('data', (data: Buffer) => process.stderr.write(data))
      worker.stderr.on('data', (data: Buffer) => process.stderr.write(data))
      worker.on('message', (message: SearchWorkerResponse) => {
        const item = this.pending.get(message.id)
        if (item === undefined) return
        clearTimeout(item.timer); this.pending.delete(message.id)
        if ('error' in message) item.reject(new Error(message.error))
        else item.resolve(message.result)
        if (this.pending.size === 0) worker.unref()
      })
      const failed = (error: Error) => { if (this.worker === worker) { this.resetWorker(error); process.stderr.write(`[host] 搜索 worker 失败：${error.message}\n`) } }
      worker.once('error', failed)
      worker.once('exit', (code) => failed(new Error(`退出码 ${code}`)))
    }
    const worker = this.worker
    worker.ref()
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => this.resetWorker(new Error('搜索超时，请重试或重建索引')), 60_000)
      this.pending.set(id, { resolve, reject, timer })
      try { worker.postMessage({ id, ...payload } satisfies SearchWorkerRequest) }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))) }
    })
  }
}
