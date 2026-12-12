/**
 * 图片放大（对话内 HTML 可视化）：页面里 Host 登记过的图片（发布时内嵌的本地图片）放大查看。
 * 地址是这个展示授权下的受控资源，取的是原字节；页面自己画的 data: 图片不经这条通道。
 * 缺省适应窗口，可放大到 8 倍、缩小到 5%；图片比窗口大时区域内滚动。
 */
import { useLayoutEffect, useState } from 'react'
import { Minus, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'

const ZOOM_MIN = 0.05
const ZOOM_MAX = 8
const ZOOM_STEP = 1.5
/** 滚动区的内边距与留白：适应窗口时图片四周不贴边 */
const VIEWPORT_PADDING = 48

const clamp = (value: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value))

export function HtmlRenderImageDialog({ src, onClose }: { src: string; onClose: () => void }) {
  const [natural, setNatural] = useState<{ width: number; height: number }>()
  const [area, setArea] = useState<{ width: number; height: number }>()
  const [level, setLevel] = useState<number>()
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    if (scroller === null) return
    const measure = (): void => setArea({ width: scroller.clientWidth, height: scroller.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [scroller])

  // level 留空表示「适应窗口」：按图片与窗口的实际尺寸算，两者任一变化都跟着变
  const fit = natural !== undefined && area !== undefined
    ? Math.min(1, (area.width - VIEWPORT_PADDING) / natural.width, (area.height - VIEWPORT_PADDING) / natural.height)
    : 1
  const zoom = clamp(level ?? fit)
  const step = (factor: number): void => setLevel(clamp(zoom * factor))

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent showCloseButton={false} className="flex h-[min(92vh,1040px)] w-[min(94vw,1400px)] flex-col gap-0 p-0 sm:max-w-none">
        <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-2">
          <DialogTitle className="min-w-0 flex-1 text-sm">图片</DialogTitle>
          <div className="flex items-center gap-1">
            <Hint tip="缩小">
              <Button variant="ghost" size="icon-xs" aria-label="缩小" disabled={zoom <= ZOOM_MIN} onClick={() => step(1 / ZOOM_STEP)}>
                <Minus />
              </Button>
            </Hint>
            <Hint tip="恢复适应窗口">
              <Button variant="ghost" size="sm" aria-label={`缩放 ${Math.round(zoom * 100)}%，恢复适应窗口`} onClick={() => setLevel(undefined)}>
                {Math.round(zoom * 100)}%
              </Button>
            </Hint>
            <Hint tip="放大">
              <Button variant="ghost" size="icon-xs" aria-label="放大" disabled={zoom >= ZOOM_MAX} onClick={() => step(ZOOM_STEP)}>
                <Plus />
              </Button>
            </Hint>
            <Hint tip="原始大小">
              <Button variant="ghost" size="sm" onClick={() => setLevel(1)}>原始大小</Button>
            </Hint>
          </div>
          <DialogClose render={<Button variant="ghost" size="icon-sm" aria-label="关闭图片" />}>
            <X />
            <span className="sr-only">关闭</span>
          </DialogClose>
        </DialogHeader>
        {/* auto 外边距：图片比窗口小时居中，比窗口大时贴起点、只在末端溢出，滚动才够得到左上角 */}
        <div ref={setScroller} className="flex min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/30 p-4">
          <img
            src={src}
            alt="放大的图片"
            draggable={false}
            onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
            className="m-auto max-w-none select-none"
            style={natural === undefined ? undefined : { width: natural.width * zoom, height: natural.height * zoom }}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}
