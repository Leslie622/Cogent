/**
 * 一个可视化页面实例（对话内 HTML 可视化）：对话内的块与全屏各挂一个，装的是同一份冻结页面的同一地址。
 *
 * 挂载顺序、消息来源核对与限频在 lib/html-render/frame.ts，这里只做编排：节点入文档、量出尺寸之后再给地址；
 * 主题变化经消息投递（不重载）；页面发来的几件事转给持有者。页面是不可信内容：iframe 只有 allow-scripts，
 * 没有同源、Node、preload，也没有表单提交、弹窗与下载。
 *
 * iframe 元素的 color-scheme 是应用明暗，必须与页面主题一致。展示实例的页面根写的是 light dark（bootstrap.ts），取用明暗跟着
 * 这个元素走：页面根的取用明暗与这里不一致时，浏览器会在页面画布下铺一层页面根那一侧的不透明底色（暗色是 #121212），
 * 页面根的计算样式仍是透明，却透不出宿主的背景（Electron 40 真壳像素实况）。跟着走，两边才永远对得上。
 */
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { HtmlRenderTheme } from '@shared/html-render/theme'
import { htmlRenderThemeMessage } from '@shared/html-render/messages'
import type { HtmlRenderView } from '@shared/ipc'
import { assignHtmlRenderSource, listenHtmlRenderFrame, type HtmlRenderFrameHandlers } from '@/lib/html-render/frame'

export interface HtmlRenderPageProps {
  view: HtmlRenderView
  /** 申请这份展示授权时写进地址的主题；此后的主题变化经消息投递 */
  initialTheme: HtmlRenderTheme
  theme: HtmlRenderTheme
  /** 稳定引用：内部用 ref 读最新状态，换了引用页面就重挂 */
  handlers: HtmlRenderFrameHandlers
  title: string
  /** 装载后把焦点交给页面（全屏） */
  autoFocus?: boolean
  className?: string
  /** 页面节点同步给持有者（块换宽时要请页面重量） */
  frameRef?: RefObject<HTMLIFrameElement | null>
}

export function HtmlRenderPage({ view, initialTheme, theme, handlers, title, autoFocus = false, className, frameRef }: HtmlRenderPageProps) {
  const frame = useRef<HTMLIFrameElement | null>(null)
  const detach = useRef<(() => void) | null>(null)
  // 回调 ref 在节点入文档的那一刻调用：先听消息，再量尺寸、给地址
  const attach = useCallback((node: HTMLIFrameElement | null) => {
    detach.current?.()
    detach.current = null
    frame.current = node
    if (frameRef !== undefined) frameRef.current = node
    if (node === null) return
    const stop = listenHtmlRenderFrame(node, handlers)
    const cancelAssign = assignHtmlRenderSource(node, view.url)
    detach.current = () => {
      cancelAssign()
      stop()
    }
  }, [view.url, handlers, frameRef])

  const deliver = useCallback((value: HtmlRenderTheme) => {
    frame.current?.contentWindow?.postMessage(htmlRenderThemeMessage(value), '*')
  }, [])

  // 主题变化不重载页面：只投递变量
  useLayoutEffect(() => {
    deliver(theme)
  }, [theme, deliver])

  const appearance = theme.appearance

  return (
    <iframe
      ref={attach}
      sandbox="allow-scripts"
      title={title}
      allow=""
      referrerPolicy="no-referrer"
      className={className}
      style={{ colorScheme: appearance }}
      onLoad={(event) => {
        // 页面开始装载到桥就绪之间换过主题，那一条消息落空了：装载完成后补投
        if (theme !== initialTheme) deliver(theme)
        if (autoFocus) event.currentTarget.focus({ preventScroll: true })
      }}
    />
  )
}
