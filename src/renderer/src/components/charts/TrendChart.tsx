/**
 * 用量趋势：堆叠柱 / 折线（手写 SVG，零依赖）。悬停出该桶合计与分项。
 * 输入是已对齐的桶标签与逐系列值，图表不关心业务口径。
 */
import { useMemo, useState } from 'react'
import { cn } from 'cn'
import { placeSideHover, SideHoverPortal, type SideHoverState } from './hover-portal'

export interface TrendSeries {
  key: string
  label: string
  color: string
  values: number[]
}

interface Props {
  labels: number[]
  series: TrendSeries[]
  mode: 'bar' | 'line'
  format: (value: number) => string
  labelFormat: (t: number) => string
  /** 排名行悬停时只亮对应系列，其余淡出；null = 全部正常 */
  highlight?: string | null
  height?: number
}

const W = 720
const M = { left: 46, right: 10, top: 12, bottom: 26 }

export function TrendChart({ labels, series, mode, format, labelFormat, highlight = null, height = 240 }: Props) {
  const [hover, setHover] = useState<SideHoverState<number> | null>(null)
  const H = height
  const plotW = W - M.left - M.right
  const plotH = H - M.top - M.bottom
  const max = useMemo(() => {
    if (mode === 'line') return Math.max(1, ...series.flatMap((entry) => entry.values))
    const totals = labels.map((_, index) => series.reduce((sum, entry) => sum + (entry.values[index] ?? 0), 0))
    return Math.max(1, ...totals)
  }, [labels, series, mode])
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => max * ratio)
  const band = plotW / Math.max(1, labels.length)
  const x = (index: number) => M.left + band * index + band / 2
  const activeKey = highlight !== null && series.some((entry) => entry.key === highlight) ? highlight : null

  if (labels.length === 0) {
    return <div className="flex h-60 items-center justify-center text-xs text-muted-foreground">当前范围没有请求</div>
  }

  return (
    <div className="overflow-x-auto">
      <div className="relative min-w-[640px]">
        <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" style={{ height: H }} role="img" aria-label="用量趋势">
          {ticks.map((tick) => {
            const y = M.top + plotH - (tick / max) * plotH
            return (
              <g key={tick}>
                <line x1={M.left} x2={W - M.right} y1={y} y2={y} stroke="var(--border)" strokeWidth={1} />
                <text x={M.left - 8} y={y + 4} textAnchor="end" className="fill-muted-foreground">
                  {format(tick)}
                </text>
              </g>
            )
          })}
          {mode === 'bar'
            ? labels.map((_, index) => {
                let cursor = M.top + plotH
                return (
                  <g key={index}>
                    {series.map((entry) => {
                      const value = entry.values[index] ?? 0
                      const barH = (value / max) * plotH
                      cursor -= barH
                      return barH > 0 ? (
                        <rect
                          key={entry.key}
                          x={x(index) - band * 0.32}
                          y={cursor}
                          width={band * 0.64}
                          height={barH}
                          fill={entry.color}
                          rx={1}
                          opacity={activeKey === null || activeKey === entry.key ? 1 : 0.18}
                          className="transition-opacity duration-150"
                        />
                      ) : null
                    })}
                  </g>
                )
              })
            : series.map((entry) => {
                const points = entry.values.map((value, index) => `${x(index).toFixed(1)},${(M.top + plotH - (value / max) * plotH).toFixed(1)}`)
                return (
                  <g key={entry.key} opacity={activeKey === null || activeKey === entry.key ? 1 : 0.18} className="transition-opacity duration-150">
                    <polyline points={points.join(' ')} fill="none" stroke={entry.color} strokeWidth={1.8} strokeLinejoin="round" />
                    {entry.values.map((value, index) => (
                      <circle key={index} cx={x(index)} cy={M.top + plotH - (value / max) * plotH} r={1.8} fill={entry.color} />
                    ))}
                  </g>
                )
              })}
          {labels.map((label, index) => {
            const show = labels.length <= 12 || index % Math.ceil(labels.length / 8) === 0
            return show ? (
              <text key={label} x={x(index)} y={H - 8} textAnchor="middle" className="fill-muted-foreground">
                {labelFormat(label)}
              </text>
            ) : null
          })}
          {labels.map((_, index) => (
            <rect
              key={index}
              x={M.left + band * index}
              y={M.top}
              width={band}
              height={plotH}
              fill={hover?.data === index ? 'color-mix(in oklab, var(--foreground) 4%, transparent)' : 'transparent'}
              onMouseEnter={(event) => setHover(placeSideHover(event.currentTarget.getBoundingClientRect(), index, 240))}
              onMouseLeave={() => setHover(null)}
            />
          ))}
        </svg>
        <SideHoverPortal hover={hover !== null && hover.data < labels.length ? hover : null}>
          {(index) => (
            <>
              <div className="mb-1 font-medium">{labelFormat(labels[index])}</div>
              <div className="flex flex-col gap-0.5">
                {series.map((entry) => (
                  <div key={entry.key} className="flex items-center gap-2">
                    <span className="size-1.5 shrink-0 rounded-full" style={{ background: entry.color }} />
                    <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    <span className="shrink-0 tabular-nums">{format(entry.values[index] ?? 0)}</span>
                  </div>
                ))}
              </div>
              <div className={cn('mt-1 flex justify-between gap-4 border-t pt-1 text-muted-foreground')}>
                <span>合计</span>
                <span className="font-medium text-foreground tabular-nums">{format(series.reduce((sum, entry) => sum + (entry.values[index] ?? 0), 0))}</span>
              </div>
            </>
          )}
        </SideHoverPortal>
      </div>
    </div>
  )
}
