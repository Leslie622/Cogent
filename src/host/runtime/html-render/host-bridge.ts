/**
 * HTML 预览与多宽测量经私有 stdio 交 Main 的隐藏 Electron 执行器；取消与超时撤销请求，Host 不依赖 Electron。
 *
 * Host 冻结的页面字节随请求发出，Main 不读磁盘路径。只有桌面壳在位时通道才可用：无壳 Host 不声明这两个工具，
 * 不让调用等待不存在的 Main。回执按字节与条数上限核对后才交给调用方，迟到的回执没有归属，不收。
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { HTML_RENDER_LIMITS, type HtmlMeasureRequest, type HtmlPreviewRequest, type HtmlPreviewResult } from '../../../protocol'

export type HtmlRenderControl = 'html.preview.request' | 'html.preview.cancel' | 'html.measure.request' | 'html.measure.cancel'

const consoleMessage = z.object({ level: z.enum(['log', 'info', 'warning', 'error']), text: z.string().max(HTML_RENDER_LIMITS.consoleChars) })
const previewResultSchema = z.object({
  requestId: z.uuid(),
  pngBase64: z.string().max(Math.ceil(HTML_RENDER_LIMITS.pngBytes / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/).optional(),
  width: z.number().int().min(HTML_RENDER_LIMITS.minWidth).max(HTML_RENDER_LIMITS.maxWidth).optional(),
  contentHeight: z.number().min(0).max(1e7).optional(),
  capturedTop: z.number().int().min(0).optional(),
  capturedHeight: z.number().int().min(0).max(HTML_RENDER_LIMITS.captureHeight).optional(),
  console: z.array(consoleMessage).max(HTML_RENDER_LIMITS.consoleMessages).optional(),
  consoleDropped: z.number().int().min(0).max(100_000).optional(),
  error: z.string().max(2000).optional()
})
const measureResultSchema = z.object({
  requestId: z.uuid(),
  heights: z.array(z.tuple([z.number().int().min(HTML_RENDER_LIMITS.minWidth).max(HTML_RENDER_LIMITS.maxWidth), z.number().int().positive().max(1e7)])).max(24),
  error: z.string().max(2000).optional()
})
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const asError = (reason: unknown, fallback: string): Error => reason instanceof Error ? reason : new Error(fallback)

interface Pending { done: (raw: unknown) => void }
interface Waiter { admit: () => void; reject: (error: Error) => void }
/** 回执解析（箭头函数：解耦 this，可直接作为值传递） */
const readReport = {
  preview: (raw: unknown) => previewResultSchema.parse(raw),
  measure: (raw: unknown) => measureResultSchema.parse(raw)
}

export class HtmlRenderBridge {
  private readonly pending = new Map<string, Pending>()
  private readonly lifetime = new AbortController()
  private readonly queue: Waiter[] = []
  private active = 0

  constructor(private readonly send: (method: HtmlRenderControl, value: unknown) => void, private readonly enabled: boolean) {}

  /** 桌面壳在位才有执行器。 */
  get available(): boolean { return this.enabled }

  /** Main → Host 的预览回执；形状不符直接拒绝，未知或迟到的 requestId 不收。 */
  acceptPreview(raw: unknown): { accepted: boolean } { return this.accept(raw, readReport.preview) }
  acceptMeasure(raw: unknown): { accepted: boolean } { return this.accept(raw, readReport.measure) }
  private accept(raw: unknown, parse: (value: unknown) => { requestId: string }): { accepted: boolean } {
    const result = parse(raw), pending = this.pending.get(result.requestId)
    if (pending === undefined) return { accepted: false }
    pending.done(result)
    return { accepted: true }
  }

  /**
   * 预览：总期限从入队起算，覆盖排队、加载与截图。执行器回的失败、通道故障、取消与超时都抛错，
   * 由工具整理成给模型的原因。
   */
  async preview(request: Omit<HtmlPreviewRequest, 'requestId'>, signal?: AbortSignal): Promise<HtmlPreviewResult> {
    if (!this.enabled) throw new Error('HTML 预览仅在桌面应用内可用')
    const timeout = AbortSignal.timeout(HTML_RENDER_LIMITS.previewTimeoutMs)
    const bound = AbortSignal.any([this.lifetime.signal, timeout, ...(signal === undefined ? [] : [signal])])
    const release = await this.slot(bound).catch((error: unknown) => { throw this.describe(error, bound, timeout, signal) })
    try {
      const result = await this.exchange(bound, 'html.preview.request', 'html.preview.cancel', request, readReport.preview).catch((error: unknown) => { throw this.describe(error, bound, timeout, signal) })
      if (result.error !== undefined) throw new Error(`预览执行失败：${result.error}`)
      if (result.pngBase64 !== undefined) {
        const png = Buffer.from(result.pngBase64, 'base64')
        if (png.byteLength > HTML_RENDER_LIMITS.pngBytes || !png.subarray(0, 8).equals(PNG)) throw new Error('预览结果不是预算内的 PNG 截图')
      }
      return result
    } finally { release() }
  }

  /**
   * 多宽测量：只回内容高度。超时、通道不可用或执行器出错都回 undefined——测量失败只丢 `heights`，
   * 不能冒充发布失败；调用方自己取消时照常抛出。
   */
  async measure(request: Omit<HtmlMeasureRequest, 'requestId'>, signal?: AbortSignal): Promise<Array<[number, number]> | undefined> {
    if (!this.enabled) return undefined
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(HTML_RENDER_LIMITS.measureTimeoutMs)
    const bound = AbortSignal.any([this.lifetime.signal, timeout, ...(signal === undefined ? [] : [signal])])
    try {
      const release = await this.slot(bound)
      try {
        const result = await this.exchange(bound, 'html.measure.request', 'html.measure.cancel', request, readReport.measure)
        return result.error === undefined ? result.heights : undefined
      } finally { release() }
    } catch {
      if (signal?.aborted === true) throw asError(signal.reason, '预览已取消')
      return undefined
    }
  }

  /** 执行器并发名额：测量整体占一个名额，它内部另按自己的并发加载；排队中可取消。 */
  private slot(signal: AbortSignal): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      let released = false
      const release = (): void => {
        // 幂等释放，防止重复调用把 active 计数减穿
        if (released) return
        released = true
        const next = this.queue.shift()
        if (next === undefined) this.active--
        else next.admit()
      }
      if (this.active < HTML_RENDER_LIMITS.previews) { this.active++; resolve(release); return }
      const waiter: Waiter = {
        // 名额由 release 直接移交，active 保持不变，避免每次排队交接泄漏计数直至永久死锁
        admit: () => { signal.removeEventListener('abort', abort); resolve(release) },
        reject: (error) => reject(error)
      }
      const abort = (): void => {
        const at = this.queue.indexOf(waiter)
        if (at >= 0) this.queue.splice(at, 1)
        reject(asError(signal.reason, '预览已取消'))
      }
      this.queue.push(waiter)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  private exchange<T>(signal: AbortSignal, method: HtmlRenderControl, cancel: HtmlRenderControl, body: object, settle: (raw: unknown) => T): Promise<T> {
    signal.throwIfAborted()
    const requestId = randomUUID()
    return new Promise<T>((resolve, reject) => {
      const cleanup = (): void => { this.pending.delete(requestId); signal.removeEventListener('abort', abort) }
      const finish = (raw: unknown): void => { cleanup(); try { resolve(settle(raw)) } catch (error) { reject(asError(error, '预览回执无法解析')) } }
      const abort = (): void => { cleanup(); this.sendQuietly(cancel, { requestId }); reject(asError(signal.reason, '预览已取消')) }
      this.pending.set(requestId, { done: finish })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) { abort(); return }
      try { this.send(method, { requestId, ...body }) }
      catch (error) { cleanup(); reject(asError(error, '预览通道发送失败')) }
    })
  }

  private sendQuietly(method: HtmlRenderControl, value: unknown): void {
    try { this.send(method, value) }
    catch (error) { process.stderr.write(`[html-render] 撤销请求发送失败：${error instanceof Error ? error.message : String(error)}\n`) }
  }

  /** 因取消而失败时按来源换成可读说明（调用方自己的原因原样保留）；其他失败原样抛出。 */
  private describe(error: unknown, signal: AbortSignal, timeout: AbortSignal, caller: AbortSignal | undefined): Error {
    if (!signal.aborted) return asError(error, '预览失败')
    if (caller?.aborted === true) return asError(caller.reason, '预览已取消')
    if (timeout.aborted && !this.lifetime.signal.aborted) return new Error(`预览执行超过 ${HTML_RENDER_LIMITS.previewTimeoutMs / 1000} 秒未完成`)
    return asError(signal.reason, '预览已取消')
  }

  dispose(): void {
    // 带上原因中止：排队与在途的请求都按它拒绝，模型看到的是可读说明而不是通用的中止错误
    const reason = new Error('Host 正在退出，预览已取消')
    this.lifetime.abort(reason)
    for (const waiter of this.queue.splice(0)) waiter.reject(reason)
  }
}
