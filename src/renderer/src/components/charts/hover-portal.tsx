/**
 * 图表悬停浮卡：portal 到 body 并择侧停靠，按实测尺寸夹进视口。
 * 图表常放在 overflow 滚动容器里，卡片留在原地会被容器裁切，因此统一走 body 浮层。
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface SideHoverState<T> {
  data: T
  x: number
  y: number
  side: 'right' | 'left' | 'center'
}

export function placeSideHover<T>(rect: DOMRect, data: T, width = 190): SideHoverState<T> {
  const side = window.innerWidth - rect.right - 8 >= width ? 'right' : rect.left - 8 >= width ? 'left' : 'center'
  return {
    data,
    side,
    x: side === 'right' ? rect.right + 10 : side === 'left' ? rect.left - 10 : rect.left + rect.width / 2,
    y: side === 'center'
      ? rect.bottom + 8
      : Math.min(window.innerHeight - 64, Math.max(64, rect.top + rect.height / 2))
  }
}

const EDGE = 8

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

export function SideHoverPortal<T>({ hover, children }: { hover: SideHoverState<T> | null; children: (data: T) => ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  // 内容随悬停项变化，宽度跟着变；量到就同步，位置在绘制前夹回视口。
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect()
    if (rect === undefined) return
    setBox((prev) => (prev.width === rect.width && prev.height === rect.height ? prev : { width: rect.width, height: rect.height }))
  })
  if (hover === null) return null
  const left = hover.x - (hover.side === 'left' ? box.width : hover.side === 'center' ? box.width / 2 : 0)
  const top = hover.side === 'center' ? hover.y : hover.y - box.height / 2
  return createPortal(
    <div
      ref={ref}
      className="pointer-events-none fixed z-50 w-max min-w-40 max-w-[min(320px,calc(100vw-16px))] rounded-lg bg-popover px-3 py-2 text-xs shadow-md ring-1 ring-foreground/10"
      style={{
        left: clamp(left, EDGE, window.innerWidth - box.width - EDGE),
        top: clamp(top, EDGE, window.innerHeight - box.height - EDGE)
      }}
    >
      {children(hover.data)}
    </div>,
    document.body
  )
}
