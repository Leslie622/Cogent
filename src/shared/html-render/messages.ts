/**
 * 可视化页面与宿主之间的消息桥（对话内 HTML 可视化）。
 *
 * 消息格式与解析移植自 T3 Code 固定提交 33035c322f3 `packages/shared/src/htmlRender.ts:278–337、443–464`
 * （MIT，归因见 licenses/html-render/来源说明.md）。页面 → 宿主有高度、链接、图片序号、Escape、
 * 滚动意图与输入通知六种，宿主 → 页面有主题与请求重量两种；桥消息一律很小，页面给的任何字节都不进宿主。
 */
import { HTML_RENDER_LIMITS } from '../../protocol'
import type { HtmlRenderTheme } from './theme'

/** 页面 → 宿主单条消息的 UTF-16 码元上限与高度报告限频：协议限额在展示端的出口（渲染端不直接引 protocol）。 */
export const HTML_RENDER_BRIDGE_MESSAGE_UNITS = HTML_RENDER_LIMITS.bridgeMessageUnits
export const HTML_RENDER_HEIGHT_REPORTS_PER_SECOND = HTML_RENDER_LIMITS.heightReportsPerSecond

export const HTML_RENDER_MESSAGE = {
  size: 'cogent/size',
  openLink: 'cogent/openLink',
  openImage: 'cogent/openImage',
  escape: 'cogent/escape',
  /** 页面里的滚动意图：帧内的滚轮与翻页键到不了宿主的滚动视口，只报方向 */
  scroll: 'cogent/scroll',
  /** 读者在页面里按了键或按下了鼠标：此后页面长高属于读者自己的操作 */
  input: 'cogent/input',
  theme: 'cogent/theme',
  /** 宿主请页面量一次此刻的内容高度并照常上报（块换宽后） */
  measure: 'cogent/measure'
} as const

function message(data: unknown, method: string): Record<string, unknown> | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const value = data as Record<string, unknown>
  return value.jsonrpc === '2.0' && value.method === method ? value : undefined
}

/** 页面上报的内容高度（CSS px）；NaN、Infinity、零与负数一律不收。 */
export function readHtmlRenderHeight(data: unknown): number | undefined {
  const params = message(data, HTML_RENDER_MESSAGE.size)?.params
  if (typeof params !== 'object' || params === null) return undefined
  const height = (params as { height?: unknown }).height
  return typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : undefined
}

export interface HtmlRenderLinkRequest {
  id: string | number
  url: string
  metaKey: boolean
  ctrlKey: boolean
}

/** 页面请求打开的外部链接：只收没有空白与控制字符的 http(s) 绝对地址。 */
export function readHtmlRenderLinkRequest(data: unknown): HtmlRenderLinkRequest | undefined {
  const value = message(data, HTML_RENDER_MESSAGE.openLink)
  const params = value?.params
  if (value === undefined || params === undefined || typeof params !== 'object' || params === null) return undefined
  if (typeof value.id !== 'string' && typeof value.id !== 'number') return undefined
  const { url, metaKey, ctrlKey } = params as Record<string, unknown>
  if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\/[^\s\u0000-\u001f\u007f]+$/i.test(url)) return undefined
  return { id: value.id, url, metaKey: metaKey === true, ctrlKey: ctrlKey === true }
}

/** 页面请求放大的图片序号：Host 内嵌时登记的 data-cogent-image，越界与畸形一律不收。 */
export function readHtmlRenderImageRequest(data: unknown): number | undefined {
  const params = message(data, HTML_RENDER_MESSAGE.openImage)?.params
  if (typeof params !== 'object' || params === null) return undefined
  const image = (params as { image?: unknown }).image
  return typeof image === 'number' && Number.isInteger(image) && image >= 0 && image <= 9999 ? image : undefined
}

export function isHtmlRenderEscape(data: unknown): boolean {
  return message(data, HTML_RENDER_MESSAGE.escape) !== undefined
}

/** 滚动意图：-1 向上（读者在往回翻）、1 向下；其余一律不收。 */
export function readHtmlRenderScrollIntent(data: unknown): -1 | 1 | undefined {
  const params = message(data, HTML_RENDER_MESSAGE.scroll)?.params
  if (typeof params !== 'object' || params === null) return undefined
  const dy = (params as { dy?: unknown }).dy
  return dy === -1 ? -1 : dy === 1 ? 1 : undefined
}

export function isHtmlRenderInput(data: unknown): boolean {
  return message(data, HTML_RENDER_MESSAGE.input) !== undefined
}

/**
 * 宿主 → 页面的重量请求。不在视口里的页面收不到自己的尺寸变化（浏览器节流它的渲染，ResizeObserver 不派发），
 * 但消息与按需布局照常：块换宽后由宿主请它重量，帧高才会跟着新宽度。
 */
export function htmlRenderMeasureMessage(): { jsonrpc: '2.0'; method: typeof HTML_RENDER_MESSAGE.measure } {
  return { jsonrpc: '2.0', method: HTML_RENDER_MESSAGE.measure }
}

/** 宿主 → 页面的主题消息；渲染端用 window.parent 之外的来源校验后的 iframe contentWindow 发送。 */
export function htmlRenderThemeMessage(theme: HtmlRenderTheme): { jsonrpc: '2.0'; method: typeof HTML_RENDER_MESSAGE.theme; params: HtmlRenderTheme } {
  return { jsonrpc: '2.0', method: HTML_RENDER_MESSAGE.theme, params: { appearance: theme.appearance, variables: { ...theme.variables } } }
}
