/**
 * 本会话走势：每次主对话请求的已用 token；虚线 = 压缩触发线。
 * 悬停一段高亮该请求区间并出浮卡，点击回看那次请求。
 * 内联 SVG（viewBox 240×34，preserveAspectRatio none），圆点绝对定位保持圆形。
 */
import { useState } from 'react'
import type { ContextPoint } from '@/env.d'
import { cn } from 'cn'
import { formatTokens } from '@/lib/format-tokens'

interface Props {
  series: ContextPoint[]
  window: number | null
  threshold: number | null
  at: string | null
  onSelect: (point: ContextPoint) => void
}

const W = 240
const H = 34
const PAD = 3

export function ContextSeries({ series, window, threshold, at, onSelect }: Props) {
  const [hovered, setHovered] = useState<number | null>(null)
  if (series.length === 0) return <span className="text-xs text-muted-foreground">暂无请求</span>
  const peak = Math.max(...series.map((point) => point.tokens), 1)
  const ceiling = window !== null && peak > window * 0.6 ? Math.max(window, peak) : peak * 1.2
  const x = (index: number) => (series.length < 2 ? W / 2 : PAD + (index / (series.length - 1)) * (W - PAD * 2))
  const y = (tokens: number) => H - PAD - (tokens / ceiling) * (H - PAD * 2)
  const left = (index: number) => (index === 0 ? 0 : (x(index - 1) + x(index)) / 2)
  const right = (index: number) => (index === series.length - 1 ? W : (x(index) + x(index + 1)) / 2)
  const points = series.map((point, index) => `${x(index).toFixed(1)},${y(point.tokens).toFixed(1)}`)
  const activeIndex = at === null ? series.length - 1 : series.findIndex((point) => point.id === at)
  const active = at === null ? series.at(-1) : series.find((point) => point.id === at)

  return (
    <span className="relative block h-9 w-full">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block size-full overflow-visible">
        {window !== null && window <= ceiling && (
          <line x1={0} x2={W} y1={y(window)} y2={y(window)} stroke="var(--border)" strokeDasharray="3 3" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        )}
        {threshold !== null && window !== null && (
          <line
            x1={0}
            x2={W}
            y1={y(window * threshold)}
            y2={y(window * threshold)}
            stroke="color-mix(in oklab, var(--foreground) 30%, transparent)"
            strokeDasharray="2 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        )}
        {hovered !== null && (
          <rect
            x={left(hovered)}
            y={0}
            width={right(hovered) - left(hovered)}
            height={H}
            fill="color-mix(in oklab, var(--foreground) 7%, transparent)"
          />
        )}
        {series.length > 1 && (
          <>
            <path d={`M${points[0]} L${points.slice(1).join(' L')} L${x(series.length - 1)},${H} L${x(0)},${H} Z`} fill="color-mix(in oklab, var(--chart-7) 14%, transparent)" />
            <polyline points={points.join(' ')} fill="none" stroke="var(--chart-7)" strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </>
        )}
        {series.map((point, index) => (
          <rect
            key={point.id}
            x={left(index)}
            y={0}
            width={right(index) - left(index)}
            height={H}
            fill="transparent"
            className="cursor-pointer"
            tabIndex={0}
            role="button"
            aria-label={`第 ${index + 1} 次请求：${formatTokens(point.tokens)} token`}
            onClick={() => onSelect(point)}
            onPointerEnter={() => setHovered(index)}
            onPointerLeave={() => setHovered(null)}
            onFocus={() => setHovered(index)}
            onBlur={() => setHovered(null)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onSelect(point)
              }
            }}
          />
        ))}
      </svg>
      {hovered !== null && (
        <span
          className="pointer-events-none absolute bottom-full z-10 mb-1 w-max -translate-x-1/2 rounded-md bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10"
          style={{ left: `${Math.min(Math.max((x(hovered) / W) * 100, 12), 88)}%` }}
        >
          第 {hovered + 1} 次请求 · {formatTokens(series[hovered].tokens)} / {window !== null ? formatTokens(window) : '—'} token
        </span>
      )}
      {active !== undefined && activeIndex >= 0 && (
        <span
          className={cn('pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-chart-7 bg-card')}
          style={{ left: `${(x(activeIndex) / W) * 100}%`, top: `${(y(active.tokens) / H) * 100}%` }}
        />
      )}
    </span>
  )
}
