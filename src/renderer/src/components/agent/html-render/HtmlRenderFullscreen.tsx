/**
 * 全屏查看（对话内 HTML 可视化）：同一份冻结快照的独立实例，装在弹窗里；关闭即卸载，对话内的那个实例不动。
 * 不复制页面此刻的表单与画布状态。缩放用 CSS zoom：页面按「弹窗宽度 ÷ 缩放」重新排版，帧高贴合内容，
 * 只有弹窗滚动。页面根同样不铺底色，透出弹窗的表面，所以主题从全屏容器处投影（背景取弹窗表面色）。
 * 打开时焦点进弹窗、关闭时回到触发它的按钮（Base UI 还原焦点不带滚动），消息流的滚动位置与吸底状态都不受影响。
 * 读者在全屏页面里按 Esc 时按键到不了对话文档（帧是另一个文档）：页面经桥转来，由这里关闭。
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Minus, Plus, X } from 'lucide-react'
import type { HtmlRenderReference } from '@/env.d'
import type { HtmlRenderTheme } from '@shared/html-render/theme'
import { HTML_RENDER_COLUMN_WIDTH, htmlRenderFrameHeight } from '@shared/html-render/reference'
import type { HtmlRenderView } from '@shared/ipc'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useHtmlRenderTheme } from '@/lib/html-render/theme'
import type { HtmlRenderFrameHandlers } from '@/lib/html-render/frame'
import { useContentTheme } from '@/lib/theme/content-theme'
import { HtmlRenderPage } from './HtmlRenderPage'
import { HtmlRenderSaveButton } from './HtmlRenderSaveButton'
import { HtmlRenderSourceButton } from './HtmlRenderSourceDialog'

const ZOOM_MIN = 0.5
const ZOOM_MAX = 2
const ZOOM_STEP = 0.25

export function HtmlRenderFullscreen({ view, initialTheme, reference, onOpenLink, onOpenImage, onClose }: {
  view: HtmlRenderView
  initialTheme: HtmlRenderTheme
  reference: HtmlRenderReference
  onOpenLink?: HtmlRenderFrameHandlers['onOpenLink']
  onOpenImage?: HtmlRenderFrameHandlers['onOpenImage']
  onClose: () => void
}) {
  const [zoom, setZoom] = useState(1)
  const [contentHeight, setContentHeight] = useState<number>()
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const [measured, setMeasured] = useState<number>(HTML_RENDER_COLUMN_WIDTH)
  // 内容主题的变量挂在消息列上，弹窗在消息列之外：按同一份挂到全屏容器，页面主题从这里投影
  const content = useContentTheme()
  const projection = useHtmlRenderTheme(scroller, { backdrop: '--popover' })

  useLayoutEffect(() => {
    if (scroller === null) return
    const measure = (): void => setMeasured(scroller.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [scroller])

  // 缩放把页面的排版宽度除以 zoom：每一档都排满弹窗，帧高贴合该宽度下的内容
  const height = htmlRenderFrameHeight(reference, measured / zoom, contentHeight)
  // 页面的处理器必须是稳定引用（换了引用页面就重挂）：关闭/外链/看图回调经 ref 读最新值
  const latest = useRef({ onClose, onOpenLink, onOpenImage })
  useLayoutEffect(() => {
    latest.current = { onClose, onOpenLink, onOpenImage }
  })
  const handlers = useMemo<HtmlRenderFrameHandlers>(() => ({
    onHeight: setContentHeight,
    onEscape: () => latest.current.onClose(),
    onOpenLink: (request) => latest.current.onOpenLink?.(request),
    onOpenImage: (index) => latest.current.onOpenImage?.(index),
  }), [])
  const theme = projection?.theme

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent showCloseButton={false} scrollFade={false} className="flex h-[min(92vh,1080px)] w-[min(94vw,1240px)] flex-col gap-0 p-0 sm:max-w-none">
        <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-2">
          <DialogTitle className="min-w-0 flex-1 truncate text-sm">{reference.title}</DialogTitle>
          <div className="flex items-center gap-1">
            <Hint tip="缩小">
              <Button variant="ghost" size="icon-xs" aria-label="缩小" disabled={zoom <= ZOOM_MIN} onClick={() => setZoom((value) => Math.max(ZOOM_MIN, value - ZOOM_STEP))}>
                <Minus />
              </Button>
            </Hint>
            <Hint tip="恢复 100%">
              <Button variant="ghost" size="sm" aria-label={`缩放 ${Math.round(zoom * 100)}%，恢复 100%`} onClick={() => setZoom(1)}>
                {Math.round(zoom * 100)}%
              </Button>
            </Hint>
            <Hint tip="放大">
              <Button variant="ghost" size="icon-xs" aria-label="放大" disabled={zoom >= ZOOM_MAX} onClick={() => setZoom((value) => Math.min(ZOOM_MAX, value + ZOOM_STEP))}>
                <Plus />
              </Button>
            </Hint>
          </div>
          <HtmlRenderSourceButton leaseId={view.leaseId} title={reference.title} />
          <HtmlRenderSaveButton leaseId={view.leaseId} />
          <DialogClose render={<Button variant="ghost" size="icon-sm" aria-label="关闭全屏" />}>
            <X />
            <span className="sr-only">关闭</span>
          </DialogClose>
        </DialogHeader>
        {/* 滚动条槽位常留：页面比弹窗高时滚动条出现，排版宽度不再跟着变一次 */}
        <div ref={setScroller} {...content} className="scrollbar-gutter-stable flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
          {theme !== undefined && (
            <div className="w-full shrink-0" style={{ zoom, height }}>
              <HtmlRenderPage
                view={view}
                initialTheme={initialTheme}
                theme={theme}
                handlers={handlers}
                title={reference.title}
                autoFocus
                className="block size-full"
              />
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
