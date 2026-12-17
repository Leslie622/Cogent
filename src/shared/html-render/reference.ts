/**
 * 可视化块的初始高度与导出文件名（对话内 HTML 可视化）。
 *
 * 移植自 T3 Code 固定提交 33035c322f3 `packages/shared/src/htmlRender.ts:10–135`（MIT，
 * 归因见 licenses/html-render/来源说明.md）。页面比帧高出几像素就会在帧内滚动并抢走读者的滚动，
 * 所以帧贴合页面：页面上报了实时高度就用实时高度（客户端字体常把页面排得比测量值高），
 * 否则按调用内测量的多宽初值取最近档，最后回落到工具给的提示值。
 */
import { HTML_RENDER_LIMITS, type HtmlRenderReference } from '../../protocol'

/** 正文列宽度（CSS px），也是预览与测量的缺省宽度 */
export const HTML_RENDER_COLUMN_WIDTH = HTML_RENDER_LIMITS.defaultWidth

export const clampHtmlRenderHeight = (height: number): number =>
  Math.min(HTML_RENDER_LIMITS.maxHint, Math.max(HTML_RENDER_LIMITS.minHint, Math.round(height)))

type Measured = NonNullable<HtmlRenderReference['heights']>

/** 断点两侧的测量取较高者：断点可能选中任一侧的高度。 */
export function measuredHeight(heights: Measured, width: number): number {
  const above = heights.findIndex(([measuredWidth]) => measuredWidth >= width)
  if (above === -1) return heights[heights.length - 1][1]
  const low = heights[above][0] === width ? above : Math.max(0, above - 1)
  return Math.max(heights[low][1], heights[above][1])
}

/**
 * 帧高：实时高度优先（夹在 80–20000，超过上限转帧内滚动）；没有实时高度时用测量初值——
 * 工具提示值小于列宽处的测量，说明模型有意给一个更矮的帧，此时以提示值为上限，其余按测量取。
 */
export function htmlRenderFrameHeight(reference: HtmlRenderReference, width: number, contentHeight?: number): number {
  if (contentHeight !== undefined && Number.isFinite(contentHeight)) {
    return Math.min(HTML_RENDER_LIMITS.maxFitHeight, Math.max(HTML_RENDER_LIMITS.minHint, Math.ceil(contentHeight)))
  }
  const heights = reference.heights
  if (heights === undefined || heights.length === 0) return clampHtmlRenderHeight(reference.height)
  const cap = measuredHeight(heights, HTML_RENDER_COLUMN_WIDTH) > reference.height ? reference.height : HTML_RENDER_LIMITS.maxHint
  return clampHtmlRenderHeight(Math.min(cap, measuredHeight(heights, width)))
}

/** 另存为 HTML 时的文件名：去掉平台非法字符与控制符，不留半个代理对。 */
export function htmlRenderFileName(title: string): string {
  const name = title
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/\p{Surrogate}$/u, '')
    .trim()
  return `${name || 'Page'}.html`
}
