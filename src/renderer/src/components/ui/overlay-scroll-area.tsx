/**
 * 浮层滚动条区域：原生滚动条隐藏（不占布局宽），滑块叠在内容右缘；长度按 scrollHeight
 * 取比例，可拖拽。用于设置侧栏这类「仍会溢出、要滚动提示和可抓滑块，但不要它占位」的列表。
 *
 * 与 `[scrollbar-width:none]`（tabs / breadcrumb / ModelsSection 的做法）的区别：那是
 * 「不要滚动条」。全局经典条做不到不占位：Chromium 的 webkit 定制条一定参与布局
 * （透明 ≠ overlay，见 globals.css 全局滚动条段）。
 *
 * 滑块位置为什么不用 CSS animation-timeline: scroll()：lib/scroll-fade.ts 头注的实测
 * （scrollTop 被钳回后动画不重算）同样适用，且滑块长度无法从 scrollHeight 取比例。
 * 这里用 ResizeObserver 视口 + 直接子元素（列表过滤后高度变化）+ scroll 监听同步。
 *
 * 显隐沿用全局 data-scrolling（hooks/use-scrollbar-auto-hide：滚动时挂、静默 600ms 摘），
 * 规则在 globals.css「浮层滚动条」段：静止时透明且不可抓（移入不显形），滚动中显形、
 * 可拖拽。悬停保活：显形时移入挂 data-hover，data-scrolling 被摘也不消失，移出后延时
 * SCROLLBAR_HIDE_DELAY_MS 再摘；抓住后到松手前挂 data-dragging 保活，避免停手 600ms 后
 * 标记被摘、拖拽中断。与经典条「默认隐藏时仍可直接抓取」有意不同（2026-12-02 用户要求）。
 */
import {
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { cn } from 'cn'
import { SCROLLBAR_HIDE_DELAY_MS } from '@/hooks/use-scrollbar-auto-hide'

type OverlayScrollAreaProps = Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
  /** 滚动视口（真正的滚动容器）的类：scroll-fade-* 与内边距放这里 */
  viewportClassName?: string
  children?: ReactNode
}

/** 滑块最短长度，与原生条一致，避免长列表里滑块缩成一条线抓不住 */
const MIN_THUMB_PX = 24

export function OverlayScrollArea({
  className,
  viewportClassName,
  children,
  ...props
}: OverlayScrollAreaProps) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ pointerId: number; startY: number; startScrollTop: number } | null>(
    null
  )
  const hideTimerRef = useRef(0)

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const thumb = thumbRef.current
    if (!viewport || !thumb) return

    const update = () => {
      const { scrollHeight, clientHeight: track, scrollTop } = viewport
      const overflows = scrollHeight > track + 1
      thumb.hidden = !overflows
      if (!overflows) {
        // 不再溢出时消掉悬停态，否则下次溢出滑块会带着旧标记一直显形
        thumb.toggleAttribute('data-hover', false)
        return
      }
      const height = Math.max(MIN_THUMB_PX, Math.round((track * track) / scrollHeight))
      const maxOffset = track - height
      const offset = maxOffset > 0 ? (scrollTop / (scrollHeight - track)) * maxOffset : 0
      thumb.style.height = `${height}px`
      thumb.style.transform = `translateY(${offset}px)`
    }

    // jsdom 无 ResizeObserver：没有布局尺寸也就不会溢出，只保留 scroll 同步。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    const observeChildren = () => {
      for (const child of viewport.children) if (child instanceof HTMLElement) observer?.observe(child)
    }
    observer?.observe(viewport)
    observeChildren()
    const mutations = new MutationObserver(() => {
      observeChildren()
      update()
    })
    mutations.observe(viewport, { childList: true })
    viewport.addEventListener('scroll', update, { passive: true })
    // ResizeObserver 在 observe() 后会在浏览器首次自然布局后、绘制前触发回调；
    // 跳过挂载当帧同步读 scrollHeight，避免在弹窗首开 commit 里强迫整棵新树同步回流。
    if (observer === null) update()

    return () => {
      observer?.disconnect()
      mutations.disconnect()
      viewport.removeEventListener('scroll', update)
      window.clearTimeout(hideTimerRef.current)
    }
  }, [])

  const onThumbPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current
    if (!viewport || e.button !== 0) return
    // 阻止拖拽时顺带选中文本
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    e.currentTarget.toggleAttribute('data-dragging', true)
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startScrollTop: viewport.scrollTop }
  }
  const onThumbPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current
    const thumb = thumbRef.current
    const drag = dragRef.current
    if (!viewport || !thumb || !drag || drag.pointerId !== e.pointerId) return
    const track = viewport.clientHeight
    const maxOffset = track - thumb.offsetHeight
    if (maxOffset <= 0) return
    viewport.scrollTop =
      drag.startScrollTop + ((e.clientY - drag.startY) / maxOffset) * (viewport.scrollHeight - track)
  }
  // 捕获丢失（松手、取消、窗口失焦）统一收尾：清拖拽态、摘 data-dragging。
  const onThumbLostCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null
    e.currentTarget.toggleAttribute('data-dragging', false)
  }
  // 悬停保活：滑块显形时移入要一直留着（data-scrolling 600ms 后会被摘，不能跟着消失），
  // 移出后延时 SCROLLBAR_HIDE_DELAY_MS 再摘，与滚动停手后的消失节奏一致。静止态滑块
  // pointer-events: none，收不到 enter，不会把隐藏的滑块「摸出来」。
  const onThumbPointerEnter = (e: ReactPointerEvent<HTMLDivElement>) => {
    window.clearTimeout(hideTimerRef.current)
    e.currentTarget.toggleAttribute('data-hover', true)
  }
  const onThumbPointerLeave = (e: ReactPointerEvent<HTMLDivElement>) => {
    window.clearTimeout(hideTimerRef.current)
    const thumb = e.currentTarget
    hideTimerRef.current = window.setTimeout(
      () => thumb.toggleAttribute('data-hover', false),
      SCROLLBAR_HIDE_DELAY_MS
    )
  }

  return (
    <div
      data-slot="overlay-scroll-area"
      className={cn('overlay-scroll-area relative flex min-h-0 flex-col', className)}
      {...props}
    >
      <div
        ref={viewportRef}
        data-slot="overlay-scroll-viewport"
        className={cn(
          'min-h-0 flex-1 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          viewportClassName
        )}
      >
        {children}
      </div>
      {/* 滑块盒与经典条同宽 13px：4px 透明 border + padding-box 裁切 → 可见 5px、命中区整条
          13px 好抓；事件开关在 globals.css：静止时轨道与滑块都不接事件，滚动中 / 悬停 /
          抓住时滑块才接 */}
      <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 w-[13px]">
        <div
          ref={thumbRef}
          className="overlay-scroll-thumb absolute inset-x-0 top-0 rounded-full border-4 border-transparent bg-clip-padding"
          onPointerDown={onThumbPointerDown}
          onPointerMove={onThumbPointerMove}
          onPointerEnter={onThumbPointerEnter}
          onPointerLeave={onThumbPointerLeave}
          onLostPointerCapture={onThumbLostCapture}
        />
      </div>
    </div>
  )
}
