/** 隐藏预览执行器：纯规则直接驱动，窗口、Session 与 CDP 用桩代替；真壳里的绘制、截图与网络层另由 scripts/probes/electron/check-html-render-electron.mjs 核对。 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  HTML_RENDER_STABILITY_ROUNDS,
  HtmlRenderConsole,
  clipHtmlRenderConsoleText,
  htmlRenderErrorText,
  htmlRenderRequestAllowed,
  readHtmlMeasureJob,
  readHtmlPreviewJob,
  stripHtmlRenderPageAddress,
  type HtmlRenderRequestFacts
} from '../../../../src/electron/main/html-render/executor-policy'
import { HtmlRenderExecutor, type HtmlRenderExecutorLimits } from '../../../../src/electron/main/html-render/executor'
import type { HtmlRenderFonts } from '../../../../src/electron/main/html-render/fonts'
import { HTML_RENDER_LIMITS, HTML_RENDER_SCHEME, type HtmlMeasureResult, type HtmlPreviewResult } from '../../../../src/protocol'
import { HTML_RENDER_DEFAULT_THEMES, type HtmlRenderTheme } from '../../../../src/shared/html-render/theme'

interface Rect { x: number; y: number; width: number; height: number }
type Rule = (details: { url: string; resourceType: string }, callback: (result: { cancel: boolean }) => void) => void

const mock = vi.hoisted(() => {
  /** 页面脚本的编排：高度序列、截图像素序列、按地址编排的装载结果、显示器缩放。 */
  const pages = {
    heights: [500] as number[], pixels: [7] as number[], scrollY: 0, scale: 1, pageLoads: 0, failNthLoad: 0,
    /** 按地址或通配键 * 编排：一个 Promise、一个 Error，或按地址现做其一的函数（每次装载各调一次）。 */
    loads: new Map<string, Promise<void> | Error | ((url: string) => Promise<void> | Error)>(), navigatedTo: undefined as string | undefined,
    settle: (): Promise<unknown> => Promise.resolve(true)
  }
  /** 最小事件源（vi.hoisted 里拿不到 import 进来的 EventEmitter）。 */
  class Emitter {
    private readonly listeners = new Map<string, Array<(...args: never[]) => void>>()
    on(event: string, listener: (...args: never[]) => void): this { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); return this }
    once(event: string, listener: (...args: never[]) => void): this {
      const once = (...args: never[]): void => { this.removeListener(event, once); listener(...args) }
      return this.on(event, once)
    }
    removeListener(event: string, listener: (...args: never[]) => void): this { this.listeners.set(event, (this.listeners.get(event) ?? []).filter((item) => item !== listener)); return this }
    emit(event: string, ...args: unknown[]): boolean { for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...(args as never[])); return true }
  }
  /** 截图的桩：尺寸、色阶与字节；resize 与 NativeImage 同形。 */
  class Image {
    constructor(readonly width: number, readonly height: number, readonly shade: number) {}
    isEmpty(): boolean { return this.width === 0 || this.height === 0 }
    resize(size: { width: number; height?: number }): Image { return new Image(size.width, size.height ?? Math.round(this.height * size.width / this.width), this.shade) }
    toBitmap(): Buffer { return Buffer.alloc(this.width * this.height * 4, this.shade) }
    toPNG(): Buffer { return Buffer.from(`png:${this.width}x${this.height}:${this.shade}`) }
  }
  class Contents extends Emitter {
    url = ''
    readonly debugger = { attach: vi.fn(), sendCommand: vi.fn<(method: string, params?: unknown) => Promise<unknown>>((): Promise<unknown> => Promise.resolve({})) }
    readonly webrtc = vi.fn<(policy: string) => void>()
    readonly captures: Rect[] = []
    openHandler: (() => unknown) | undefined
    constructor() { super() }
    setWindowOpenHandler(handler: () => unknown): this { this.openHandler = handler; return this }
    setWebRTCIPHandlingPolicy(policy: string): void { this.webrtc(policy) }
    getURL(): string { return this.url }
    loadURL(url: string): Promise<void> {
      const page = url.split('#')[0] ?? ''
      if (page === 'about:blank') return Promise.resolve()
      pages.pageLoads += 1
      this.url = page
      // grant 是随机的，编排用通配键 *（页面地址在装载时才知道）
      const scripted = pages.loads.get(page) ?? pages.loads.get('*')
      const made = typeof scripted === 'function' ? scripted(page) : scripted
      const failure = made instanceof Error ? made
        : pages.failNthLoad === pages.pageLoads ? new Error("ERR_FAILED (-2) loading 'x'") : undefined
      // 装载失败而文档被导去了别处：地址跟着换；被守卫拦下的自导航地址不变
      if (failure !== undefined && pages.navigatedTo !== undefined) this.url = pages.navigatedTo
      if (failure !== undefined) return Promise.reject(failure)
      return made instanceof Promise ? made : Promise.resolve()
    }
    executeJavaScript(code: string): Promise<unknown> {
      // 与执行器注入的三段脚本对应（脚本常量在 vi.hoisted 里拿不到，按特征认）
      if (code.includes('document.fonts.ready')) return pages.settle()
      if (code.includes('scrollHeight')) return Promise.resolve(pages.heights.length > 1 ? pages.heights.shift() : pages.heights[0])
      if (code.startsWith('window.scrollTo(')) return Promise.resolve(pages.scrollY)
      return Promise.reject(new Error(`桩不认识的页面脚本：${code.slice(0, 40)}`))
    }
    capturePage(rect: Rect): Promise<Image> {
      this.captures.push(rect)
      const shade = pages.pixels.length > 1 ? (pages.pixels.shift() ?? 0) : (pages.pixels[0] ?? 7)
      // capturePage 按显示器缩放出图
      return Promise.resolve(new Image(Math.round(rect.width * pages.scale), Math.round(rect.height * pages.scale), shade))
    }
  }
  class Browser extends Emitter {
    readonly webContents = new Contents()
    destroyed = false
    width: number
    height: number
    maximum: [number, number] = [0, 0]
    constructor(readonly options: Record<string, unknown>) {
      super()
      this.width = options.width as number
      this.height = options.height as number
      state.windows.push(this)
    }
    setMaximumSize(width: number, height: number): void { this.maximum = [width, height] }
    setContentSize(width: number, height: number): void { this.width = width; this.height = height }
    getBounds(): Rect { return { x: 0, y: 0, width: this.width, height: this.height } }
    isDestroyed(): boolean { return this.destroyed }
    destroy(): void { if (this.destroyed) return; this.destroyed = true; this.emit('closed') }
  }
  class Profile {
    readonly handlers = new Map<string, unknown>()
    readonly partition = ''
    permissionRequest: ((contents: unknown, permission: string, callback: (allowed: boolean) => void) => void) | undefined
    permissionCheck: ((...args: unknown[]) => boolean) | undefined
    download: ((event: { preventDefault(): void }) => void) | undefined
    before: Rule | undefined
    readonly clearStorageData = vi.fn((): Promise<void> => Promise.resolve())
    readonly protocol = {
      handle: (scheme: string, handler: unknown): void => { this.handlers.set(scheme, handler) },
      unhandle: (scheme: string): void => { this.handlers.delete(scheme) }
    }
    readonly webRequest = { onBeforeRequest: (listener: Rule | null): void => { this.before = listener ?? undefined } }
    setPermissionRequestHandler(handler: NonNullable<Profile['permissionRequest']>): void { this.permissionRequest = handler }
    setPermissionCheckHandler(handler: NonNullable<Profile['permissionCheck']>): void { this.permissionCheck = handler }
    on(event: string, listener: NonNullable<Profile['download']>): this { if (event === 'will-download') this.download = listener; return this }
  }
  const state = { windows: [] as Browser[], profiles: [] as Array<{ profile: Profile; partition: string }> }
  return {
    pages, state, Browser,
    session: { fromPartition: (name: string, options: unknown): Profile => { const profile = new Profile(); state.profiles.push({ profile, partition: `${name} ${JSON.stringify(options)}` }); return profile } },
    screen: { getDisplayMatching: (): { scaleFactor: number } => ({ scaleFactor: pages.scale }) }
  }
})
vi.mock('electron', () => ({ BrowserWindow: mock.Browser, session: mock.session, screen: mock.screen }))

const TOKEN = 'a'.repeat(48)
const BASE = `${HTML_RENDER_SCHEME}://${TOKEN}`
const PAGE = `${BASE}/page.html`
const HTML = '<!doctype html><html><body><p>页面</p></body></html>'
const THEME: HtmlRenderTheme = { appearance: 'dark', variables: HTML_RENDER_DEFAULT_THEMES.dark.variables }
const live = (): number => mock.state.windows.filter((window) => !window.destroyed).length
/** 最近一个窗口的文档地址：grant 是随机的，编排按地址说话时用它。 */
const pageUrl = (): string => mock.state.windows.at(-1)?.webContents.url ?? ''
const pngOf = (result: HtmlPreviewResult): string => Buffer.from(result.pngBase64 ?? '', 'base64').toString()

beforeEach(() => {
  mock.state.windows.length = 0
  mock.state.profiles.length = 0
  Object.assign(mock.pages, { heights: [500], pixels: [7], scrollY: 0, scale: 1, pageLoads: 0, failNthLoad: 0, loads: new Map(), navigatedTo: undefined, settle: (): Promise<unknown> => Promise.resolve(true) })
})
afterEach(() => { vi.restoreAllMocks() })

// ———— 纯规则 ————

it('请求收窄：宽度夹进预算、起点不小于 0，测量的宽度去重升序且至多 24 个', () => {
  const request = { requestId: randomUUID(), html: HTML, theme: THEME }
  expect(readHtmlPreviewJob({ ...request, width: 99999, offsetY: 1200.7 })).toEqual({ ...request, width: HTML_RENDER_LIMITS.maxWidth, offsetY: 1200 })
  expect(readHtmlPreviewJob({ ...request, width: 10, offsetY: -5 })).toEqual({ ...request, width: HTML_RENDER_LIMITS.minWidth, offsetY: 0 })
  expect(readHtmlPreviewJob({ ...request, width: Number.NaN, offsetY: Number.NaN })).toEqual({ ...request, width: HTML_RENDER_LIMITS.defaultWidth, offsetY: 0 })
  // 超出 24 个：按请求顺序取前 24 个（728 重复只算一个），再升序
  const asked = [728, 375, 728, 100, 900.6, ...Array.from({ length: 30 }, (_value, index) => 1600 - index * 50)]
  const measure = readHtmlMeasureJob({ ...request, widths: asked })
  expect(measure.widths).toEqual([...new Set(asked.map((width) => Math.min(HTML_RENDER_LIMITS.maxWidth, Math.max(HTML_RENDER_LIMITS.minWidth, Math.trunc(width)))))].slice(0, 24).sort((left, right) => left - right))
  expect(measure.widths).toHaveLength(24)
  expect(measure.widths.at(0)).toBe(HTML_RENDER_LIMITS.minWidth)
  expect(measure.widths.at(-1)).toBe(1600)
  expect(readHtmlMeasureJob({ ...request, widths: [728, 375, 728] }).widths).toEqual([375, 728])
})

it('网络层放行规则：只有本执行器仍有效的 grant 页面、清单字体与登记图片，外加不出网的 data:/blob: 媒体', () => {
  const facts = (resourceType: string, url: string): HtmlRenderRequestFacts => ({ resourceType, url })
  const allowed = { page: (url: string): boolean => url === PAGE, grant: (url: string): boolean => url.startsWith(`${BASE}/`) }
  const yes: HtmlRenderRequestFacts[] = [
    facts('mainFrame', PAGE), facts('font', `${BASE}/font/inter`), facts('font', `${BASE}/font/harmonyos-sans-sc-400`), facts('image', `${BASE}/image/12`),
    facts('image', 'data:image/png;base64,AAAA'), facts('font', 'data:font/woff2;base64,AAAA'), facts('media', 'blob:null/8c0a'),
    // 主文档请求带着主题片段
    facts('mainFrame', `${PAGE}#cogent-theme=%7B%7D`)
  ]
  const no: HtmlRenderRequestFacts[] = [
    facts('mainFrame', `${HTML_RENDER_SCHEME}://${'f'.repeat(48)}/page.html`), facts('mainFrame', `${BASE}/font/inter`), facts('mainFrame', 'about:blank'),
    facts('subFrame', PAGE), facts('font', PAGE), facts('font', `${BASE}/font/NOT-IN-LIST`), facts('font', `${BASE}/font/inter/extra`), facts('image', `${BASE}/font/inter`),
    facts('image', 'https://example.invalid/a.png'), facts('font', 'https://example.invalid/a.woff2'), facts('script', PAGE), facts('stylesheet', PAGE), facts('xmlHttpRequest', PAGE),
    facts('websocket', 'ws://127.0.0.1:9/'), facts('ping', 'https://example.invalid/'), facts('cspReport', 'https://example.invalid/'), facts('other', 'file:///C:/Windows/win.ini'),
    // data:/blob: 只在页面 CSP 已放行的资源类型上有意义：脚本、样式与文档不给过
    facts('script', 'data:text/javascript,alert(1)'), facts('stylesheet', 'data:text/css,body{}'), facts('mainFrame', 'data:text/html,<p>x</p>'), facts('subFrame', 'data:text/html,<p>x</p>'),
    facts('image', `${HTML_RENDER_SCHEME}:evil`)
  ]
  for (const request of yes) expect(htmlRenderRequestAllowed(request, allowed), `${request.resourceType} ${request.url}`).toBe(true)
  for (const request of no) expect(htmlRenderRequestAllowed(request, allowed), `${request.resourceType} ${request.url}`).toBe(false)
  // grant 失效之后连自己的页面也不放行
  expect(htmlRenderRequestAllowed(facts('mainFrame', PAGE), { page: allowed.page, grant: () => false })).toBe(false)
})

it('控制台：只留前 20 条并计入丢弃数；警告与错误保留级别；开发态的 Electron 告警不算页面输出', () => {
  const log = new HtmlRenderConsole()
  log.push('warning', '%cElectron Security Warning (Insecure Content-Security-Policy)')
  for (let index = 0; index < 25; index += 1) log.push('info', `日志 ${index}`)
  log.push('error', '一条错误')
  log.push('debug', '调试')
  log.push('warning', '一条警告')
  const report = log.report()
  // 25 条日志 + 错误 + 调试 + 警告 = 28 条页面输出，留 20 丢 8
  expect(report.consoleDropped).toBe(8)
  expect(report.console).toHaveLength(20)
  expect(report.console?.slice(0, 2)).toEqual([{ level: 'log', text: '日志 0' }, { level: 'log', text: '日志 1' }])
  report.console?.pop()
  expect(log.report().console).toHaveLength(20)
})

it('控制台与错误里的页面地址不外带 grant 与主题片段；单条按 UTF-16 码元截断且不切开代理对', () => {
  const log = new HtmlRenderConsole()
  log.origin = BASE
  const fragment = '#cogent-theme=%7B%22appearance%22%3A%22dark%22%7D'
  log.push('error', `Uncaught TypeError: x is undefined\n    at page (${PAGE}${fragment}:12:5)`)
  log.push('error', `Failed to load resource: net::ERR_BLOCKED_BY_CLIENT ${PAGE}${fragment}`)
  log.push('log', `别处的地址 ${HTML_RENDER_SCHEME}://${'f'.repeat(48)}/page.html 原样保留`)
  expect(log.report().console?.map((entry) => entry.text)).toEqual([
    'Uncaught TypeError: x is undefined\n    at page (/page.html:12:5)',
    'Failed to load resource: net::ERR_BLOCKED_BY_CLIENT /page.html',
    `别处的地址 ${HTML_RENDER_SCHEME}://${'f'.repeat(48)}/page.html 原样保留`
  ])
  expect(stripHtmlRenderPageAddress(`ERR_ABORTED (-3) loading '${PAGE}'`, BASE)).toBe("ERR_ABORTED (-3) loading '/page.html'")
  expect(stripHtmlRenderPageAddress(`ERR_ABORTED (-3) loading '${PAGE}'`, '')).toBe(`ERR_ABORTED (-3) loading '${PAGE}'`)
  expect(clipHtmlRenderConsoleText('a'.repeat(HTML_RENDER_LIMITS.consoleChars))).toHaveLength(HTML_RENDER_LIMITS.consoleChars)
  const clipped = clipHtmlRenderConsoleText('a'.repeat(499) + '😀' + 'b')
  // 截在第 499 个码元后加省略号：第 500 位是代理对的前半，整个让给省略号
  expect(clipped).toBe('a'.repeat(499) + '…')
  expect(htmlRenderErrorText(new Error('x'.repeat(2100)))).toHaveLength(2000)
  expect(htmlRenderErrorText('plain')).toBe('plain')
  expect(htmlRenderErrorText(undefined)).toBe('undefined')
})

// ———— 执行器 ————

function rig(limits: Partial<HtmlRenderExecutorLimits> = {}) {
  const previews = new Map<string, HtmlPreviewResult>()
  const measures = new Map<string, HtmlMeasureResult>()
  const deliveries: Array<[string, number]> = []
  const host = {
    confirmHtmlPreview: vi.fn((result: HtmlPreviewResult, generation: number): Promise<void> => { previews.set(result.requestId, result); deliveries.push(['preview', generation]); return Promise.resolve() }),
    confirmHtmlMeasure: vi.fn((result: HtmlMeasureResult, generation: number): Promise<void> => { measures.set(result.requestId, result); deliveries.push(['measure', generation]); return Promise.resolve() })
  }
  const executor = new HtmlRenderExecutor(host, { get: (): Promise<undefined> => Promise.resolve(undefined) } as unknown as HtmlRenderFonts, limits)
  return { executor, host, previews, measures, deliveries }
}
type Rig = ReturnType<typeof rig>
const previewParams = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ requestId: randomUUID(), html: HTML, theme: THEME, width: 728, offsetY: 0, ...extra })
const submit = (rigged: Rig, method: 'html.preview.request' | 'html.measure.request', params: Record<string, unknown>, generation = 7): string => {
  const requestId = params.requestId as string
  rigged.executor.handle({ method, params } as never, generation)
  return requestId
}
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
/** 等某笔回执到达（预览要等稳定性的 150ms 间隔，这里用真实计时器轮询）。 */
const received = async <T>(results: Map<string, T>, requestId: string): Promise<T> => {
  for (let round = 0; round < 800 && !results.has(requestId); round += 1) await pause(5)
  const result = results.get(requestId)
  if (result === undefined) throw new Error('没有收到回执')
  return result
}
/** 等任务收尾：在途、授权与窗口都归零。 */
const drained = async (rigged: Rig): Promise<void> => {
  for (let round = 0; round < 800 && (rigged.executor.pending > 0 || live() > 0); round += 1) await pause(5)
  expect({ pending: rigged.executor.pending, grants: rigged.executor.grants, windows: live() }).toEqual({ pending: 0, grants: 0, windows: 0 })
}

it('一屏之内的页面装载一次即截图：离屏沙箱窗口、非持久 Session 的壳边界、回执内容与收尾', async () => {
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  expect(result).toEqual({ requestId, width: 728, contentHeight: 500, capturedTop: 0, capturedHeight: 500, console: [], pngBase64: result.pngBase64 })
  // 截图按 CSS px 出图：728×500
  expect(pngOf(result)).toBe('png:728x500:7')
  const [window] = mock.state.windows
  expect(mock.state.windows).toHaveLength(1)
  expect(window.options).toMatchObject({ show: false, useContentSize: true })
  expect(window.options.webPreferences).toMatchObject({ offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, webSecurity: true, backgroundThrottling: false })
  expect(window.options.webPreferences).not.toHaveProperty('preload')
  // 预热把渲染进程唤起来之后才发 CDP：注入脚本、视口模拟、WebRTC 策略
  const cdp = window.webContents.debugger
  expect(cdp.attach).toHaveBeenCalledExactlyOnceWith('1.3')
  expect(cdp.sendCommand.mock.calls.map((call) => call[0])).toEqual(['Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Emulation.setDeviceMetricsOverride'])
  const injected = cdp.sendCommand.mock.calls.find(([method]) => method === 'Page.addScriptToEvaluateOnNewDocument')?.[1] as { source: string } | undefined
  expect(injected?.source).toContain('RTCPeerConnection')
  expect(cdp.sendCommand).toHaveBeenCalledWith('Emulation.setDeviceMetricsOverride', { width: 728, height: 800, deviceScaleFactor: 1, mobile: false })
  expect(window.webContents.webrtc).toHaveBeenCalledExactlyOnceWith('disable_non_proxied_udp')
  // 稳定判定至少拍两张：两次一致才停
  expect(window.webContents.captures).toEqual([{ x: 0, y: 0, width: 728, height: 500 }, { x: 0, y: 0, width: 728, height: 500 }])
  // 主题经 URL 片段交给页面，文档地址是任务自己的 grant 页面
  expect(window.webContents.url).toMatch(/^cogent-html:\/\/[a-f0-9]{48}\/page\.html$/)
  // 非持久 Session：权限、下载全拒，协议源与网络层规则都装上
  const [{ profile, partition }] = mock.state.profiles
  expect(mock.state.profiles).toHaveLength(1)
  expect(partition).toMatch(/^cogent-html-render-[a-f0-9-]{36}-0 \{"cache":false\}$/)
  expect(profile.handlers.get(HTML_RENDER_SCHEME)).toBeTypeOf('function')
  expect(profile.before).toBeTypeOf('function')
  const download = { preventDefault: vi.fn() }
  profile.download?.(download)
  expect(download.preventDefault).toHaveBeenCalledOnce()
  let allowed = true
  profile.permissionRequest?.({}, 'geolocation', (decision: boolean) => { allowed = decision })
  expect(allowed).toBe(false)
  expect(profile.permissionCheck?.({}, 'media', null, null)).toBe(false)
  // 收尾：窗口销毁、授权释放、Session 数据清掉；回执绑定发起时的 Host 代次
  expect(window.destroyed).toBe(true)
  expect(profile.clearStorageData).toHaveBeenCalledOnce()
  expect(rigged.deliveries).toEqual([['preview', 7]])
})

it('高度超过一屏：换一个新窗口把视口拉到内容高重新装载，整页一张图', async () => {
  mock.pages.heights = [1454, 1454]
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  expect(result).toMatchObject({ contentHeight: 1454, capturedTop: 0, capturedHeight: 1454 })
  expect(pngOf(result)).toBe('png:728x1454:7')
  const [first, second] = mock.state.windows
  expect(mock.state.windows).toHaveLength(2)
  expect(mock.state.windows.map((item) => item.destroyed)).toEqual([true, true])
  // 第一个窗口量高（视口 800）；第二个在首次装载前就把尺寸定成 728×1454
  expect(first.maximum).toEqual([728, 800])
  expect(second.maximum).toEqual([728, 1454])
  expect(second.webContents.debugger.sendCommand).toHaveBeenCalledWith('Emulation.setDeviceMetricsOverride', { width: 728, height: 1454, deviceScaleFactor: 1, mobile: false })
  expect(second.webContents.captures).toEqual([{ x: 0, y: 0, width: 728, height: 1454 }, { x: 0, y: 0, width: 728, height: 1454 }])
  expect(mock.pages.pageLoads).toBe(2)
  // 一个任务只占一个名额：两个窗口共用同一个 Session
  expect(mock.state.profiles).toHaveLength(1)
})

it('offsetY：滚到起点再截；视口盖不到页面末尾时由裁切补足；一段至多 4000px；起点越过内容末尾只回几何', async () => {
  mock.pages.heights = [5000, 5000]
  mock.pages.scrollY = 1000
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams({ offsetY: 1200 }))
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  // 内容 5000、起点 1200：剩 3800，不到一段上限；视口 4000 只能滚到 1000，裁掉视口顶部 200
  expect(result).toMatchObject({ contentHeight: 5000, capturedTop: 1200, capturedHeight: 3800 })
  expect(pngOf(result)).toBe('png:728x3800:7')
  expect(mock.state.windows.at(-1)?.webContents.captures.at(-1)).toEqual({ x: 0, y: 200, width: 728, height: 3800 })
  expect(mock.state.windows.at(-1)?.maximum).toEqual([728, 4000])
  // 更长的页面：一段封顶 4000，回执告诉模型没有到底
  mock.pages.heights = [9000, 9000]
  mock.pages.scrollY = 5000
  const capped = await received(rigged.previews, submit(rigged, 'html.preview.request', previewParams({ offsetY: 5000 })))
  await drained(rigged)
  expect(capped).toMatchObject({ contentHeight: 9000, capturedTop: 5000, capturedHeight: 4000 })
  // 起点落在内容之外：没有可截的矩形
  const beyond = await received(rigged.previews, submit(rigged, 'html.preview.request', previewParams({ offsetY: 20000 })))
  await drained(rigged)
  expect(beyond).toMatchObject({ capturedTop: 9000, capturedHeight: 0 })
  expect(beyond.pngBase64).toBeUndefined()
})

it('显示器缩放：capturePage 按缩放出图，截图缩回 CSS px；缩放大时按物理像素上限收窄视口', async () => {
  mock.pages.heights = [3000, 3000]
  mock.pages.scale = 2
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  expect(pngOf(result)).toBe('png:728x3000:7')
  expect(mock.state.windows.at(-1)?.maximum).toEqual([728, 3000])
  // 1600px 宽、3 倍缩放：一段 4000px 会到 2.3 亿物理像素，超上限（2600 万）→ 视口收到约 1800
  mock.pages.scale = 3
  mock.pages.heights = [4000, 4000]
  const narrow = await received(rigged.previews, submit(rigged, 'html.preview.request', previewParams({ width: 1600 })))
  await drained(rigged)
  expect(narrow).toMatchObject({ width: 1600, capturedHeight: Math.floor(26_000_000 / (1600 * 9)) })
})

it('稳定性：连续两次截图一致才停，带回那一帧；一直在变的页面到轮数上限即止', async () => {
  // 像素序列 10, 40, 70, 70, 200：第三、四张一致才停，带回那张
  mock.pages.pixels = [10, 40, 70, 70, 200]
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  expect(pngOf(result)).toBe('png:728x500:70')
  expect(mock.state.windows[0]?.webContents.captures).toHaveLength(4)
  // 每一帧都不同：拍满 1 + 轮数 张就收，带回最后一张
  mock.pages.pixels = Array.from({ length: HTML_RENDER_STABILITY_ROUNDS + 2 }, (_value, index) => (index + 1) * 20)
  const looping = await received(rigged.previews, submit(rigged, 'html.preview.request', previewParams()))
  await drained(rigged)
  expect(pngOf(looping)).toBe(`png:728x500:${(HTML_RENDER_STABILITY_ROUNDS + 1) * 20}`)
  expect(mock.state.windows.at(-1)?.webContents.captures).toHaveLength(HTML_RENDER_STABILITY_ROUNDS + 1)
})

it('帧没流动就不截图：等到字体与两帧真的走到；一直等不到就到期回执失败，不把空白帧交给模型', async () => {
  // 量高度时等不到帧也按排好的版面继续（第 1 次）；截图前两轮没等到，第三轮等到才开拍
  const verdicts = [false, false, true]
  mock.pages.settle = (): Promise<unknown> => Promise.resolve(verdicts.length > 1 ? verdicts.shift() : verdicts[0])
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  expect(pngOf(result)).toBe('png:728x500:7')
  expect(mock.state.windows[0].webContents.captures).toHaveLength(2)
  // 一直等不到帧：到期回执失败，不带图
  mock.pages.settle = (): Promise<unknown> => Promise.resolve(false)
  const stalled = rig({ previewTimeoutMs: 600 })
  const waiting = submit(stalled, 'html.preview.request', previewParams())
  expect(await received(stalled.previews, waiting)).toEqual({ requestId: waiting, error: '预览执行超过 0.6 秒未完成' })
  await drained(stalled)
})

it('控制台：页面的输出有界带回且不带 grant；被守卫拦下的自导航不拖垮装载；弹窗一律不开', async () => {
  mock.pages.loads.set('*', Object.assign(new Error("ERR_ABORTED (-3) loading 'http://127.0.0.1:9/navigate'"), { errno: -3, code: 'ERR_ABORTED' }))
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  await pause(5)
  const contents = mock.state.windows[0].webContents
  contents.emit('console-message', { level: 'warning', message: '%cElectron Security Warning (Insecure Content-Security-Policy)' })
  const url = pageUrl()
  for (let index = 0; index < 22; index += 1) contents.emit('console-message', { level: index === 3 ? 'error' : 'info', message: `日志 ${index} ${url}#cogent-theme=x` })
  // 装载在途：发往任务页面的导航放行，别的导航与重定向一律拦下
  const own = { preventDefault: vi.fn() }
  const foreign = { preventDefault: vi.fn() }
  contents.emit('will-navigate', own, `${url}#cogent-theme=x`)
  contents.emit('will-navigate', foreign, 'https://example.invalid/')
  contents.emit('will-redirect', foreign, 'https://example.invalid/')
  contents.emit('will-frame-navigate', { url: 'https://example.invalid/', preventDefault: foreign.preventDefault })
  expect(own.preventDefault).not.toHaveBeenCalled()
  expect(foreign.preventDefault).toHaveBeenCalledTimes(3)
  contents.emit('did-finish-load')
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  expect(result.consoleDropped).toBe(2)
  expect(result.console).toHaveLength(20)
  expect(result.console?.[0]).toEqual({ level: 'log', text: '日志 0 /page.html' })
  expect(result.console?.[3]).toEqual({ level: 'error', text: '日志 3 /page.html' })
  expect(result.console?.some((entry) => entry.text.includes('Electron Security Warning'))).toBe(false)
  expect(result.pngBase64).toBeDefined()
  expect(contents.openHandler?.()).toEqual({ action: 'deny' })
})

it('取消在途任务：不回执；窗口立刻销毁、授权释放、名额归还；未知或迟到的撤销是空操作', async () => {
  mock.pages.loads.set('*', new Promise<void>(() => {}))
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  await pause(5)
  expect({ pending: rigged.executor.pending, grants: rigged.executor.grants, windows: live() }).toEqual({ pending: 1, grants: 1, windows: 1 })
  rigged.executor.handle({ method: 'html.preview.cancel', params: { requestId } }, 7)
  await drained(rigged)
  expect(rigged.previews.size).toBe(0)
  rigged.executor.handle({ method: 'html.preview.cancel', params: { requestId: randomUUID() } }, 7)
  // 名额已归还：下一个任务照常
  mock.pages.loads = new Map()
  const next = await received(rigged.previews, submit(rigged, 'html.preview.request', previewParams()))
  await drained(rigged)
  expect(pngOf(next)).toBe('png:728x500:7')
})

it('取消排队中的任务：不开窗口，授权立即退回；dispose 收走在途与排队的任务，之后的事件不再开窗口', async () => {
  mock.pages.loads.set('*', new Promise<void>(() => {}))
  const rigged = rig({ previews: 1 })
  submit(rigged, 'html.preview.request', previewParams())
  const queued = submit(rigged, 'html.preview.request', previewParams())
  await pause(5)
  expect({ pending: rigged.executor.pending, grants: rigged.executor.grants, windows: live() }).toEqual({ pending: 2, grants: 2, windows: 1 })
  rigged.executor.handle({ method: 'html.preview.cancel', params: { requestId: queued } }, 7)
  expect({ pending: rigged.executor.pending, grants: rigged.executor.grants, windows: live() }).toEqual({ pending: 1, grants: 1, windows: 1 })
  // 再排一个，连同在途的一起被 dispose 收走
  submit(rigged, 'html.preview.request', previewParams())
  await rigged.executor.dispose()
  await drained(rigged)
  expect(rigged.previews.size).toBe(0)
  expect(mock.state.profiles[0]?.profile.clearStorageData).toHaveBeenCalled()
  expect(mock.state.profiles[0]?.profile.handlers.size).toBe(0)
  submit(rigged, 'html.preview.request', previewParams())
  await pause(20)
  expect({ pending: rigged.executor.pending, grants: rigged.executor.grants, windows: live(), previews: rigged.previews.size }).toEqual({ pending: 0, grants: 0, windows: 0, previews: 0 })
})

it('超时：到期回执失败并收回窗口与授权；测量带着已量到的宽度回执，一个都没量到才带原因', async () => {
  const rigged = rig({ previewTimeoutMs: 600, measureTimeoutMs: 600 })
  mock.pages.loads.set('*', new Promise<void>(() => {}))
  const started = Date.now()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  const result = await received(rigged.previews, requestId)
  await drained(rigged)
  expect(Date.now() - started).toBeLessThan(1000)
  expect(result).toEqual({ requestId, error: '预览执行超过 0.6 秒未完成' })
  // 每次装载 130ms、三条车道、五个宽度：第一批三个量到了，第二批还在装载时到期（期限 600ms 留 400ms 回执余量）
  mock.pages.loads.set('*', (): Promise<void> => new Promise<void>((done) => setTimeout(done, 130)))
  const measure = submit(rigged, 'html.measure.request', { requestId: randomUUID(), html: HTML, theme: THEME, widths: [320, 375, 430, 520, 728] })
  const measured = await received(rigged.measures, measure)
  await drained(rigged)
  expect(measured).toEqual({ requestId: measure, heights: [[320, 500], [375, 500], [430, 500]] })
  // 一个都没量到：只带原因；叫停之后剩下的宽度不再开窗（五条宽度、三条车道、装载全挂着）
  mock.pages.loads.set('*', new Promise<void>(() => {}))
  const before = mock.state.windows.length
  const none = submit(rigged, 'html.measure.request', { requestId: randomUUID(), html: HTML, theme: THEME, widths: [320, 375, 430, 520, 728] })
  const failed = await received(rigged.measures, none)
  await drained(rigged)
  expect(failed).toEqual({ requestId: none, heights: [], error: '多宽测量超过 0.6 秒未完成' })
  expect(mock.state.windows.length - before).toBe(3)
  expect(mock.state.windows.slice(before).every((window) => window.destroyed)).toBe(true)
})

it('装载失败、页面被导去别处、高度不可读：失败回执只带原因，不带页面地址', async () => {
  const loads = new Map<string, Promise<void> | Error | ((url: string) => Promise<void> | Error)>()
  loads.set('*', (url): Error => new Error(`ERR_FILE_NOT_FOUND (-6) loading '${url}'`))
  mock.pages.loads = loads
  const rigged = rig()
  const failed = submit(rigged, 'html.preview.request', previewParams())
  expect(await received(rigged.previews, failed)).toEqual({ requestId: failed, error: "ERR_FILE_NOT_FOUND (-6) loading '/page.html'" })
  expect(pageUrl()).toMatch(/^cogent-html:\/\/[a-f0-9]{48}\/page\.html$/)
  await drained(rigged)
  // 自导航被拦下但文档被换掉（不该发生）：按失败处理
  loads.set('*', Object.assign(new Error("ERR_ABORTED (-3) loading 'https://example.invalid/'"), { errno: -3 }))
  mock.pages.navigatedTo = 'https://example.invalid/'
  const navigated = submit(rigged, 'html.preview.request', previewParams())
  expect(await received(rigged.previews, navigated)).toEqual({ requestId: navigated, error: "ERR_ABORTED (-3) loading 'https://example.invalid/'" })
  await drained(rigged)
  // 高度不是有限数
  loads.clear()
  mock.pages.navigatedTo = undefined
  mock.pages.heights = [Number.NaN]
  const unreadable = submit(rigged, 'html.preview.request', previewParams())
  expect(await received(rigged.previews, unreadable)).toEqual({ requestId: unreadable, error: '页面内容高度不可读' })
  await drained(rigged)
})

it('页面字节超出展示预算：直接回执失败，不开窗口、不签授权', async () => {
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams({ html: 'x'.repeat(HTML_RENDER_LIMITS.pageBytes + 1) }))
  const result = await received(rigged.previews, requestId)
  expect(result.requestId).toBe(requestId)
  expect(result.error).toContain('超出展示预算')
  expect(result.pngBase64).toBeUndefined()
  expect(mock.state.windows).toHaveLength(0)
  expect(rigged.executor.grants).toBe(0)
})

it('Host 回执被拒（执行期间 Host 换代或已关闭）：不抛出，窗口与授权照常收回', async () => {
  const rigged = rig()
  rigged.host.confirmHtmlPreview.mockImplementationOnce(() => Promise.reject(new Error('host closed')))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  submit(rigged, 'html.preview.request', previewParams())
  await drained(rigged)
  expect(warn).toHaveBeenCalledExactlyOnceWith('[html-render] 预览回执未送达：host closed')
})

it('多宽测量：三条车道并发装载，每个宽度各装载一次，结果升序；量不到的宽度不出现', async () => {
  const widths = [728, 375, 320, 520, 1600]
  const rigged = rig()
  const requestId = submit(rigged, 'html.measure.request', { requestId: randomUUID(), html: HTML, theme: THEME, widths })
  const result = await received(rigged.measures, requestId)
  await drained(rigged)
  expect(result).toEqual({ requestId, heights: [[320, 500], [375, 500], [520, 500], [728, 500], [1600, 500]] })
  // 并发 3：三个窗口，五次装载，同一车道复用窗口换宽度
  expect(mock.state.windows).toHaveLength(3)
  const emulations = mock.state.windows.map((window) => window.webContents.debugger.sendCommand.mock.calls.filter((call) => call[0] === 'Emulation.setDeviceMetricsOverride'))
  expect(emulations.map((calls) => calls.length)).toEqual([2, 2, 1])
  expect(emulations.flat().map((call) => (call[1] as { width: number }).width).sort((left, right) => left - right)).toEqual([320, 375, 520, 728, 1600])
  // 某一次装载失败（第二条车道的 375）：那个宽度不出现，同车道换新窗口继续
  mock.pages.pageLoads = 0
  mock.pages.failNthLoad = 2
  const partial = await received(rigged.measures, submit(rigged, 'html.measure.request', { requestId: randomUUID(), html: HTML, theme: THEME, widths: [320, 375, 430] }))
  await drained(rigged)
  expect(partial.heights.map(([width]) => width)).toEqual([320, 430])
  expect(partial.error).toBeUndefined()
})

it('并发名额：两名额各占一个非持久 Session，第三个请求等前面的收尾才开始；重复的请求不再开窗口', async () => {
  mock.pages.loads.set('*', new Promise<void>(() => {}))
  const rigged = rig({ previews: 2 })
  const first = submit(rigged, 'html.preview.request', previewParams())
  const second = submit(rigged, 'html.preview.request', previewParams())
  const third = submit(rigged, 'html.preview.request', previewParams())
  // 同一请求重复到达：不开第二个窗口
  rigged.executor.handle({ method: 'html.preview.request', params: previewParams({ requestId: first }) } as never, 7)
  await pause(5)
  expect({ pending: rigged.executor.pending, windows: live(), grants: rigged.executor.grants }).toEqual({ pending: 3, windows: 2, grants: 3 })
  expect(mock.state.profiles.map((entry) => entry.partition)).toEqual([expect.stringMatching(/^cogent-html-render-[a-f0-9-]{36}-0 \{"cache":false\}$/), expect.stringMatching(/^cogent-html-render-[a-f0-9-]{36}-1 \{"cache":false\}$/)])
  // 前两个被撤销后名额空出来：第三个这时才开始装载，照常出图
  mock.pages.loads = new Map()
  for (const requestId of [first, second]) rigged.executor.handle({ method: 'html.preview.cancel', params: { requestId } }, 7)
  const queued = await received(rigged.previews, third)
  await drained(rigged)
  expect(pngOf(queued)).toBe('png:728x500:7')
  expect(rigged.previews.size).toBe(1)
})

it('执行器 Session 的网络层：只放行正在装载的任务页面，其余一律取消；任务结束之后自己的页面也不放行', async () => {
  mock.pages.loads.set('*', new Promise<void>(() => {}))
  const rigged = rig()
  const requestId = submit(rigged, 'html.preview.request', previewParams())
  await pause(5)
  const rule = mock.state.profiles[0]?.profile.before
  if (rule === undefined) throw new Error('没有装网络层规则')
  const decide = (resourceType: string, url: string): boolean => {
    let cancel: boolean | undefined
    rule({ resourceType, url }, (result) => { cancel = result.cancel })
    return cancel === false
  }
  // 任务页面带着主题片段、装载在途：放行；清单字体按 grant 放行
  const url = pageUrl()
  const base = url.slice(0, -'page.html'.length)
  expect(decide('mainFrame', `${url}#cogent-theme=%7B%22appearance%22%3A%22dark%22%7D`)).toBe(true)
  expect(decide('font', `${base}font/inter`)).toBe(true)
  // 别的 grant、外部地址、类型不对：取消
  expect(decide('mainFrame', `${HTML_RENDER_SCHEME}://${'f'.repeat(48)}/page.html`)).toBe(false)
  expect(decide('image', 'https://example.invalid/a.png')).toBe(false)
  expect(decide('xmlHttpRequest', url)).toBe(false)
  rigged.executor.handle({ method: 'html.preview.cancel', params: { requestId } }, 7)
  await drained(rigged)
  // 没有在途任务：grant 已释放，连刚才的页面也取不到
  expect(decide('mainFrame', url)).toBe(false)
  expect(decide('font', `${base}font/inter`)).toBe(false)
})

it('排队任务超时立即摘队并回执失败，渲染进程崩溃立即失败', async () => {
  mock.pages.loads.set('*', new Promise<void>(() => {}))
  // 让占位任务走较长的 measure 预算，确保排队中的 preview 任务先到期时占位任务仍在途。
  const rigged = rig({ previews: 1, previewTimeoutMs: 500, measureTimeoutMs: 10_000 })
  const blocker = submit(rigged, 'html.measure.request', { requestId: randomUUID(), html: HTML, theme: THEME, widths: [728] })
  const queued = submit(rigged, 'html.preview.request', previewParams())
  await pause(5)
  expect(rigged.executor.pending).toBe(2)
  const queuedResult = await received(rigged.previews, queued)
  expect(queuedResult.error).toContain('超过 0.5 秒未完成')
  expect(mock.state.windows).toHaveLength(1)
  rigged.executor.handle({ method: 'html.measure.cancel', params: { requestId: blocker } }, 7)
  await drained(rigged)

  // render-process-gone 快速失败
  const crashRig = rig({ previewTimeoutMs: 10_000 })
  const crashing = submit(crashRig, 'html.preview.request', previewParams())
  await pause(5)
  mock.state.windows.at(-1)?.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
  const crashedResult = await received(crashRig.previews, crashing)
  expect(crashedResult.error).toContain('渲染进程已退出（crashed）')
  await drained(crashRig)
})
