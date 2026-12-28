/**
 * 隐藏预览执行器（对话内 HTML 可视化，docs/计划/对话内HTML可视化实现.md §7.3）：Main 用隐藏窗口执行
 * Host 冻结的页面，回截图（html_preview）或各宽度的内容高度（html_render 的调用内测量）。
 *
 * 页面沿展示同一条路执行：同一个 `cogent-html:` 协议源与响应头 CSP、同一份 bootstrap 与受控字体，装在执行器
 * 自己的非持久 Session 上（不与主窗、MCP 面板共享 Profile 或登录态），预览与显示不分叉。该 Session 另有壳边界：
 * 网络层只放行本执行器仍然有效的 grant 页面、登记图片与清单字体，其余一律取消（executor-policy.ts）；
 * 权限、下载、弹窗与页面自己发起的导航全拒；ICE 套接字不经网络层，另设 WebRTC 策略并在新文档前删掉构造器——
 * 首发不据此声称零出网。
 *
 * 窗口用离屏渲染。以下为 Electron 40.9.3 / Windows 的实测结论（scripts/probes/electron/check-html-render-electron.mjs 复核）：
 * - 普通 show:false 的窗口约每秒才出一次帧，rAF 成串迟到，CDP 的 Page.captureScreenshot 不返回；
 * - 离屏窗口按 60fps 出帧，字体与两帧约 30ms 走完；
 * - 离屏下 CDP 截图会丢掉全部加速画布（2D canvas 与 WebGL，正是图表库落笔的地方），所以用
 *   webContents.capturePage()：canvas、WebGL、SVG 都在，但按显示器缩放出图，要缩回 CSS px；
 * - 渲染过内容的窗口一改尺寸就截不到 canvas，重载也不行：要换视口高度就换新窗口，在首次装载前把尺寸定好。
 *
 * 生命周期：任务用自己的隐藏窗口，结束、取消、超时与 Host 断开都先销毁窗口、释放授权、清 Session 数据，
 * 之后才归还并发名额。期限从收到请求起算，覆盖排队、装载、等待与截图；回执绑定请求发起时的 Host 代次，
 * 执行期间 Host 换代就不送达。纯规则在 executor-policy.ts，这里只有窗口、Session 与 CDP。
 */
import { BrowserWindow, screen, session } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import {
  HTML_RENDER_LIMITS,
  type HtmlMeasureResult,
  type HtmlPreviewResult,
  type HtmlRenderControlEvent
} from '../../../protocol'
import { HTML_RENDER_DEFAULT_THEMES, htmlRenderThemeFragment, readHtmlRenderTheme } from '../../../shared/html-render/theme'
import { HtmlRenderDisplay } from './display-protocol'
import type { HtmlRenderScheme } from './grants'
import {
  HTML_RENDER_CONTENT_HEIGHT_EXPRESSION,
  HTML_RENDER_MAX_CAPTURE_PIXELS,
  HTML_RENDER_PRE_DOCUMENT_SCRIPT,
  HTML_RENDER_REPLY_MARGIN_MS,
  HTML_RENDER_SETTLE_EXPRESSION,
  HTML_RENDER_SETTLE_MS,
  HTML_RENDER_STABILITY_INTERVAL_MS,
  HTML_RENDER_STABILITY_ROUNDS,
  HTML_RENDER_STABILITY_SAMPLE_WIDTH,
  HTML_RENDER_STABILITY_TOLERANCE,
  HTML_RENDER_VIEWPORT_HEIGHT,
  HtmlRenderConsole,
  htmlRenderErrorText,
  htmlRenderRequestAllowed,
  stripHtmlRenderPageAddress,
  readHtmlMeasureJob,
  readHtmlPreviewJob,
  type HtmlMeasureJob,
  type HtmlPreviewJob
} from './executor-policy'
import type { HtmlRenderFonts } from './fonts'

/** 回执出口：绑定请求发起时的 Host 代次，换代或关闭即拒绝（HostManager 满足这个形状）。 */
export interface HtmlRenderExecutorHost {
  confirmHtmlPreview: (params: HtmlPreviewResult, generation: number) => Promise<void>
  confirmHtmlMeasure: (params: HtmlMeasureResult, generation: number) => Promise<void>
}

export interface HtmlRenderExecutorLimits {
  /** 同时执行的任务数；多宽测量整体占其中一个名额 */
  previews: number
  previewTimeoutMs: number
  measureTimeoutMs: number
  /** 多宽测量内部的并发装载数 */
  measureConcurrency: number
}

const DEFAULT_LIMITS: HtmlRenderExecutorLimits = {
  previews: HTML_RENDER_LIMITS.previews,
  previewTimeoutMs: HTML_RENDER_LIMITS.previewTimeoutMs,
  measureTimeoutMs: HTML_RENDER_LIMITS.measureTimeoutMs,
  measureConcurrency: HTML_RENDER_LIMITS.measureConcurrency
}
/** 清 Session 数据的等待上限：它卡住也不能把并发名额永久占住。 */
const CLEAR_TIMEOUT_MS = 5_000
/** 执行器授权的绑定值：不挂窗口、文档与 Host 代次（存活由任务自己收口），只与协议源端口的常量保持一致。 */
const BINDING = { sessionId: '', windowId: 0, docGen: 0, hostGeneration: 0 }
/** 物理像素上限之下至少给这么高的视口，再窄的显示器缩放也能出图。 */
const MIN_CAPTURE_VIEWPORT = 240

type Outcome =
  | { kind: 'preview'; result: HtmlPreviewResult }
  | { kind: 'measure'; result: HtmlMeasureResult }

/** 只有原因的回执：两种合同都是「失败只带 error」（测量的 heights 是必填，给空表）。 */
function failed(kind: Job['kind'], requestId: string, error: string): Outcome {
  return kind === 'preview' ? { kind, result: { requestId, error } } : { kind, result: { requestId, heights: [], error } }
}

interface JobState {
  readonly console: HtmlRenderConsole
  readonly pages: Set<ExecutorPage>
  readonly heights: Array<[number, number]>
  /** 执行器自己的登记表里的授权（与主窗的展示授权不相通） */
  leaseId: string
  /** grant 的来源前缀：日志与错误里的页面地址去掉它，临时能力不回给模型 */
  origin: string
  /** 页面地址（不含主题片段） */
  url: string
  /** 并发名额；还在排队时为 -1 */
  slot: number
  cancelled: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  /** 是否已被叫停（超时、撤销、退出）。写成方法：取值器会被对象展开压成常量，也会被控制流收窄当成不变。 */
  isStopped: () => boolean
  stop: (error: Error) => void
  /** 等一个在途步骤；任务停止时它立刻以停止原因失败，此后调用也立刻失败，不再开始任何步骤。 */
  wait: <T>(promise: Promise<T>) => Promise<T>
}

/** 一次在途任务。kind 把请求类型分开：预览带宽度与起点，测量带宽度表。 */
type Job = JobState & (
  | { kind: 'preview'; requestId: string; generation: number; request: HtmlPreviewJob }
  | { kind: 'measure'; requestId: string; generation: number; request: HtmlMeasureJob }
)

function createJob(request: HtmlPreviewJob | HtmlMeasureJob, generation: number): Job {
  let failure: Error | undefined
  /** 在途等待的打断：每个等待登记一个，了结即摘除，叫停时逐个拒绝（不挂在一条永不了结的信号上攒回调）。 */
  const waiting = new Set<(reason: Error) => void>()
  const state: JobState = {
    console: new HtmlRenderConsole(), pages: new Set(), heights: [], leaseId: '', origin: '', url: '', slot: -1, cancelled: false, timer: undefined,
    isStopped: (): boolean => failure !== undefined,
    stop: (error) => {
      if (failure !== undefined) return
      failure = error
      for (const abort of [...waiting]) abort(error)
      waiting.clear()
    },
    wait: <T>(promise: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      const abort = (reason: Error): void => reject(reason)
      if (failure !== undefined) { abort(failure); return }
      waiting.add(abort)
      promise.then(
        (value) => { waiting.delete(abort); resolve(value) },
        (reason: unknown) => { waiting.delete(abort); reject(reason instanceof Error ? reason : new Error(String(reason))) }
      )
    })
  }
  return 'widths' in request
    ? { ...state, kind: 'measure', requestId: request.requestId, generation, request }
    : { ...state, kind: 'preview', requestId: request.requestId, generation, request }
}

/** 一个离屏窗口及其 CDP 会话。只经 HtmlRenderExecutor 的 createPage 建出来（导航守卫在那里挂）。 */
class ExecutorPage {
  /** 正在装载任务自己的页面：只有这期间主文档请求与导航才可能被放行 */
  loading = false
  width: number
  height: number
  private readonly ready: Promise<void>

  constructor(readonly window: BrowserWindow, private readonly cdp: Electron.Debugger, width: number, height: number) {
    this.width = width
    this.height = height
    // 渲染进程还没起来时发 CDP 命令不会返回：先装载 about:blank 把它唤起来，之后的命令立即有应答
    this.ready = window.webContents.loadURL('about:blank').then(async () => {
      cdp.attach('1.3')
      await cdp.sendCommand('Page.enable')
      await cdp.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: HTML_RENDER_PRE_DOCUMENT_SCRIPT })
    })
    // 没人等到它（任务在装载前就被取消）时也是已处理的拒绝
    this.ready.catch(() => {})
  }

  /** 视口：窗口内容尺寸与设备度量模拟保持一致（离屏位图跟着窗口走），DPR 固定 1，页面按 CSS px 布局。 */
  private async viewport(width: number, height: number): Promise<void> {
    // 隐藏窗口建出来时被夹到工作区大小：放开上限才能比屏幕高（长页截图要整页一张图）
    this.window.setMaximumSize(width, height)
    this.window.setContentSize(width, height)
    await this.cdp.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  }

  /**
   * 重新装载一次：先定视口再装载，布局按新尺寸走（测量对每个宽度各装载一次，与 T3 同款）。
   * 页面自己发起的导航被守卫拦下时，这次装载会以 ERR_ABORTED 收场而文档还在原页面上：不算失败，
   * 等它把剩下的装载走完再继续。
   */
  async load(url: string, width: number, height: number): Promise<void> {
    await this.ready
    this.width = width
    this.height = height
    await this.viewport(width, height)
    const contents = this.window.webContents
    this.loading = true
    try {
      await contents.loadURL(url)
    } catch (error) {
      if (!this.staysOnPage(error, url)) throw error
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); contents.removeListener('did-finish-load', done); resolve() }
        const timer = setTimeout(done, HTML_RENDER_SETTLE_MS)
        contents.once('did-finish-load', done)
      })
    } finally { this.loading = false }
  }

  /** ERR_ABORTED 且当前文档仍是任务自己的页面。 */
  private staysOnPage(error: unknown, url: string): boolean {
    const failure = error as { errno?: unknown; code?: unknown }
    const aborted = failure.errno === -3 || failure.code === 'ERR_ABORTED'
    return aborted && this.window.webContents.getURL().split('#')[0] === url.split('#')[0]
  }

  /** 等字体就绪与两帧绘制：上限内走到回 true，帧没来回 false（见 HTML_RENDER_SETTLE_EXPRESSION）。 */
  settle(): Promise<boolean> {
    return this.window.webContents.executeJavaScript(HTML_RENDER_SETTLE_EXPRESSION) as Promise<boolean>
  }

  /** 滚到文档坐标 top，返回实际滚动位置（滚不到时被夹到页面末尾，由调用方按差值裁切）。 */
  async scrollTo(top: number): Promise<number> {
    const position = await this.window.webContents.executeJavaScript(`window.scrollTo({ top: ${top}, left: 0, behavior: 'instant' }); window.scrollY`) as unknown
    return typeof position === 'number' && Number.isFinite(position) ? Math.round(position) : 0
  }

  contentHeight(): Promise<unknown> {
    return this.window.webContents.executeJavaScript(HTML_RENDER_CONTENT_HEIGHT_EXPRESSION)
  }

  /** 显示器缩放：capturePage 按它出图。 */
  scale(): number { return screen.getDisplayMatching(this.window.getBounds()).scaleFactor }

  /** 视口内的矩形（CSS px），按文档坐标裁出起点之后；空图说明这一帧还没画出来。 */
  async snap(rect: Electron.Rectangle): Promise<Electron.NativeImage> {
    const image = await this.window.webContents.capturePage(rect)
    if (image.isEmpty()) throw new Error('执行器没有截到画面')
    return image
  }

  destroy(): void {
    if (!this.window.isDestroyed()) this.window.destroy()
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 两张缩略图是否一致（容许抗锯齿抖动）：用来判断页面已经不再变化。 */
function alike(left: Electron.NativeImage, right: Electron.NativeImage): boolean {
  const a = left.resize({ width: HTML_RENDER_STABILITY_SAMPLE_WIDTH }).toBitmap()
  const b = right.resize({ width: HTML_RENDER_STABILITY_SAMPLE_WIDTH }).toBitmap()
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > HTML_RENDER_STABILITY_TOLERANCE) return false
  }
  return true
}

/** 等一个可能卡住的收尾步骤；到上限按没完成处理，调用方照常往下走。 */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    void promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      () => { clearTimeout(timer); resolve(undefined) }
    )
  })
}

export class HtmlRenderExecutor {
  private readonly limits: HtmlRenderExecutorLimits
  /** 执行器自己的协议源：预览签发的 grant 只在本执行器的 Session 里有效 */
  private readonly display: HtmlRenderDisplay
  private readonly partition = randomUUID()
  /** 每个并发名额是否被占用；名额对应一个非持久 Session（首次用到时才建） */
  private readonly busy: boolean[] = []
  private readonly profiles = new Map<number, Electron.Session>()
  private readonly jobs = new Map<string, Job>()
  private readonly active = new Set<Job>()
  private readonly running = new Set<Promise<void>>()
  private readonly queue: Job[] = []
  private disposed = false

  constructor(private readonly host: HtmlRenderExecutorHost, fonts: HtmlRenderFonts, limits: Partial<HtmlRenderExecutorLimits> = {}, scheme?: HtmlRenderScheme) {
    this.limits = { ...DEFAULT_LIMITS, ...limits }
    // 授权的存活由执行器自己管：任务结束、取消、超时与 dispose 都释放，协议源端口对 BINDING 恒为有效
    this.display = new HtmlRenderDisplay({ hostGeneration: () => BINDING.hostGeneration, documentAlive: () => true, fonts: (id) => fonts.get(id) }, scheme)
  }

  /** 在途与排队的任务数（诊断与探针用）。 */
  get pending(): number { return this.jobs.size }
  /** 仍然有效的预览授权数：任务收尾后应为 0。 */
  get grants(): number { return this.display.grants.size }

  /** Host 事件出口（HostManager.setHtmlRenderSink）：请求入队，撤销即时生效。 */
  handle(event: HtmlRenderControlEvent, generation: number): void {
    const requestId = event.params.requestId
    if (event.method === 'html.preview.cancel' || event.method === 'html.measure.cancel') {
      const job = this.jobs.get(requestId)
      if (job !== undefined) this.cancel(job)
      return
    }
    // Host 已在收尾，或同一请求重复到达：不开窗口
    if (this.disposed || this.jobs.has(requestId)) return
    const job = this.admit(event, generation)
    if (job === undefined) return
    this.jobs.set(requestId, job)
    // 期限从收到请求起算，覆盖排队与执行；留出回执余量，先于 Host 到期
    const budget = this.budget(job)
    job.timer = setTimeout(() => this.halt(job, new Error(`${job.kind === 'preview' ? '预览执行' : '多宽测量'}超过 ${budget / 1000} 秒未完成`)), Math.max(0, budget - HTML_RENDER_REPLY_MARGIN_MS))
    if (this.active.size < this.limits.previews) this.start(job)
    else this.queue.push(job)
  }

  /** 退出：在途与排队的任务全部撤销，等待收尾完成后再收回协议源与 Session 数据。 */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const job of [...this.jobs.values()]) this.cancel(job)
    await Promise.allSettled([...this.running])
    this.display.dispose()
    const profiles = [...this.profiles.values()]
    this.profiles.clear()
    await Promise.all(profiles.map(profile => {
      profile.protocol.unhandle(this.display.scheme)
      profile.webRequest.onBeforeRequest(null)
      return within(profile.clearStorageData(), CLEAR_TIMEOUT_MS)
    }))
  }

  /** 签发授权；签不出来（页面字节超预算）直接回执失败，不开窗口。 */
  private admit(event: HtmlRenderControlEvent, generation: number): Job | undefined {
    if (event.method !== 'html.preview.request' && event.method !== 'html.measure.request') return undefined
    const params = event.params
    const job = 'widths' in params ? createJob(readHtmlMeasureJob(params), generation) : createJob(readHtmlPreviewJob(params), generation)
    try {
      const grant = this.display.issue(
        { leaseId: `${job.kind}-${job.requestId}`, renderId: job.requestId, title: '', sha256: createHash('sha256').update(params.html, 'utf8').digest('hex'), height: 0, html: params.html, images: [] },
        BINDING
      )
      job.leaseId = grant.leaseId
      job.origin = grant.origin
      job.console.origin = job.origin
      job.url = this.display.pageUrl(grant)
    } catch (error) {
      void this.deliver(failed(job.kind, job.requestId, htmlRenderErrorText(error)), generation)
      return undefined
    }
    return job
  }

  private budget(job: Job): number {
    return job.kind === 'preview' ? this.limits.previewTimeoutMs : this.limits.measureTimeoutMs
  }

  private start(job: Job): void {
    job.slot = this.busy.indexOf(false)
    if (job.slot === -1) { job.slot = this.busy.length; this.busy.push(true) } else this.busy[job.slot] = true
    this.active.add(job)
    const task: Promise<void> = this.run(job)
      .catch(() => {})
      .finally(() => {
        // 窗口、授权与 Session 数据都收回之后名额才空出来
        this.running.delete(task)
        this.active.delete(job)
        this.jobs.delete(job.requestId)
        this.busy[job.slot] = false
        const next = this.queue.shift()
        if (next !== undefined) this.start(next)
      })
    this.running.add(task)
  }

  private async run(job: Job): Promise<void> {
    try {
      let outcome: Outcome
      try {
        outcome = job.kind === 'preview' ? await this.preview(job, job.request) : await this.measure(job, job.request)
      } catch (error) {
        // 取消：Host 已经不要这份结果，不回执
        if (job.cancelled) return
        outcome = this.failure(job, error)
      }
      clearTimeout(job.timer)
      if (job.cancelled) return
      // 结果先送达，再慢慢收尾：清理不占模型等待的时间
      await this.deliver(outcome, job.generation)
    } finally {
      clearTimeout(job.timer)
      await this.release(job)
    }
  }

  /**
   * 截图分两种情况：内容不超过一屏，量完直接截；更高就把视口拉到截取高度重新装载一次——
   * 视口等于内容高，和展示时贴合内容的 iframe 是同一种版面。
   */
  private async preview(job: Job, request: HtmlPreviewJob): Promise<Outcome> {
    const url = this.pageUrl(job)
    let page = this.createPage(job, request.width)
    let contentHeight: number
    try {
      contentHeight = await this.renderHeight(page, job, url, request.width, HTML_RENDER_VIEWPORT_HEIGHT)
      if (contentHeight > HTML_RENDER_VIEWPORT_HEIGHT) {
        // 已经出过图的窗口改尺寸后截不到 canvas：换一个新窗口，在首次装载前把尺寸定好
        page.destroy()
        page = this.createPage(job, request.width)
        contentHeight = await this.renderHeight(page, job, url, request.width, this.captureViewport(page, request.width, contentHeight))
      }
      // 起点落在内容之外就没有可截的矩形：只回几何，模型据此知道 offsetY 超过了页面末尾
      const capturedTop = Math.min(request.offsetY, contentHeight)
      const cropTop = capturedTop > 0 ? capturedTop - await job.wait(page.scrollTo(capturedTop)) : 0
      const capturedHeight = Math.max(0, Math.min(HTML_RENDER_LIMITS.captureHeight, contentHeight - capturedTop, page.height - cropTop))
      const pngBase64 = capturedHeight > 0 ? await this.capture(page, job, { x: 0, y: cropTop, width: request.width, height: capturedHeight }) : undefined
      return {
        kind: 'preview',
        result: {
          requestId: job.requestId, ...(pngBase64 === undefined ? {} : { pngBase64 }), width: request.width, contentHeight, capturedTop, capturedHeight, ...job.console.report()
        }
      }
    } finally { page.destroy() }
  }

  /** 各宽度并发装载（每个宽度重新装载一次）；没量到的宽度不出现在结果里。 */
  private async measure(job: Job, request: HtmlMeasureJob): Promise<Outcome> {
    if (request.widths.length === 0) throw new Error('没有可测量的宽度')
    const url = this.pageUrl(job)
    const pending = [...request.widths]
    const lanes = Math.min(this.limits.measureConcurrency, pending.length)
    await Promise.all(Array.from({ length: lanes }, async () => {
      let page: ExecutorPage | undefined
      try {
        while (pending.length > 0 && !job.isStopped()) {
          const width = pending.shift()
          if (width === undefined) break
          try {
            page ??= this.createPage(job, width)
            job.heights.push([width, await this.renderHeight(page, job, url, width, HTML_RENDER_VIEWPORT_HEIGHT)])
          } catch (error) {
            // 这个宽度没量到；窗口不再可信，换一个继续
            page?.destroy()
            page = undefined
            if (job.isStopped()) throw error
          }
        }
      } finally { page?.destroy() }
    }))
    if (job.heights.length === 0) throw new Error('各宽度都没有完成测量')
    return { kind: 'measure', result: { requestId: job.requestId, heights: [...job.heights].sort((left, right) => left[0] - right[0]) } }
  }

  private pageUrl(job: Job): string {
    return `${job.url}${htmlRenderThemeFragment(readHtmlRenderTheme(job.request.theme, HTML_RENDER_DEFAULT_THEMES.dark))}`
  }

  /** 截图视口的高度：至多一段（4000px）且不超过内容；显示器缩放大时按物理像素上限再收。 */
  private captureViewport(page: ExecutorPage, width: number, contentHeight: number): number {
    const scale = page.scale()
    const affordable = Math.floor(HTML_RENDER_MAX_CAPTURE_PIXELS / (width * scale * scale))
    return Math.max(MIN_CAPTURE_VIEWPORT, Math.min(HTML_RENDER_LIMITS.captureHeight, contentHeight, affordable))
  }

  /** 装载 → 等字体与两帧 → 量内容高度；任务停止时任一步立刻抛出。 */
  private async renderHeight(page: ExecutorPage, job: Job, url: string, width: number, height: number): Promise<number> {
    await job.wait(page.load(url, width, height))
    await job.wait(page.settle())
    const measured = await job.wait<unknown>(page.contentHeight())
    if (typeof measured !== 'number' || !Number.isFinite(measured)) throw new Error('页面内容高度不可读')
    return Math.max(0, Math.ceil(measured))
  }

  /**
   * 等页面不再变化后截图：连续两次截图一致才算稳定（入场动画、rAF 驱动的绘制都算完），
   * 循环动画到上限即止。再按显示器缩放缩回 CSS px，模型看到的尺寸就是布局尺寸。
   */
  private async capture(page: ExecutorPage, job: Job, rect: Electron.Rectangle): Promise<string> {
    // 帧没流动起来就不截：等到字体与两帧真的走到（任务期限兜底），不把空白帧交给模型；轮间让出事件循环，期限计时才走得到
    while (!(await job.wait(page.settle()))) await job.wait(delay(HTML_RENDER_STABILITY_INTERVAL_MS))
    let image = await job.wait(page.snap(rect))
    for (let round = 0; round < HTML_RENDER_STABILITY_ROUNDS; round += 1) {
      await job.wait(delay(HTML_RENDER_STABILITY_INTERVAL_MS))
      const next = await job.wait(page.snap(rect))
      if (alike(image, next)) break
      image = next
    }
    const scale = page.scale()
    const png = (scale === 1 ? image : image.resize({ width: rect.width, height: rect.height })).toPNG()
    if (png.byteLength > HTML_RENDER_LIMITS.pngBytes) throw new Error(`截图 ${Math.round(png.byteLength / 1048576 * 10) / 10} MiB 超出 PNG 预算：请减少页面高度或内嵌图片`)
    return png.toString('base64')
  }

  private createPage(job: Job, width: number): ExecutorPage {
    const window = new BrowserWindow({
      show: false, width, height: HTML_RENDER_VIEWPORT_HEIGHT, useContentSize: true,
      webPreferences: {
        session: this.profile(job.slot), sandbox: true, contextIsolation: true, nodeIntegration: false,
        javascript: true, webSecurity: true, plugins: false, backgroundThrottling: false, navigateOnDragDrop: false, offscreen: true
      }
    })
    const contents = window.webContents
    // ICE 套接字不经过 webRequest：关掉非代理 UDP（本执行器没有配代理）。这只是收敛，不是零出网证明
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    const page = new ExecutorPage(window, contents.debugger, width, HTML_RENDER_VIEWPORT_HEIGHT)
    job.pages.add(page)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // 只在装载体现在任务自己的页面时放行；此后页面自己发起的导航与重定向一律拒绝
    const guard = (event: { preventDefault: () => void }, url: string): void => {
      if (!page.loading || url.split('#')[0] !== job.url) event.preventDefault()
    }
    contents.on('will-navigate', guard)
    contents.on('will-redirect', guard)
    contents.on('will-frame-navigate', (event) => guard(event, event.url))
    contents.on('console-message', (details) => job.console.push(details.level, details.message))
    contents.on('render-process-gone', (_event, details) => {
      this.halt(job, new Error(`渲染进程已退出（${details.reason}）`))
    })
    window.once('closed', () => { job.pages.delete(page) })
    return page
  }

  private profile(slot: number): Electron.Session {
    const cached = this.profiles.get(slot)
    if (cached !== undefined) return cached
    // 非持久分区：不落盘，不与主窗或 MCP 面板共享任何状态
    const profile = session.fromPartition(`cogent-html-render-${this.partition}-${slot}`, { cache: false })
    profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    profile.setPermissionCheckHandler(() => false)
    profile.on('will-download', (event) => event.preventDefault())
    profile.protocol.handle(this.display.scheme, this.display.handler())
    const live = {
      grant: (url: string): boolean => this.display.allows(url),
      page: (url: string): boolean => [...this.active].some((job) => job.url === url && [...job.pages].some((page) => page.loading))
    }
    profile.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !htmlRenderRequestAllowed(details, live) }))
    this.profiles.set(slot, profile)
    return profile
  }

  /** 失败回执：测量已经量到的宽度照常带回（Host 只在没有 error 时取 heights），否则只带原因。 */
  private failure(job: Job, error: unknown): Outcome {
    const text = stripHtmlRenderPageAddress(htmlRenderErrorText(error), job.origin)
    return job.kind === 'measure' && job.heights.length > 0
      ? { kind: 'measure', result: { requestId: job.requestId, heights: [...job.heights].sort((left, right) => left[0] - right[0]) } }
      : failed(job.kind, job.requestId, text || '预览执行失败')
  }

  /** 收回这个任务的一切：窗口、授权、Session 数据。 */
  private async release(job: Job): Promise<void> {
    for (const page of job.pages) page.destroy()
    job.pages.clear()
    this.display.grants.release(job.leaseId)
    const profile = this.profiles.get(job.slot)
    if (profile !== undefined) await within(profile.clearStorageData(), CLEAR_TIMEOUT_MS)
  }

  /** 停止任务：每个在途等待立刻失败，窗口先收回；排队任务直接摘队并立刻回执失败。 */
  private halt(job: Job, error: Error): void {
    clearTimeout(job.timer)
    job.timer = undefined
    job.stop(error)
    for (const page of job.pages) page.destroy()
    if (job.slot < 0) {
      const at = this.queue.indexOf(job)
      if (at >= 0) this.queue.splice(at, 1)
      this.display.grants.release(job.leaseId)
      this.jobs.delete(job.requestId)
      if (!job.cancelled) {
        void this.deliver(failed(job.kind, job.requestId, stripHtmlRenderPageAddress(htmlRenderErrorText(error), job.origin) || '预览执行失败'), job.generation)
      }
    }
  }

  private cancel(job: Job): void {
    job.cancelled = true
    this.halt(job, new Error('预览已取消'))
  }

  /** 回执绑定发起时的 Host 代次：换代或已关闭就没有归属，丢下即可（窗口与授权随后由 release 收回）。 */
  private async deliver(outcome: Outcome, generation: number): Promise<void> {
    try {
      if (outcome.kind === 'preview') await this.host.confirmHtmlPreview(outcome.result, generation)
      else await this.host.confirmHtmlMeasure(outcome.result, generation)
    } catch (error) {
      console.warn(`[html-render] 预览回执未送达：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
