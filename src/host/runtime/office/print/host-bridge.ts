/** 静态 HTML 快照经私有 stdio 交 Main 打印，取消/超时撤销请求；Host 不依赖 Electron。 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import type { OfficePrintRequest, OfficePrintResult } from '../../../../protocol'
import { readInput, snapshotInput, type OfficeInput } from '../input'
import type { OfficeRuntimeOwner } from '../runtime-owner'
import type { OfficeJobResult } from '../engine'

const MAX_HTML = 4 * 1024 ** 2, MAX_PDF = 32 * 1024 ** 2
const resultSchema = z.object({ requestId: z.uuid(), pdfBase64: z.string().max(Math.ceil(MAX_PDF / 3) * 4).optional(), error: z.string().max(2000).optional() })
interface Pending { done: (result: OfficePrintResult) => void }
export class OfficeHtmlPrintBridge {
  private readonly pending = new Map<string, Pending>()
  private readonly lifetime = new AbortController()
  private readonly inflight = new Set<Promise<OfficeJobResult>>()
  private active = 0
  constructor(private readonly office: OfficeRuntimeOwner, private readonly send: (method: 'office.print.request' | 'office.print.cancel', value: OfficePrintRequest | { requestId: string }) => void, private readonly enabled: boolean) {}
  accept(raw: unknown): { accepted: boolean } {
    const result = resultSchema.parse(raw), pending = this.pending.get(result.requestId)
    if (pending === undefined) return { accepted: false }
    pending.done(result); return { accepted: true }
  }
  async print(sessionId: string, input: OfficeInput, landscape = false, signal?: AbortSignal): Promise<OfficeJobResult> {
    if (!this.enabled) throw new Error('静态 HTML 打印仅在 Electron 桌面壳可用')
    if (this.active >= 2) throw new Error('静态打印并发已满')
    const combined = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000), ...(signal === undefined ? [] : [signal])])
    combined.throwIfAborted()
    this.active++
    const task = this.printSnapshot(sessionId, input, landscape, combined)
    this.inflight.add(task)
    try { return await task }
    finally { this.active--; this.inflight.delete(task) }
  }
  private async printSnapshot(sessionId: string, input: OfficeInput, landscape: boolean, combined: AbortSignal): Promise<OfficeJobResult> {
    const snapshot = await mkdtemp(join(tmpdir(), 'cogent-html-print-'))
    let document: Awaited<ReturnType<typeof readInput>>
    let pin: Awaited<ReturnType<OfficeRuntimeOwner['pinOutput']>> | undefined
    try {
      pin = input.outputSessionId === undefined || input.path === undefined ? undefined : await this.office.pinOutput(sessionId, input.path, combined)
      const frozen = await snapshotInput({ ...input, ...(pin === undefined ? {} : { expectedSha256: pin.sha256 }) }, snapshot, combined, MAX_HTML)
      document = await readInput({ path: frozen.path }, combined, MAX_HTML)
      if (createHash('sha256').update(document.bytes).digest('hex') !== frozen.sha256) throw new Error('HTML打印快照读取期间已变化')
    } finally { pin?.release(); await rm(snapshot, { recursive: true, force: true }) }
    const { bytes, name } = document
    if (!/\.html?$/i.test(name) || bytes.length > MAX_HTML) throw new Error('静态打印只接受不超过4MiB的HTML文件')
    const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const requestId = randomUUID()
    const result = await new Promise<OfficePrintResult>((resolve, reject) => {
      const finish = (value: OfficePrintResult) => { cleanup(); resolve(value) }
      const abort = () => { cleanup(); this.send('office.print.cancel', { requestId }); reject(combined.reason instanceof Error ? combined.reason : new Error('静态打印已取消')) }
      const cleanup = () => { this.pending.delete(requestId); combined.removeEventListener('abort', abort) }
      this.pending.set(requestId, { done: finish })
      combined.addEventListener('abort', abort, { once: true })
      if (combined.aborted) { abort(); return }
      try { this.send('office.print.request', { requestId, html, landscape }) }
      catch (error) { cleanup(); reject(error instanceof Error ? error : new Error('静态打印通道发送失败')) }
    })
    combined.throwIfAborted()
    if (result.error !== undefined) throw new Error(`HTML打印失败：${result.error}`)
    if (result.pdfBase64 === undefined || !/^[A-Za-z0-9+/]*={0,2}$/.test(result.pdfBase64)) throw new Error('HTML打印未返回有效PDF')
    const pdf = Buffer.from(result.pdfBase64, 'base64')
    if (pdf.length > MAX_PDF || !pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('HTML打印结果不是预算内PDF')
    const outputDir = this.office.newOutputDir(), path = join(outputDir, name.replace(/\.html?$/i, '.pdf'))
    try {
      await mkdir(outputDir, { recursive: true }); await writeFile(path, pdf, { flag: 'wx', signal: combined })
      const output: OfficeJobResult = { outputDir, files: [{ path, relPath: path.slice(outputDir.length + 1), mime: 'application/pdf', bytes: pdf.length }], backend: 'electron-chromium-static', warnings: [], details: { sourceFormat: 'html', scriptPolicy: 'disabled', externalResources: 'blocked' } }
      await this.office.registerPrintedOutput(output, sessionId, combined)
      return output
    } catch (error) { await rm(outputDir, { recursive: true, force: true }); throw error }
  }
  async dispose(): Promise<void> { this.lifetime.abort(); await Promise.allSettled([...this.inflight]) }
}
