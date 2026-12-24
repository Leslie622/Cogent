/** 一次验证一个 Worker：原始 buffer 双向 transfer，取消/失败/超时都终止执行单元。 */
import { isOfficeArchive, OFFICE_ARCHIVE_LIMITS, type OfficeArchiveReply } from './office-archive-profile'

interface ValidationOptions { createWorker?: () => Worker; timeoutMs?: number }
const createWorker = (): Worker => new Worker(new URL('./office-archive-worker.ts', import.meta.url), { type: 'module' })
const cancelled = (signal: AbortSignal | undefined): Error => signal?.reason instanceof Error
  ? signal.reason : new DOMException('Office 文档校验已取消', 'AbortError')

export async function validateOfficeArchiveInWorker(buffer: ArrayBuffer, name: string, signal?: AbortSignal, options: ValidationOptions = {}): Promise<ArrayBuffer> {
  signal?.throwIfAborted()
  if (buffer.byteLength > OFFICE_ARCHIVE_LIMITS.compressedBytes) throw new Error('Office 文件压缩字节超过预览预算')
  if (!isOfficeArchive(buffer, name)) return buffer
  return new Promise<ArrayBuffer>((resolve, reject) => {
    let worker: Worker
    try { worker = (options.createWorker ?? createWorker)() }
    catch (cause) { reject(new Error('Office 文档校验 Worker 无法启动', { cause })); return }
    const expectedBytes = buffer.byteLength
    let settled = false
    const finish = (error?: Error, result?: ArrayBuffer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer); signal?.removeEventListener('abort', abort)
      worker.removeEventListener('message', message)
      worker.removeEventListener('error', failed)
      worker.removeEventListener('messageerror', unreadable)
      worker.terminate()
      if (error !== undefined) reject(error); else resolve(result!)
    }
    const abort = (): void => finish(cancelled(signal))
    const message = (event: MessageEvent<unknown>): void => {
      if (signal?.aborted === true) { abort(); return }
      const reply = event.data as Partial<OfficeArchiveReply> | null
      if (reply?.ok === true && 'buffer' in reply && reply.buffer instanceof ArrayBuffer && reply.buffer.byteLength === expectedBytes) {
        finish(undefined, reply.buffer)
      } else finish(new Error(reply?.ok === false && typeof reply.error === 'string' ? reply.error : 'Office 文档校验 Worker 回包无效'))
    }
    const failed = (event: ErrorEvent): void => { event.preventDefault(); finish(new Error(event.message || 'Office 文档校验 Worker 异常退出')) }
    const unreadable = (): void => finish(new Error('Office 文档校验 Worker 回包无法读取'))
    const timer = setTimeout(() => finish(new Error('Office 文档校验超过 30 秒，已终止')), options.timeoutMs ?? 30_000)
    worker.addEventListener('message', message)
    worker.addEventListener('error', failed)
    worker.addEventListener('messageerror', unreadable)
    signal?.addEventListener('abort', abort, { once: true })
    // 注册与派发之间再查一次，覆盖创建 Worker 时刚好发生的取消。
    if (signal?.aborted === true) { abort(); return }
    try { worker.postMessage({ buffer, name }, [buffer]) }
    catch (cause) { finish(new Error('Office 文档字节无法交给校验 Worker', { cause })) }
  })
}

/** 不信任 Content-Length；真实读取也受压缩输入预算约束。 */
export async function readOfficeResponse(response: Response, signal: AbortSignal): Promise<ArrayBuffer> {
  if (!response.ok) throw new Error('Office文件字节加载失败')
  const limit = OFFICE_ARCHIVE_LIMITS.compressedBytes
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > limit) {
    void response.body?.cancel().catch(() => {})
    throw new Error('Office 文件压缩字节超过预览预算')
  }
  if (response.body === null) {
    const buffer = await response.arrayBuffer(); signal.throwIfAborted()
    if (buffer.byteLength > limit) throw new Error('Office 文件压缩字节超过预览预算')
    return buffer
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let total = 0
  const abort = (): void => { void reader.cancel(signal.reason).catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    for (;;) {
      const { value, done } = await reader.read(); signal.throwIfAborted()
      if (done) break
      total += value.byteLength
      if (total > limit) throw new Error('Office 文件压缩字节超过预览预算')
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
    return bytes.buffer
  } finally {
    signal.removeEventListener('abort', abort)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
