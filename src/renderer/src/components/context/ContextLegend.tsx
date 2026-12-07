/** 7 类图例 + 地图 / 方格切换。图例悬停只高亮地图，不改内容筛选；点击进入分区页。 */
import type { ContextPart, ContextPartKind } from '@/env.d'
import { cn } from 'cn'
import { Button, buttonVariants } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { formatTokens } from '@/lib/format-tokens'
import { CONTEXT_KIND_BG, CONTEXT_KIND_LABEL } from './palette'

interface Props {
  parts: ContextPart[]
  free: number
  look: 'map' | 'grid'
  onLook: (look: 'map' | 'grid') => void
  onHover: (kind: ContextPartKind | 'free' | null) => void
  onOpen: (kind: ContextPartKind) => void
}

/** 与 magpie 同形的语义图标：地图 = 三块矩形，方格 = 3×3 小格。 */
function LookIcon({ mode }: { mode: 'map' | 'grid' }) {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5" fill="currentColor" aria-hidden="true">
      {mode === 'map' ? (
        <>
          <rect x="1.5" y="2" width="5.5" height="12" rx="1.6" />
          <rect x="8.5" y="2" width="6" height="6.5" rx="1.6" />
          <rect x="8.5" y="10" width="6" height="4" rx="1.4" />
        </>
      ) : (
        [2, 6.5, 11].flatMap((y) =>
          [2, 6.5, 11].map((x) => <rect key={`${x}:${y}`} x={x} y={y} width="3" height="3" rx=".8" />)
        )
      )}
    </svg>
  )
}

export function ContextLegend({ parts, free, look, onLook, onHover, onOpen }: Props) {
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
      {parts.map((part) => (
        <Button
          key={part.kind}
          variant="ghost"
          size="xs"
          className="h-6 gap-1.5 px-1.5 text-xs font-normal"
          onClick={() => onOpen(part.kind)}
          onMouseEnter={() => onHover(part.kind)}
          onMouseLeave={() => onHover(null)}
          onFocus={() => onHover(part.kind)}
          onBlur={() => onHover(null)}
        >
          <span className={cn('size-2 shrink-0 rounded-full', CONTEXT_KIND_BG[part.kind])} />
          {CONTEXT_KIND_LABEL[part.kind]}
          <span className="text-muted-foreground tabular-nums">{formatTokens(part.tokens)}</span>
        </Button>
      ))}
      {/* 「剩余空间」没有可进的分区页，所以不是按钮；外观与相邻图例项同配方，悬停同样出底色。 */}
      <span
        className={cn(buttonVariants({ variant: 'ghost', size: 'xs' }), 'h-6 cursor-default gap-1.5 px-1.5 text-xs font-normal text-muted-foreground')}
        onMouseEnter={() => onHover('free')}
        onMouseLeave={() => onHover(null)}
      >
        <span className="size-2 rounded-full" style={{ background: 'color-mix(in oklab, var(--foreground) 20%, transparent)' }} />
        剩余空间
        <span className="tabular-nums">{formatTokens(free)}</span>
      </span>
      <Tabs value={look} onValueChange={(value) => onLook(value as 'map' | 'grid')} className="ml-auto">
        <TabsList className="h-7 p-0.5">
          <TabsTrigger value="map" aria-label="地图视图" className="w-7 px-0">
            <LookIcon mode="map" />
          </TabsTrigger>
          <TabsTrigger value="grid" aria-label="方格视图" className="w-7 px-0">
            <LookIcon mode="grid" />
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  )
}
