/**
 * 对话内 HTML 可视化的 owner：授权读取、冻结页面、快照提交、持久引用与查看租约。
 *
 * 生命周期（方案 §6.2）：execute 暂存候选 → 完整 afterToolCall 最终成功后原子发布快照并调用内测量 →
 * 返回引用 → pi 把工具结果写入转录（onMessageCommitted）→ 引用才算持久发布，才投影到对话。
 * 任一失败、取消或转录未提交都撤销候选与已发布但无人引用的字节，不回成功引用。
 *
 * 引用不是读取能力：查看时另核根会话、持久引用与调用者；Main 再签临时展示授权（租约）。
 * Host 是快照、授权、提交与保留的唯一 owner，不依赖 Electron——浏览执行经请求桥交给 Main。
 */
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
  HTML_RENDER_LIMITS,
  readHtmlRenderReference,
  type HtmlRenderAcquireParams,
  type HtmlRenderLease,
  type HtmlRenderReference,
  type HtmlRenderThemeWire
} from '../../../protocol'
import type { FileDescriptor } from '../../../shared/files'
import { HTML_RENDER_DEFAULT_THEMES, type HtmlRenderAppearance, type HtmlRenderTheme } from '../../../shared/html-render/theme'
import { HTML_RENDER_COLUMN_WIDTH, clampHtmlRenderHeight, measuredHeight } from '../../../shared/html-render/reference'
import { formatHtmlRenderReceipt, type HtmlPreviewReport } from '../prompts/tools'
import type { FileService } from '../files/reader'
import type { HtmlRenderBridge } from './host-bridge'
import type { HtmlRenderLibraryCatalog } from './libraries'
import { decodeHtmlSourceFile, prepareHtmlPage, resolveLiteralPath, type PreparedHtmlPage } from './prepare'
import { transcriptSourceRoots } from '../../kernel/transcript-sources'
import { referencedRenderIds } from './retention'
import { HtmlRenderStorage, htmlRenderMetadataSchema, type HtmlRenderMetadata, type StoredHtmlRender } from './storage'

/** 一次调用的身份：文件授权按当轮来源，快照按根会话树与实际生产会话。 */
export interface HtmlRenderCaller {
  /** pi 会话 id：候选、最终确认与转录提交回调按它配对 */
  sessionId: string
  /** 根会话：存储树与预算的归属（子会话的页面归父会话的树） */
  rootSessionId: string
  /** 文件来源授权的 owner 与回合：主会话是自己加当轮，子会话是父会话加改动回合 */
  files: { sessionId: string; turnId: string }
  cwd: string
  /** 当前模型能否看图；不能看就不附截图 */
  seesImages: boolean
}

export interface HtmlPreviewInput { html?: string; path?: string; width?: number; appearance?: HtmlRenderAppearance; offsetY?: number }
export interface HtmlRenderInput { html?: string; path?: string; title: string; height?: number }
/** afterToolCall 里替换进工具结果的那一部分 */
export interface HtmlRenderSettlement { content: Array<{ type: 'text'; text: string }>; details?: { htmlRender: HtmlRenderReference }; isError?: boolean }

export interface HtmlRenderServicePorts {
  hostRoot: string
  files: Pick<FileService, 'registerSourcePath' | 'registerDependency' | 'readChunk' | 'release'>
  libraries: HtmlRenderLibraryCatalog
  bridge: HtmlRenderBridge
  /** 根会话仍存在才接受新工作与读取（删除后不可复活） */
  requireSession: (rootSessionId: string) => void
  /** 读取当前对话或子会话的持久结果，回退后按新转录重新核验。 */
  hasReference: (viewerSessionId: string, render: HtmlRenderMetadata) => boolean
  /** 没有回合在跑且不在退出中：只有这时才做回收 */
  idle: () => boolean
  /** 桌面查看器登记的主题；未登记时按 appearance 取应用缺省主题 */
  viewerTheme?: () => HtmlRenderTheme | undefined
}

interface Candidate { caller: HtmlRenderCaller; page: PreparedHtmlPage; title: string; hint: number | undefined; renderId: string }
interface Awaiting { reference: HtmlRenderReference; stored: StoredHtmlRender }
interface Lease { renderId: string; viewerSessionId: string; windowId: number; docGen: number }
type Source = { inline: string } | { path: string }

const key = (sessionId: string, callId: string): string => `${sessionId}/${callId}`
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const note = (text: string): void => { process.stderr.write(`[html-render] ${text}\n`) }
const never = (): AbortSignal => new AbortController().signal

export class HtmlRenderService {
  private readonly storage: HtmlRenderStorage
  readonly bridge: HtmlRenderBridge
  private readonly candidates = new Map<string, Candidate>()
  /** 已发布、还在等转录提交的引用 */
  private readonly awaiting = new Map<string, Awaiting>()
  private readonly leases = new Map<string, Lease>()
  private readonly deletedRoots = new Set<string>()
  private readonly index = new Map<string, StoredHtmlRender>()
  private readonly removing = new Set<Promise<void>>()
  private indexed?: Promise<void>
  private collecting?: Promise<number>
  private epoch = 0

  constructor(private readonly ports: HtmlRenderServicePorts) {
    this.bridge = ports.bridge
    this.storage = new HtmlRenderStorage(ports.hostRoot)
  }

  /** 桌面壳在位才声明这两个工具：无壳 Host 不让调用等待不存在的执行器。 */
  get available(): boolean { return this.bridge.available }

  /** 随包图表库：工具说明与页面准备共用同一份装载结果。 */
  get libraries(): HtmlRenderLibraryCatalog { return this.ports.libraries }

  // ———— 文件读取：逐个核来源 ————

  private register(caller: HtmlRenderCaller, path: string): Promise<FileDescriptor> {
    return this.ports.files.registerSourcePath(caller.files.sessionId, path, caller.files.turnId)
  }

  private unregister(owner: string, descriptor: FileDescriptor): void {
    this.ports.files.release({ sessionId: owner, fileId: descriptor.fileId })
  }

  /** 同一个登记句柄内限额读取：前后核长度。 */
  private async readBytes(owner: string, descriptor: FileDescriptor, limit: number): Promise<Buffer> {
    if (descriptor.kind === 'directory') throw new Error('目标是目录，不是文件')
    if (descriptor.size > limit) throw new Error(`文件超过 ${limit / 1024 / 1024} MiB 上限`)
    const chunk = await this.ports.files.readChunk({ sessionId: owner, fileId: descriptor.fileId, operationId: randomUUID(), version: descriptor.version, offset: 0, length: descriptor.size })
    const bytes = Buffer.from(chunk.base64, 'base64')
    if (bytes.byteLength !== descriptor.size) throw new Error('文件在读取期间发生变化，请重试')
    return bytes
  }

  /** 读完即释放登记。 */
  private async readHandle(owner: string, descriptor: FileDescriptor, limit: number): Promise<Buffer> {
    try { return await this.readBytes(owner, descriptor, limit) } finally { this.unregister(owner, descriptor) }
  }

  /** 本地图片先按自己的来源授权；文件模式下再按父文件依赖合同（同一目录内）读取，不放大到别处。 */
  private async readImage(caller: HtmlRenderCaller, path: string, parent: FileDescriptor | undefined): Promise<Uint8Array> {
    let descriptor: FileDescriptor
    try { descriptor = await this.register(caller, path) }
    catch (direct) {
      if (parent === undefined) throw direct
      descriptor = await this.ports.files.registerDependency(caller.files.sessionId, path, parent.fileId)
    }
    return this.readHandle(caller.files.sessionId, descriptor, HTML_RENDER_LIMITS.imageBytes)
  }

  /** 源页面 → 冻结的自包含字节：内联字符串直接用；文件先过来源授权、限额与文档开头检查，并登记为相对图片的父文件。 */
  private async freeze(caller: HtmlRenderCaller, input: Source, mode: 'preview' | 'render', signal: AbortSignal): Promise<PreparedHtmlPage> {
    if ('inline' in input) {
      return prepareHtmlPage({ source: input.inline, base: caller.cwd, libraries: this.ports.libraries, mode, readImage: (path) => this.readImage(caller, path, undefined), signal })
    }
    const owner = caller.files.sessionId
    let parent: FileDescriptor
    try { parent = await this.register(caller, input.path) }
    catch (error) { throw new Error(`HTML 文件 ${input.path}：${message(error)}`) }
    try {
      let source: string
      // 读取与开头的失败也带上文件名：模型据此知道该改哪个文件
      try { source = decodeHtmlSourceFile(await this.readBytes(owner, parent, HTML_RENDER_LIMITS.sourceBytes)) }
      catch (error) { throw new Error(`HTML 文件 ${input.path}：${message(error)}`) }
      // 父文件的登记要撑到页面准备结束：相对图片按它的依赖合同读取，最后在这里释放且只释放一次
      return await prepareHtmlPage({ source, base: dirname(input.path), libraries: this.ports.libraries, mode, readImage: (path) => this.readImage(caller, path, parent), signal })
    } finally { this.unregister(owner, parent) }
  }

  private readInput(input: { html?: string; path?: string }, cwd: string): Source {
    const { html, path } = input
    if (html !== undefined) {
      if (path !== undefined) throw new Error('html 与 path 只能提供其中一个')
      if (html.trim() === '') throw new Error('html 不能为空')
      if (html.length > HTML_RENDER_LIMITS.inlineUnits) throw new Error(`内联 HTML 超过 ${HTML_RENDER_LIMITS.inlineUnits} 个字符：请把页面写成工作区里的 HTML 文件，再用 path 传入`)
      return { inline: html }
    }
    if (path === undefined) throw new Error('请提供 html（内联页面）或 path（HTML 文件路径）')
    try { return { path: resolveLiteralPath(path, cwd) } }
    catch (error) { throw new Error(`HTML 路径 ${path}：${message(error)}`) }
  }

  private theme(appearance: HtmlRenderAppearance): HtmlRenderThemeWire {
    const viewer = this.ports.viewerTheme?.()
    return viewer !== undefined && viewer.appearance === appearance ? viewer : HTML_RENDER_DEFAULT_THEMES[appearance]
  }

  // ———— 工具入口 ————

  /** html_preview：截图只回给调用的模型，不进对话；资源问题列出而不中断。 */
  async preview(caller: HtmlRenderCaller, input: HtmlPreviewInput, signal?: AbortSignal): Promise<{ image?: { data: string; mimeType: 'image/png' }; report: HtmlPreviewReport }> {
    this.ports.requireSession(caller.rootSessionId)
    const page = await this.freeze(caller, this.readInput(input, caller.cwd), 'preview', signal ?? never())
    const appearance = input.appearance ?? this.ports.viewerTheme?.()?.appearance ?? 'light'
    const width = input.width ?? HTML_RENDER_LIMITS.defaultWidth
    const result = await this.bridge.preview({ html: page.html, theme: this.theme(appearance), width, offsetY: input.offsetY ?? 0 }, signal)
    const contentHeight = result.contentHeight ?? 0, capturedTop = result.capturedTop ?? 0, capturedHeight = result.capturedHeight ?? 0
    const png = result.pngBase64
    const imageAttached = png !== undefined && caller.seesImages
    return {
      ...(png !== undefined && imageAttached ? { image: { data: png, mimeType: 'image/png' as const } } : {}),
      report: {
        width: result.width ?? width,
        contentHeight,
        capturedTop,
        capturedHeight,
        truncated: contentHeight > capturedTop + capturedHeight,
        issues: page.issues,
        console: result.console ?? [],
        consoleDropped: result.consoleDropped ?? 0,
        imageAttached,
        ...(png === undefined ? { imageNote: '执行器没有返回截图' } : {})
      }
    }
  }

  /** html_render 的 execute：只暂存候选，不发布。最终确认在 settle，转录提交在 committed。 */
  async stage(caller: HtmlRenderCaller, callId: string, input: HtmlRenderInput, signal?: AbortSignal): Promise<void> {
    this.ports.requireSession(caller.rootSessionId)
    const title = input.title.trim()
    if (title === '' || title.length > HTML_RENDER_LIMITS.titleUnits) throw new Error(`title 不能为空，且不超过 ${HTML_RENDER_LIMITS.titleUnits} 个字符`)
    const bound = key(caller.sessionId, callId)
    if (this.candidates.has(bound)) throw new Error('同一次调用只能提交一个可视化')
    const page = await this.freeze(caller, this.readInput(input, caller.cwd), 'render', signal ?? never())
    await this.assertBudget(caller.rootSessionId, page.bytes)
    this.candidates.set(bound, { caller, page, title, hint: input.height === undefined ? undefined : clampHtmlRenderHeight(input.height), renderId: randomUUID() })
  }

  /**
   * 公开 afterToolCall 的原扩展链已给出最终 verdict，这里才发布：调用内多宽测量 → 带着测量结果原子落快照 → 回引用。
   * 测量先于落盘，结果写进不可变元数据，因此没有晚于引用的测量；测量失败只丢 heights。
   * 返回值替换工具结果，引用随它进入转录；落盘后调用被取消则回收字节。
   */
  async settle(sessionId: string, callId: string, successful: boolean, signal?: AbortSignal): Promise<HtmlRenderSettlement | undefined> {
    const bound = key(sessionId, callId)
    const candidate = this.candidates.get(bound)
    if (candidate === undefined) {
      if (successful) throw new Error('可视化候选不存在或已取消，未发布')
      return undefined
    }
    this.candidates.delete(bound)
    const refused = (reason: string): HtmlRenderSettlement => ({ content: [{ type: 'text', text: `可视化未发布：${reason}` }], isError: true })
    if (!successful || signal?.aborted === true) return refused('本次调用在最终确认前被取消或拦截。')
    const { caller, page, title, renderId } = candidate
    if (this.deletedRoots.has(caller.rootSessionId)) return refused('会话已删除。')
    const lifetime = signal ?? never()
    let published: StoredHtmlRender | undefined
    let reference: HtmlRenderReference
    try {
      await this.assertBudget(caller.rootSessionId, page.bytes)
      const measured = await this.measure(page, signal)
      const heights = measured !== undefined && measured.length > 0 ? measured : undefined
      const built = readHtmlRenderReference({
        version: 1,
        renderId,
        title,
        sha256: page.sha256,
        height: candidate.hint ?? (heights !== undefined ? clampHtmlRenderHeight(measuredHeight(heights, HTML_RENDER_COLUMN_WIDTH)) : HTML_RENDER_LIMITS.defaultHint),
        ...(heights !== undefined && { heights })
      })
      // 输入都由上面逐项夹过；构造不出引用只可能是合同自身不一致，按发布失败处理
      if (built === undefined) throw new Error('引用构造失败')
      reference = built
      const meta = htmlRenderMetadataSchema.parse({
        version: 1,
        renderId,
        rootSessionId: caller.rootSessionId,
        producerSessionId: caller.sessionId,
        turnId: caller.files.turnId,
        callId,
        createdAt: Date.now(),
        bytes: page.bytes,
        sha256: page.sha256,
        bootstrap: 1,
        title,
        height: reference.height,
        ...(reference.heights !== undefined && { heights: reference.heights }),
        images: page.images.map((image) => ({ mime: image.mime, bytes: image.bytes }))
      })
      await this.storage.publish(meta, page.html, lifetime)
      published = { meta, dir: this.storage.dir(meta) }
      lifetime.throwIfAborted()
    } catch (error) {
      if (published !== undefined) await this.forget(published)
      this.epoch++
      throw new Error(`可视化未发布：${message(error)}`)
    }
    this.remember(published)
    this.awaiting.set(bound, { reference, stored: published })
    return { content: [{ type: 'text', text: formatHtmlRenderReceipt(title, published.meta.heights !== undefined) }], details: { htmlRender: reference } }
  }

  /** 多宽测量与 T3 同在调用内完成：结果随引用一次提交，没有晚于引用的测量；失败只丢 heights，调用方取消才抛。 */
  private measure(page: PreparedHtmlPage, signal?: AbortSignal): Promise<Array<[number, number]> | undefined> {
    return this.bridge.measure({ html: page.html, theme: this.theme(this.ports.viewerTheme?.()?.appearance ?? 'light'), widths: [...HTML_RENDER_LIMITS.measureWidths] }, signal)
  }

  /** 工具结果写入转录（appendMessage 返回真实条目 id）且条目里的引用与发布的一致：自此才是持久发布。 */
  committed(sessionId: string, callId: string, reference: HtmlRenderReference | undefined): boolean {
    const bound = key(sessionId, callId)
    const entry = this.awaiting.get(bound)
    if (entry === undefined || reference === undefined || reference.renderId !== entry.reference.renderId || reference.sha256 !== entry.reference.sha256) return false
    this.awaiting.delete(bound)
    return true
  }

  /**
   * 生产会话的一轮结束：仍在等提交的引用没有被持久化，快照随之回收；停在暂存的候选一并撤销。
   * 同步收口登记（调用方紧接着封存这一轮的投影），字节在后台删除；返回需要按失败收口投影的 callId。
   */
  finishRun(producerSessionId: string): string[] {
    const prefix = producerSessionId + '/'
    const failed: string[] = []
    for (const id of this.candidates.keys()) if (id.startsWith(prefix)) this.candidates.delete(id)
    for (const [id, entry] of this.awaiting) {
      if (!id.startsWith(prefix)) continue
      this.awaiting.delete(id)
      this.index.delete(entry.reference.renderId)
      failed.push(id.slice(prefix.length))
      this.removeLater(entry.stored.dir, '回收未提交的可视化')
    }
    return failed
  }

  /** 字节在后台删除：登记同步收口，drain 等它删完，退出不会删到一半。 */
  private removeLater(dir: string, what: string): void {
    const task = this.storage.remove(dir).catch((error: unknown) => note(`${what}失败，稍后按引用重试：${message(error)}`))
    this.removing.add(task)
    void task.then(() => this.removing.delete(task))
  }

  // ———— 查看租约 ————

  /** 当前对话或所属子会话的成功结果提供引用，另核对快照身份与摘要。 */
  async acquire(params: HtmlRenderAcquireParams): Promise<HtmlRenderLease> {
    this.ports.requireSession(params.sessionId)
    const stored = await this.locate(params.renderId, params.sessionId)
    const meta = stored.meta
    this.requireReference(params.sessionId, meta)
    const html = await this.storage.read(meta)
    // 读盘期间可能发生回退、删除或快照回收。仍有效时才能发出租约。
    if (this.index.get(meta.renderId) !== stored) throw new Error('可视化不存在或已被回收')
    this.requireReference(params.sessionId, meta)
    const leaseId = randomUUID()
    this.leases.set(leaseId, { renderId: meta.renderId, viewerSessionId: params.sessionId, windowId: params.windowId, docGen: params.docGen })
    this.epoch++
    return {
      leaseId,
      renderId: meta.renderId,
      title: meta.title,
      sha256: meta.sha256,
      height: meta.height,
      ...(meta.heights !== undefined && { heights: meta.heights.map(([width, height]) => [width, height] as [number, number]) }),
      html,
      images: meta.images.map((image) => ({ mime: image.mime }))
    }
  }

  private requireReference(viewerSessionId: string, render: HtmlRenderMetadata): void {
    this.ports.requireSession(viewerSessionId)
    if (this.deletedRoots.has(viewerSessionId) || !this.ports.hasReference(viewerSessionId, render)) throw new Error('该可视化不属于此会话')
  }

  release(leaseId: string): void { this.leases.delete(leaseId) }

  /** 文档代次结束：撤销该窗口该文档的全部租约。迟到的释放只按 leaseId 认，不认领新一代。 */
  releaseDocument(windowId: number, docGen: number): number {
    let released = 0
    for (const [leaseId, lease] of this.leases) if (lease.windowId === windowId && lease.docGen === docGen) { this.leases.delete(leaseId); released++ }
    return released
  }

  /** 仍在途的持有：等提交，或被查看租约占着。回收不得删除这些字节。 */
  private held(renderId: string): boolean {
    if (this.awaitingCommit(renderId)) return true
    for (const lease of this.leases.values()) if (lease.renderId === renderId) return true
    return false
  }

  /** 已发布、还没等到转录提交的引用：不对外可见，也不可回收。 */
  private awaitingCommit(renderId: string): boolean {
    return [...this.awaiting.values()].some((entry) => entry.reference.renderId === renderId)
  }

  // ———— 登记与保留 ————

  /** 已发布且未被回收的快照；还在等转录提交的不对外可见。查看租约可以并存——租约只影响回收，不限制查看。 */
  private async locate(renderId: string, viewer: string): Promise<StoredHtmlRender> {
    await this.ready()
    const stored = this.index.get(renderId)
    if (stored === undefined || this.awaitingCommit(renderId)) throw new Error('可视化不存在或已被回收')
    // 来源会话（根）已删除：它自己的查看随之作废。页面若因仍被别的会话的转录引用而保留，那些会话照常可看，
    // 归属在 acquire 里按查看会话自己的转录核对
    if (viewer === stored.meta.rootSessionId && this.deletedRoots.has(stored.meta.rootSessionId)) throw new Error('可视化不存在或已被回收')
    return stored
  }

  private ready(): Promise<void> {
    if (this.indexed === undefined) {
      const task = this.storage.list().then((listing) => {
        for (const entry of listing.entries) this.index.set(entry.meta.renderId, entry)
        if (listing.problems.length > 0) note(`快照登记异常，相关目录保留现场：\n${listing.problems.join('\n')}`)
      }).catch((error: unknown) => {
        // 瞬态文件系统错误不能永久毒化索引 Promise，清除后允许后续请求重试
        if (this.indexed === task) this.indexed = undefined
        throw error
      })
      this.indexed = task
    }
    return this.indexed
  }

  private remember(stored: StoredHtmlRender): void { this.index.set(stored.meta.renderId, stored) }

  private async forget(stored: StoredHtmlRender): Promise<void> {
    this.index.delete(stored.meta.renderId)
    try { await this.storage.remove(stored.dir) }
    catch (error) { note(`回收未提交的可视化失败，稍后按引用重试：${message(error)}`) }
  }

  private async usage(rootSessionId: string): Promise<number> {
    await this.ready()
    let total = 0
    for (const { meta } of this.index.values()) if (meta.rootSessionId === rootSessionId) total += meta.bytes
    return total
  }

  private async assertBudget(rootSessionId: string, bytes: number): Promise<void> {
    if (this.deletedRoots.has(rootSessionId)) throw new Error('会话已删除')
    if (await this.usage(rootSessionId) + bytes > HTML_RENDER_LIMITS.sessionBytes) {
      throw new Error(`本会话的可视化存储已达到 ${HTML_RENDER_LIMITS.sessionBytes / 1024 ** 3} GiB 上限，未发布：已发布的页面不会被自动删除，请让用户清理不再需要的会话`)
    }
  }

  /**
   * 删会话：先封闭这棵树的新工作，撤销候选、待提交与租约，再清理受管字节。
   * 仍被其他存活会话（分叉继承）的转录引用的页面保留；本方法在源转录移除之后调用，引用集合才是准确的。
   */
  async releaseSession(rootSessionId: string): Promise<void> {
    this.deletedRoots.add(rootSessionId)
    this.epoch++
    for (const [id, candidate] of this.candidates) if (candidate.caller.rootSessionId === rootSessionId) this.candidates.delete(id)
    for (const [id, entry] of this.awaiting) {
      if (entry.stored.meta.rootSessionId !== rootSessionId) continue
      this.awaiting.delete(id)
      await this.forget(entry.stored)
    }
    for (const [leaseId, lease] of this.leases) if (lease.viewerSessionId === rootSessionId) this.leases.delete(leaseId)
    await this.ready()
    const listing = await this.storage.list()
    const own = listing.entries.filter((stored) => stored.meta.rootSessionId === rootSessionId)
    // 元数据缺失的目录从来没有发出过引用，可以直接回收
    for (const orphan of listing.orphans) if (this.storage.rootOf(orphan) === rootSessionId) await this.storage.remove(orphan).catch((error: unknown) => note(`删除会话的孤儿目录清理失败：${message(error)}`))
    if (own.length === 0) return
    const referenced = await referencedRenderIds(transcriptSourceRoots(this.ports.hostRoot), own.map((stored) => stored.meta.renderId))
    if (!referenced.complete) {
      note(`删除会话 ${rootSessionId} 时引用源不可完整读取，保留它的可视化快照：\n${referenced.problems.join('\n')}`)
      return
    }
    for (const stored of own) {
      if (referenced.ids.has(stored.meta.renderId) || this.held(stored.meta.renderId)) continue
      this.index.delete(stored.meta.renderId)
      await this.storage.remove(stored.dir).catch((error: unknown) => note(`删除会话的可视化清理失败：${message(error)}`))
    }
  }

  /**
   * 空闲回收：没有持久转录引用、也没有在途持有的快照，以及发布中途崩溃留下的孤儿目录。
   * 引用源读不完整时保留全部快照（不能把未知引用集合当空集），只清孤儿。
   */
  collect(): Promise<number> {
    if (this.collecting !== undefined) return this.collecting
    const task = this.sweep().catch((error: unknown) => { note(`引用回收已保留现场：${message(error)}`); return 0 })
    this.collecting = task
    void task.finally(() => { if (this.collecting === task) this.collecting = undefined })
    return task
  }

  private async sweep(): Promise<number> {
    if (!this.ports.idle()) return 0
    // 新发布、新租约或删除使进行中的扫描过期：扫描之后新增的字节不进入本次集合
    const epoch = this.epoch
    const current = (): boolean => this.ports.idle() && epoch === this.epoch
    await this.ready()
    const listing = await this.storage.list()
    let removed = 0
    for (const orphan of listing.orphans) {
      if (!current()) return removed
      try { await this.storage.remove(orphan); removed++ } catch (error) { note(`孤儿目录清理失败：${message(error)}`) }
    }
    const stale = listing.entries.filter((stored) => !this.held(stored.meta.renderId))
    if (stale.length === 0 || !current()) return removed
    const referenced = await referencedRenderIds(transcriptSourceRoots(this.ports.hostRoot), stale.map((stored) => stored.meta.renderId), () => !current())
    if (!referenced.complete) {
      note(`引用源不可完整读取，保留全部可视化快照：\n${referenced.problems.join('\n')}`)
      return removed
    }
    for (const stored of stale) {
      if (!current()) return removed
      if (referenced.ids.has(stored.meta.renderId) || this.held(stored.meta.renderId)) continue
      this.index.delete(stored.meta.renderId)
      try { await this.storage.remove(stored.dir); removed++ } catch (error) { note(`无引用快照清理失败：${message(error)}`) }
    }
    return removed
  }

  async drain(): Promise<void> { await Promise.all([this.collecting, ...this.removing]) }

  dispose(): void {
    this.candidates.clear()
    this.awaiting.clear()
    this.leases.clear()
  }
}
