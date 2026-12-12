/**
 * 隐藏预览执行器的纯规则（对话内 HTML 可视化，方案 §7.3）：请求收窄、执行器网络层的放行规则、控制台上限与
 * 注入脚本。不依赖 Electron，单测直接驱动；窗口、Session 与 CDP 调用在 executor.ts。
 */
import {
  HTML_RENDER_LIMITS,
  HTML_RENDER_SCHEME,
  type HtmlConsoleMessage,
  type HtmlMeasureRequest,
  type HtmlPreviewRequest,
  type HtmlPreviewResult,
  type HtmlRenderThemeWire
} from '../../../protocol'
import { HTML_RENDER_CONTENT_HEIGHT_EXPRESSION } from '../../../shared/html-render/bootstrap'

/** 回执里错误说明的上限（与 Host 侧回执合同的 error 长度一致）。 */
const ERROR_UNITS = 2000

export interface HtmlRenderJob {
  requestId: string
  html: string
  theme: HtmlRenderThemeWire
}
export interface HtmlPreviewJob extends HtmlRenderJob { width: number; offsetY: number }
export interface HtmlMeasureJob extends HtmlRenderJob { widths: number[] }

/** Host 入口已核过形状（host/manager.ts）；这里只把值夹进预算，执行器不消费范围外的数。 */
const within = (value: number, fallback: number): number =>
  Number.isFinite(value) ? Math.min(HTML_RENDER_LIMITS.maxWidth, Math.max(HTML_RENDER_LIMITS.minWidth, Math.trunc(value))) : fallback

export function readHtmlPreviewJob(request: HtmlPreviewRequest): HtmlPreviewJob {
  return {
    requestId: request.requestId, html: request.html, theme: request.theme,
    width: within(request.width, HTML_RENDER_LIMITS.defaultWidth),
    offsetY: Number.isFinite(request.offsetY) ? Math.max(0, Math.trunc(request.offsetY)) : 0
  }
}

const MAX_WIDTHS = 24

/** 宽度去重升序，至多 24 个（Host 回执合同的条数上限；超出时按请求顺序取前 24 个，不偏袒某一端）。 */
export function readHtmlMeasureJob(request: HtmlMeasureRequest): HtmlMeasureJob {
  const unique = [...new Set(request.widths.map((width) => within(width, HTML_RENDER_LIMITS.defaultWidth)))]
  return { requestId: request.requestId, html: request.html, theme: request.theme, widths: unique.slice(0, MAX_WIDTHS).sort((left, right) => left - right) }
}

export interface HtmlRenderRequestFacts { url: string; resourceType: string }

const INLINE_TYPES = new Set(['image', 'media', 'font'])
const FONT_PATH = /^\/font\/[a-z0-9-]{1,40}$/
const IMAGE_PATH = /^\/image\/\d{1,6}$/

/**
 * 执行器网络层的放行规则：页面只能取本执行器仍然有效的 grant 页面、清单字体与登记图片；data: 与 blob:
 * 只在页面 CSP 已放行的资源类型上通过（它们不出网）。其余一律取消——外部地址、WebSocket、ping/beacon、
 * 嵌套文档、别的 grant 都在这里断掉。ICE 套接字不经过网络层，由 Session 策略与构造器删除另行约束。
 */
export function htmlRenderRequestAllowed(
  request: HtmlRenderRequestFacts,
  live: { page: (url: string) => boolean; grant: (url: string) => boolean }
): boolean {
  if (INLINE_TYPES.has(request.resourceType) && /^(?:data|blob):/.test(request.url)) return true
  // 主文档请求带着主题片段：比对与判定都只看片段之前的部分
  const url = request.url.split('#')[0] ?? ''
  if (!url.startsWith(`${HTML_RENDER_SCHEME}://`) || !live.grant(url)) return false
  const pathname = new URL(url).pathname
  if (request.resourceType === 'mainFrame') return live.page(url)
  if (request.resourceType === 'font') return FONT_PATH.test(pathname)
  return request.resourceType === 'image' && IMAGE_PATH.test(pathname)
}

/** 控制台单条上限：不把代理对从中间切开——半个 emoji 序列化后是孤立的代理项，模型侧的 JSON 解析会拒收。 */
export function clipHtmlRenderConsoleText(text: string): string {
  const max = HTML_RENDER_LIMITS.consoleChars
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max
  return `${text.slice(0, end)}…`
}

export function htmlRenderErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > ERROR_UNITS ? `${text.slice(0, ERROR_UNITS - 1)}…` : text
}

/** 页面地址是临时能力：日志与错误里的 grant 来源前缀去掉，主题片段整段抹掉，再回给模型。 */
export function stripHtmlRenderPageAddress(text: string, origin: string): string {
  // 片段是 URL 编码的 JSON：引号、尖括号、冒号与分号编码后都不会出现，遇到即止（oklch 的括号会出现，不能拿来截止）
  return (origin === '' ? text : text.replaceAll(origin, '')).replace(/#cogent-theme=[^\s"'<>:;]*/g, '')
}

/**
 * 开发态 Electron 给没有 CSP 的预热页（about:blank）打的安全告警：不是页面输出，不占控制台名额；打包后没有这条。
 */
const CONSOLE_NOISE = /^%cElectron Security Warning/

/** 有界控制台：只留前 N 条，超出的计数可见。 */
export class HtmlRenderConsole {
  private readonly messages: HtmlConsoleMessage[] = []
  private dropped = 0
  /** grant 的来源前缀；签发授权后才有 */
  origin = ''

  push(level: string, text: string): void {
    if (CONSOLE_NOISE.test(text)) return
    if (this.messages.length >= HTML_RENDER_LIMITS.consoleMessages) { this.dropped += 1; return }
    this.messages.push({ level: level === 'error' || level === 'warning' ? level : 'log', text: clipHtmlRenderConsoleText(stripHtmlRenderPageAddress(text, this.origin)) })
  }

  report(): Pick<HtmlPreviewResult, 'console' | 'consoleDropped'> {
    return { console: [...this.messages], ...(this.dropped > 0 ? { consoleDropped: this.dropped } : {}) }
  }
}

/** 首次装载的视口高度：内容比它矮时量根元素盒高，比它高时量 scrollHeight（与 bootstrap 上报同一式子）。 */
export const HTML_RENDER_VIEWPORT_HEIGHT = 800
/** 等字体就绪与两帧绘制一轮的上限：帧没来时 settle 回 false，由调用方决定是接着等还是就此继续。 */
export const HTML_RENDER_SETTLE_MS = 2_000
/** 执行器先于 Host 到期收尾：Host 的期限从入队起算且早于这里开始，留出销毁窗口与送达回执的时间。 */
export const HTML_RENDER_REPLY_MARGIN_MS = 400
/**
 * 截图前等页面稳定：隔一段时间连拍两张，一致才算画完（图表库的入场动画、rAF 驱动的绘制）；
 * 循环动画到轮数上限即止。判定用缩略图逐像素比，容许抗锯齿抖动。
 */
export const HTML_RENDER_STABILITY_INTERVAL_MS = 150
export const HTML_RENDER_STABILITY_ROUNDS = 10
export const HTML_RENDER_STABILITY_SAMPLE_WIDTH = 183
export const HTML_RENDER_STABILITY_TOLERANCE = 12
/** 截图视口的物理像素上限（RGBA 约 100 MiB）：capturePage 按显示器缩放出图，缩放大时相应收窄一段的高度。 */
export const HTML_RENDER_MAX_CAPTURE_PIXELS = 26_000_000

/**
 * 新文档之前执行，不受页面 CSP 约束：预览与测量用不到对话框、打印和 WebRTC。沙箱本来不给模态框权限，
 * 这里再盖一层，隐藏窗口里的对话框不会把渲染进程卡在等待上；ICE 套接字不经网络层，构造器先删掉。
 */
export const HTML_RENDER_PRE_DOCUMENT_SCRIPT =
  '(function(){var n=function(){};window.alert=n;window.confirm=n;window.prompt=n;window.print=n;delete window.RTCPeerConnection;delete window.webkitRTCPeerConnection;})()'

/**
 * 字体就绪后等两帧：覆盖首帧之后的迟到排版；不等于任意异步脚本都已稳定（截图另有稳定性等待）。
 * 回 true 表示两帧真的走到，false 表示到了上限帧还没来——量高度可以按排好的版面继续，截图不能。
 */
export const HTML_RENDER_SETTLE_EXPRESSION =
  `new Promise(function(resolve){var done=false,finish=function(frames){if(!done){done=true;resolve(frames)}};setTimeout(function(){finish(false)},${HTML_RENDER_SETTLE_MS});` +
  '(document.fonts?document.fonts.ready:Promise.resolve()).then(function(){requestAnimationFrame(function(){requestAnimationFrame(function(){finish(true)})})},function(){finish(true)})})'

export { HTML_RENDER_CONTENT_HEIGHT_EXPRESSION }
