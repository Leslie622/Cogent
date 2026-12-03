/** ZIP 后台准入：每任务独立 Worker；终止完成后才交还结果/失败与槽位，避免清理和写盘竞态。 */
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import type { ZipStats } from '../../../shared/safe-zip'
import type { ArchiveExtract, ArchiveExtractRequest, ArchiveReply, ArchiveRequest } from './types'
export type { ArchiveExtract, ArchiveExtractRequest } from './types'

export interface ArchiveExtractorOptions { workerPath?: string; maxWorkers?: number; maxQueued?: number; timeoutMs?: number }
interface Job {
  request: ArchiveExtractRequest
  resolve: (stats: ZipStats) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  abort: () => void
  worker?: Worker
  exited?: Promise<void>
  stopping: boolean
  failure?: Error
  settled?: Promise<void>
}

export class ArchiveExtractor {
  private readonly workerPath: string
  private readonly maxWorkers: number
  private readonly maxQueued: number
  private readonly timeoutMs: number
  private readonly queue: Job[] = []
  private readonly active = new Set<Job>()
  private disposed = false
  private closing?: Promise<void>
  constructor(options: ArchiveExtractorOptions = {}) {
    this.workerPath = options.workerPath ?? process.env.COGENT_ARCHIVE_WORKER ?? join(import.meta.dirname, 'archive-worker.js')
    this.maxWorkers = options.maxWorkers ?? 1
    this.maxQueued = options.maxQueued ?? 4
    this.timeoutMs = options.timeoutMs ?? 60_000
    if (!Number.isInteger(this.maxWorkers) || this.maxWorkers < 1 || !Number.isInteger(this.maxQueued) || this.maxQueued < 0 || !Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new Error('归档 Worker 预算配置无效')
  }

  readonly extract: ArchiveExtract = (request) => {
    if (this.disposed) return Promise.reject(new Error('归档服务已关闭'))
    if (request.signal?.aborted) return Promise.reject(new Error('归档解压已取消'))
    if (this.active.size >= this.maxWorkers && this.queue.length >= this.maxQueued) return Promise.reject(new Error('归档导入队列已满，请稍后重试'))
    return new Promise((resolve, reject) => {
      const job: Job = { request, resolve, reject, stopping: false,
        timer: setTimeout(() => { void this.finish(job, new Error('归档解压超时')) }, this.timeoutMs),
        abort: () => { void this.finish(job, new Error('归档解压已取消')) }
      }
      request.signal?.addEventListener('abort', job.abort, { once: true })
      if (request.signal?.aborted) { job.abort(); return }
      this.queue.push(job)
      this.pump()
    })
  }

  dispose(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.disposed = true
    this.closing = Promise.all([...this.queue, ...this.active].map(job => this.finish(job, new Error('归档服务已关闭')))).then(() => {})
    return this.closing
  }

  private pump(): void {
    while (!this.disposed && this.active.size < this.maxWorkers && this.queue.length > 0) {
      const job = this.queue.shift()!
      this.active.add(job)
      if (job.request.signal?.aborted) { void this.finish(job, new Error('归档解压已取消')); continue }
      try {
        const { sourcePath, destination, limits } = job.request
        const worker = new Worker(this.workerPath, { workerData: { sourcePath, destination, limits } satisfies ArchiveRequest, trackUnmanagedFds: true })
        job.worker = worker
        worker.once('message', (reply: ArchiveReply) => { void this.finish(job, reply.ok ? undefined : new Error(reply.error), reply.ok ? reply.stats : undefined) })
        worker.once('error', (error: Error) => { void this.finish(job, error) })
        job.exited = new Promise(resolve => worker.once('exit', code => {
          resolve()
          if (!job.stopping) void this.finish(job, new Error(`归档 Worker 意外退出（${code}）`))
        }))
      } catch (error) {
        void this.finish(job, error instanceof Error ? error : new Error(String(error)))
      }
    }
  }

  private finish(job: Job, error?: Error, stats?: ZipStats): Promise<void> {
    job.failure ??= error
    if (job.stopping) return job.settled!
    job.stopping = true
    clearTimeout(job.timer)
    const index = this.queue.indexOf(job)
    if (index !== -1) this.queue.splice(index, 1)
    job.settled = (async () => {
      try { await job.worker?.terminate() }
      catch (terminationError) {
        process.stderr.write('[archive] Worker 终止请求失败，等待 exit 后再交还 staging\n')
        await job.exited
        job.failure = new Error('归档 Worker 终止失败', { cause: terminationError })
      }
      // 只有 Worker 已停止，store 才可删除 staging；此后才允许排队任务占用下一槽。
      this.active.delete(job)
      job.request.signal?.removeEventListener('abort', job.abort)
      if (job.failure !== undefined) job.reject(job.failure)
      else job.resolve(stats!)
      this.pump()
    })()
    return job.settled
  }
}

export function createArchiveExtractor(options: ArchiveExtractorOptions = {}): ArchiveExtractor { return new ArchiveExtractor(options) }
/** 非 Host 装配调用也使用 Worker；不提供缺产物时的主线程解压回退。 */
const defaultExtractor = createArchiveExtractor()
export const extractArchive: ArchiveExtract = request => defaultExtractor.extract(request)
