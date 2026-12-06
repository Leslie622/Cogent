/** 用量服务：惰性启动 worker、单连接复用；故障拒绝在途请求，下次可重建。 */
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import type {
  UsageExportParams, UsageExportResult, UsageSessionsParams, UsageSessionsResult, UsageSummaryParams, UsageSummaryResult
} from '../../../protocol'
import type { UsageDescriptor, UsageWorkerRequest, UsageWorkerResponse } from './worker'

export class UsageService {
  private worker?: Worker
  private nextId = 0
  private closed = false
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()

  constructor(private root: string) {}

  dispose(): void {
    this.closed = true
    this.resetWorker(new Error('用量服务已关闭'))
  }

  async summary(descriptors: UsageDescriptor[], windows: Record<string, number>, params: UsageSummaryParams): Promise<UsageSummaryResult> {
    return await this.request({ op: 'summary', descriptors, windows, params }) as UsageSummaryResult
  }

  async sessions(descriptors: UsageDescriptor[], windows: Record<string, number>, params: UsageSessionsParams): Promise<UsageSessionsResult> {
    return await this.request({ op: 'sessions', descriptors, windows, params }) as UsageSessionsResult
  }

  async export(descriptors: UsageDescriptor[], windows: Record<string, number>, params: UsageExportParams): Promise<UsageExportResult> {
    return await this.request({ op: 'export', descriptors, windows, params }) as UsageExportResult
  }

  async rebuild(descriptors: UsageDescriptor[], windows: Record<string, number>): Promise<{ ok: true }> {
    return await this.request({ op: 'rebuild', descriptors, windows }) as { ok: true }
  }

  /** 首字耗时：旁路写入，失败只记诊断，不影响主回合。 */
  recordTiming(sessionId: string, ts: number, ttft: number): void {
    if (this.closed) return
    void this.request({ op: 'timing', descriptors: [], windows: {}, timing: { sessionId, ts, ttft } }).catch((error: unknown) => {
      process.stderr.write(`[host] 用量首字写入失败：${error instanceof Error ? error.message : String(error)}\n`)
    })
  }

  private resetWorker(error: Error): void {
    const worker = this.worker
    this.worker = undefined
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error) }
    this.pending.clear()
    if (worker !== undefined) void worker.terminate()
  }

  private request(payload: Omit<UsageWorkerRequest, 'id'>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('用量服务已关闭'))
    if (this.pending.size >= 64) return Promise.reject(new Error('用量队列已满，请稍后重试'))
    if (this.worker === undefined) {
      const worker = new Worker(process.env.COGENT_USAGE_WORKER ?? join(import.meta.dirname, '..', 'usage-worker.js'), {
        workerData: { root: this.root }, stdout: true, stderr: true
      })
      this.worker = worker
      worker.stdout.on('data', (data: Buffer) => process.stderr.write(data))
      worker.stderr.on('data', (data: Buffer) => process.stderr.write(data))
      worker.on('message', (message: UsageWorkerResponse) => {
        const item = this.pending.get(message.id)
        if (item === undefined) return
        clearTimeout(item.timer)
        this.pending.delete(message.id)
        if ('error' in message) item.reject(new Error(message.error))
        else item.resolve(message.result)
        if (this.pending.size === 0) worker.unref()
      })
      const failed = (error: Error) => {
        if (this.worker !== worker) return
        this.resetWorker(error)
        process.stderr.write(`[host] 用量 worker 失败：${error.message}\n`)
      }
      worker.once('error', failed)
      worker.once('exit', (code) => failed(new Error(`退出码 ${code}`)))
    }
    const worker = this.worker
    worker.ref()
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => this.resetWorker(new Error('用量账本超时，请重试或重建')), 60_000)
      this.pending.set(id, { resolve, reject, timer })
      try { worker.postMessage({ id, ...payload } satisfies UsageWorkerRequest) }
      catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
}
