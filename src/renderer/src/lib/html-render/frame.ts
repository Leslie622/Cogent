/**
 * 可视化页面的挂载顺序与消息处理（对话内 HTML 可视化）：只依赖 DOM，不依赖 React，组件只做编排。
 *
 * 挂载顺序是真壳压测出来的（方案 §12）：地址给早了，文档会抢在宿主完成布局之前执行，视口是 0×0，
 * 图表库按 0 宽初始化后不会自己修正。所以 iframe 先入文档、量出尺寸，再把地址给它；容器暂时没有尺寸
 * （折叠、隐藏分栏）就等 ResizeObserver 报出非零尺寸。
 *
 * 页面是不可信输入：只收这个 frame 的消息，先按预算拦住大消息，再逐字段解析（解析在 shared/html-render/messages.ts）。
 * 页面里的脚本可以循环上报，高度按帧合并并限频；滚动意图与输入通知同样限频，超出的直接丢。
 */
import {
  HTML_RENDER_BRIDGE_MESSAGE_UNITS,
  HTML_RENDER_HEIGHT_REPORTS_PER_SECOND,
  htmlRenderMeasureMessage,
  isHtmlRenderEscape,
  isHtmlRenderInput,
  readHtmlRenderHeight,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
  readHtmlRenderScrollIntent,
  type HtmlRenderLinkRequest
} from '@shared/html-render/messages'

/** 这个 iframe 的页面可能发来的事；高度已按帧合并并限频。 */
export interface HtmlRenderFrameHandlers {
  onHeight?: (height: number) => void
  onOpenLink?: (request: HtmlRenderLinkRequest) => void
  onOpenImage?: (image: number) => void
  onEscape?: () => void
  /** 页面里的滚动意图：-1 向上、1 向下 */
  onScrollIntent?: (direction: -1 | 1) => void
  /** 读者在页面里按了键或按下了鼠标 */
  onInput?: () => void
}

/** 滚动意图与输入通知的限频：够接住触控板的滚轮事件，页面循环发也拖不住宿主。 */
const INPUT_REPORTS_PER_SECOND = 60

/** 强制布局后量到的内容尺寸；iframe 未入文档或祖先 display:none 时是 0×0。 */
const sized = (frame: HTMLIFrameElement): DOMRect => frame.getBoundingClientRect()

/**
 * 把页面地址交给一个已经入文档的 iframe。有尺寸就立刻给；没有就等它有了尺寸再给。
 * 返回取消函数：卸载时调用，之后不再给地址。
 */
export function assignHtmlRenderSource(frame: HTMLIFrameElement, url: string): () => void {
  const box = sized(frame)
  if (box.width > 0 && box.height > 0) {
    frame.src = url
    return () => {}
  }
  if (typeof ResizeObserver !== 'function') {
    // 没有 ResizeObserver（极老的内核）：下一帧再量一次，仍没有尺寸也只能给（总比永远空白好）
    const timer = window.setTimeout(() => { frame.src = url }, 0)
    return () => window.clearTimeout(timer)
  }
  const observer = new ResizeObserver(() => {
    const size = sized(frame)
    if (size.width <= 0 || size.height <= 0) return
    observer.disconnect()
    frame.src = url
  })
  observer.observe(frame)
  return () => observer.disconnect()
}

/**
 * 请页面量一次此刻的内容高度并照常上报。块换宽后用：不在视口里的页面收不到自己的尺寸变化
 * （浏览器节流它的渲染），消息与按需布局照常，所以要由宿主开口。
 */
export function requestHtmlRenderMeasure(frame: HTMLIFrameElement | null): void {
  frame?.contentWindow?.postMessage(htmlRenderMeasureMessage(), '*')
}

/** 按预算拦住大消息：序列化失败（循环引用等）或超出一律不收。 */
function withinBridgeBudget(data: unknown): boolean {
  try {
    return JSON.stringify(data).length <= HTML_RENDER_BRIDGE_MESSAGE_UNITS
  } catch {
    return false
  }
}

/** 滑动窗口限频：这一秒内的名额用完就拒，丢掉的可拒、不拒的另等。 */
function createRateLimiter(perSecond: number): () => boolean {
  let sentAt: number[] = []
  return () => {
    const now = performance.now()
    sentAt = sentAt.filter((at) => now - at < 1000)
    if (sentAt.length >= perSecond) return false
    sentAt.push(now)
    return true
  }
}

/**
 * 高度报告按帧合并并限频：一帧内多次上报只发最后一次，每秒至多 20 次；超出的留到下一拍再发，
 * 最后一次上报一定会送到（丢了就会停在错误的高度）。页面里的脚本可以循环上报，这里是不让它拖住聊天滚动的闸门。
 */
function createHeightReports(onHeight: (height: number) => void): { report: (height: number) => void; cancel: () => void } {
  let pending: number | undefined
  let frame = 0
  let timer = 0
  const allow = createRateLimiter(HTML_RENDER_HEIGHT_REPORTS_PER_SECOND)
  const flush = (): void => {
    // 定时器到点也算结束：不归零的话之后的上报会以为还有一拍在等，再也不排（真壳压测实况：窗口拉宽时
    // 连续重排触发过一次限频，块从此停在旧高度）
    frame = 0
    timer = 0
    if (pending === undefined) return
    if (!allow()) {
      // 这一秒的名额用完了：50ms 后再看，期间的上报只更新待发值
      timer = window.setTimeout(flush, 50)
      return
    }
    const height = pending
    pending = undefined
    onHeight(height)
  }
  return {
    report: (height) => {
      pending = Math.ceil(height)
      if (frame === 0 && timer === 0) frame = requestAnimationFrame(() => flush())
    },
    cancel: () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      if (timer !== 0) window.clearTimeout(timer)
      pending = undefined
    }
  }
}

/** 听这个 frame 的页面消息；返回取消函数。 */
export function listenHtmlRenderFrame(frame: HTMLIFrameElement, handlers: HtmlRenderFrameHandlers): () => void {
  const height = createHeightReports((value) => handlers.onHeight?.(value))
  const allowScroll = createRateLimiter(INPUT_REPORTS_PER_SECOND)
  const allowInput = createRateLimiter(INPUT_REPORTS_PER_SECOND)
  const listener = (event: MessageEvent<unknown>): void => {
    // 来源核对：只认这个 frame 当前文档的窗口（页面被换掉后旧窗口的消息自然作废）
    if (event.source !== frame.contentWindow) return
    const data = event.data
    if (!withinBridgeBudget(data)) return
    const reported = readHtmlRenderHeight(data)
    if (reported !== undefined) {
      height.report(reported)
      return
    }
    const link = readHtmlRenderLinkRequest(data)
    if (link !== undefined) {
      handlers.onOpenLink?.(link)
      return
    }
    const image = readHtmlRenderImageRequest(data)
    if (image !== undefined) {
      handlers.onOpenImage?.(image)
      return
    }
    if (isHtmlRenderEscape(data)) {
      handlers.onEscape?.()
      return
    }
    const direction = readHtmlRenderScrollIntent(data)
    if (direction !== undefined) {
      if (allowScroll()) handlers.onScrollIntent?.(direction)
      return
    }
    if (isHtmlRenderInput(data) && allowInput()) handlers.onInput?.()
  }
  window.addEventListener('message', listener)
  return () => {
    window.removeEventListener('message', listener)
    height.cancel()
  }
}
