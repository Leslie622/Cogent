/**
 * 把正文处的主题登记给 Host（对话内 HTML 可视化）：隐藏预览器截图时用同一套变量，模型看到的配色与读者一致。
 * 预览没有宿主背景可透，登记的是压成不透明的那一份。挂在消息列里（内容主题的变量在那里），
 * 与块是否挂载无关——没有页面在对话里时模型照样按当前主题预览。多处同时挂载时登记的是同一份值。
 */
import { useEffect } from 'react'
import { useHtmlRenderThemeRef } from '@/lib/html-render/theme'
import { htmlRenderBridge } from '@/lib/html-render/client'

export function HtmlRenderPreviewTheme() {
  const [ref, projection] = useHtmlRenderThemeRef({ opaque: true })
  const bridge = htmlRenderBridge()
  const theme = projection?.theme

  useEffect(() => {
    // 登记失败只让预览回落到缺省配色，没有读者可见的补救动作，不打断阅读
    if (bridge === undefined || theme === undefined) return
    void bridge.setTheme(theme).catch(() => {})
  }, [bridge, theme])

  return <div ref={ref} aria-hidden="true" className="pointer-events-none absolute size-0 overflow-hidden" />
}
