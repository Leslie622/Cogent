/**
 * 使用热力图 / 柱状悬浮浮卡与色阶图例：portal 到 body 并停在目标侧边，避免遮挡指针。
 */
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { heatCellColor } from './usage-view'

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

export function SideHoverPortal<T>({ hover, children }: { hover: SideHoverState<T> | null; children: (data: T) => ReactNode }) {
  if (hover === null) return null
  return createPortal(
    <div
      className="pointer-events-none fixed z-50 w-max min-w-40 rounded-lg bg-popover px-3 py-2 text-xs shadow-md ring-1 ring-foreground/10"
      style={{
        left: hover.x,
        top: hover.y,
        transform: hover.side === 'right' ? 'translateY(-50%)' : hover.side === 'left' ? 'translate(-100%, -50%)' : 'translateX(-50%)'
      }}
    >
      {children(hover.data)}
    </div>,
    document.body
  )
}

export function HeatLegend({ className }: { className?: string }) {
  return (
    <div className={`flex items-center gap-1.5 text-xs leading-none text-muted-foreground ${className ?? ''}`}>
      <span>少</span>
      <span className="flex items-center gap-0.5">
        {[0, 1, 2, 3, 4].map((tier) => (
          <span key={tier} className="size-2.5 rounded-[2px]" style={{ background: heatCellColor(tier) }} />
        ))}
      </span>
      <span>多</span>
    </div>
  )
}
