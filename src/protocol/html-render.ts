/**
 * 对话内 HTML 可视化契约（docs/计划/对话内HTML可视化实现.md）：`html_preview` / `html_render`
 * 两个宿主工具、持久引用与桌面展示授权的最小 wire 形状。
 *
 * 分层：引用是随工具结果持久化的小字段，**不是读取能力**——Host 读取时另核查看会话的归属（快照所在会话树的根，或转录里
 * 确有该引用的会话）、持久引用与当前调用者，Main 再签临时展示授权。页面字节与预览大字节只走受信 stdio；普通会话事件最多
 * 带引用。`htmlRenders.*` 与 `html.preview.result` 全部仅壳内（不进 renderer 通用代理、不进 HTTP/WS）。
 */

import { MCP_APPS_SANDBOX_SCHEME } from './mcp-apps'

export const HTML_PREVIEW_TOOL_NAME = 'html_preview'
export const HTML_RENDER_TOOL_NAME = 'html_render'

/** 展示与预览共用的特权 scheme：只提供本次授权的页面、登记图片与受控字体。 */
export const HTML_RENDER_SCHEME = 'cogent-html'
/** IM3 宿主在 ready 前注册的沙箱协议。按域名后缀区分可视化授权与 MCP Apps。 */
export const HTML_RENDER_PLUGIN_SCHEME = MCP_APPS_SANDBOX_SCHEME
export const HTML_RENDER_PLUGIN_DOMAIN = 'html-render'

/** 首发预算；所有边界消费同一份常量，实机证据可支持调整。 */
export const HTML_RENDER_LIMITS = {
  /** 内联 HTML 的 UTF-16 码元上限（与 T3 的 Schema 长度口径一致，不是码点） */
  inlineUnits: 512_000,
  /** 源文件读取上限（UTF-8 字节） */
  sourceBytes: 4 * 1024 ** 2,
  titleUnits: 200,
  imageBytes: 8 * 1024 ** 2,
  libraryBytes: 4 * 1024 ** 2,
  /** 含内联库、嵌入图片、字体与 bootstrap 的成品页面总字节 */
  pageBytes: 16 * 1024 ** 2,
  minWidth: 240,
  maxWidth: 1600,
  defaultWidth: 728,
  /** 每段截图高度（CSS px）与 PNG 上限 */
  captureHeight: 4000,
  pngBytes: 8 * 1024 ** 2,
  previews: 2,
  previewTimeoutMs: 20_000,
  consoleMessages: 20,
  consoleChars: 500,
  /** 初始高度提示 80–2000；实时适配 80–20000，超限在块内滚动 */
  minHint: 80,
  maxHint: 2000,
  defaultHint: 480,
  maxFitHeight: 20_000,
  measureWidths: [320, 375, 430, 520, 640, 728, 860, 1000, 1144],
  measureTimeoutMs: 6_000,
  measureConcurrency: 3,
  /** 页面 → 宿主单条消息上限（UTF-16 码元）与高度报告限频 */
  bridgeMessageUnits: 32 * 1024,
  heightReportsPerSecond: 20,
  /** HTML 域每根会话树的持久空间上限，计入全部子会话 */
  sessionBytes: 1024 ** 3
} as const

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const SHA256 = /^[a-f0-9]{64}$/
const MAX_MEASURED_HEIGHTS = 24

/** 持久引用：Host 签发，随 `html_render` 的成功工具结果进入转录；不含路径、授权或页面字节。 */
export interface HtmlRenderReference {
  version: 1
  /** Host 生成的随机 ID，不包含路径与会话身份 */
  renderId: string
  title: string
  /** 持久页面字节的 SHA-256 */
  sha256: string
  /** 初始几何提示（CSS px，80–2000） */
  height: number
  /** 调用内多宽测量的 [宽, 高]（宽升序）；是初值，不是视觉检查证据 */
  heights?: Array<[number, number]>
}

function measuredHeight(value: number): number {
  return Math.min(HTML_RENDER_LIMITS.maxHint, Math.max(HTML_RENDER_LIMITS.minHint, Math.round(value)))
}

function readHeights(value: unknown): Array<[number, number]> | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEASURED_HEIGHTS) return undefined
  const heights: Array<[number, number]> = []
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || !Number.isInteger(entry[0]) || (entry[0] as number) < 1 || (entry[0] as number) > 10_000) return undefined
    if (typeof entry[1] !== 'number' || !Number.isFinite(entry[1])) return undefined
    heights.push([entry[0] as number, measuredHeight(entry[1])])
  }
  return heights.sort((left, right) => left[0] - right[0])
}

/**
 * 引用的边界读法：转录与事件都是不可信输入，形状不符一律不当引用（不修补、不兜底成空引用）。
 * 只认 `html_render` 的结果；模型或 MCP 工具输出同名 JSON 拿不到展示资格（调用方按工具名把关）。
 */
export function readHtmlRenderReference(value: unknown): HtmlRenderReference | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== 1 || typeof record.renderId !== 'string' || !ID.test(record.renderId)) return undefined
  if (typeof record.sha256 !== 'string' || !SHA256.test(record.sha256)) return undefined
  if (typeof record.height !== 'number' || !Number.isFinite(record.height)) return undefined
  if (typeof record.title !== 'string' || record.title.length > HTML_RENDER_LIMITS.titleUnits) return undefined
  const heights = readHeights(record.heights)
  return {
    version: 1,
    renderId: record.renderId,
    title: record.title.trim() || 'HTML',
    sha256: record.sha256,
    height: measuredHeight(record.height),
    ...(heights === undefined ? {} : { heights })
  }
}

/** 从 `html_render` 的工具结果 details 取引用；其他工具名的结果即使带同名字段也不取。 */
export function htmlRenderOf(toolName: string | undefined, details: unknown): HtmlRenderReference | undefined {
  if (toolName !== HTML_RENDER_TOOL_NAME || typeof details !== 'object' || details === null) return undefined
  return readHtmlRenderReference((details as { htmlRender?: unknown }).htmlRender)
}

export interface HtmlConsoleMessage { level: 'log' | 'info' | 'warning' | 'error'; text: string }

/** 主题的 wire 形状：变量按名字传；各端用 shared/html-render 的读法核对后才交给页面。 */
export interface HtmlRenderThemeWire {
  appearance: 'light' | 'dark'
  variables: Record<string, string>
}

/** Host → Main 的预览请求（事件）：页面是 Host 冻结后的自包含字节，Main 不读磁盘路径。 */
export interface HtmlPreviewRequest {
  requestId: string
  html: string
  /** 页面首次绘制用的主题（经 URL 片段交给页面） */
  theme: HtmlRenderThemeWire
  /** CSS px，240–1600 */
  width: number
  /** 截图起点（长页分段），CSS px */
  offsetY: number
}

/** Main → Host 的预览回执（方法 `html.preview.result`）：失败只带 error。 */
export interface HtmlPreviewResult {
  requestId: string
  pngBase64?: string
  width?: number
  contentHeight?: number
  capturedTop?: number
  capturedHeight?: number
  console?: HtmlConsoleMessage[]
  /** 超出条数上限而未带回的控制台消息数（截断可见） */
  consoleDropped?: number
  error?: string
}

/**
 * Host → Main 的多宽测量请求（事件）：同一份冻结页面在各宽度下各重新加载一次，只回内容高度。
 * 与 T3 同款在 `html_render` 调用内完成，结果随引用一次提交；失败只丢 `heights`。
 */
export interface HtmlMeasureRequest {
  requestId: string
  html: string
  theme: HtmlRenderThemeWire
  /** CSS px，升序 */
  widths: number[]
}

/** Main → Host 的测量回执（方法 `html.measure.result`）：未测到的宽度不出现。 */
export interface HtmlMeasureResult {
  requestId: string
  heights: Array<[number, number]>
  error?: string
}

/** Main 申请展示租约：windowId/docGen 由 Main 自己取，renderer 自报的会话只是查询键。 */
export interface HtmlRenderAcquireParams {
  windowId: number
  docGen: number
  /** 查看会话：页面所在会话树的根会话（子会话的页面也按它查看），或转录里实际继承该引用的分叉会话 */
  sessionId: string
  renderId: string
}

/** Host 核过引用后签发的查看租约；页面字节即持久成品，展示、查看源码与另存都用这一份。 */
export interface HtmlRenderLease {
  leaseId: string
  renderId: string
  title: string
  sha256: string
  height: number
  heights?: Array<[number, number]>
  html: string
  /** Host 登记过的内嵌图片（页内 `data-cogent-image` 序号与此处下标对应） */
  images: Array<{ mime: string }>
}

export interface HtmlRenderMethods {
  'htmlRenders.acquire': { params: HtmlRenderAcquireParams; result: HtmlRenderLease }
  'htmlRenders.release': { params: { leaseId: string }; result: { ok: true } }
  /** 文档代次结束（重载、崩溃、关闭）：撤销该窗口该文档持有的全部租约，迟到的释放不认领新一代 */
  'htmlRenders.releaseDocument': { params: { windowId: number; docGen: number }; result: { released: number } }
  /** 桌面查看器登记当前主题（含用户字体覆盖）：预览与测量按同一主题出图 */
  'htmlRenders.setTheme': { params: HtmlRenderThemeWire; result: { ok: true } }
  'html.preview.result': { params: HtmlPreviewResult; result: { accepted: boolean } }
  'html.measure.result': { params: HtmlMeasureResult; result: { accepted: boolean } }
}

export interface HtmlRenderEvents {
  'html.preview.request': HtmlPreviewRequest
  'html.preview.cancel': { requestId: string }
  'html.measure.request': HtmlMeasureRequest
  'html.measure.cancel': { requestId: string }
}

/** Host → Main 的控制事件（私有 stdio）：Main 的隐藏执行器据此派发。 */
export type HtmlRenderControlEvent = { [M in keyof HtmlRenderEvents]: { method: M; params: HtmlRenderEvents[M] } }[keyof HtmlRenderEvents]
