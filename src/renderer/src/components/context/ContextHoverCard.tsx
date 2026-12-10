/** 输入区悬浮卡：两条标尺（窗口占用 / 已用构成）、图例、缓存、次级压缩按钮、详情入口。 */
import type { SessionContextResult } from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { ArrowUpRight } from 'lucide-react'
import { formatTokens } from '@/lib/format-tokens'
import { contextUsageBand } from '@/lib/context-usage'
import { CONTEXT_KIND_BG, CONTEXT_KIND_LABEL } from './palette'

interface Props {
  data: SessionContextResult | null
  loading: boolean
  error: string | null
  running: boolean
  compacting: boolean
  compactDisabled?: boolean
  subagents?: { calls: number; tokens: number }
  onCompact: () => void
  onOpenDetail: () => void
  onReload: () => void
}

export function ContextHoverCard({ data, loading, error, running, compacting, compactDisabled = false, subagents, onCompact, onOpenDetail, onReload }: Props) {
  if (error !== null) {
    return (
      <div className="flex flex-col gap-2 p-1">
        <p className="text-xs text-muted-foreground">上下文明细暂不可用</p>
        <Button variant="outline" size="xs" className="w-full" onClick={onReload}>重试</Button>
      </div>
    )
  }
  if (data === null) {
    return <div className="flex min-h-20 items-center justify-center text-xs text-muted-foreground">{loading ? '读取中…' : '暂无数据'}</div>
  }

  const used = data.tokens
  const window = data.contextWindow
  const pct = window != null && window > 0 ? used / window : null
  const threshold = data.compactionThreshold
  const parts = data.parts.filter((part) => part.tokens > 0)
  // 与触发器同一条分带：没进预警带就不出压缩按钮，够不着的事不摆在眼前。
  const band = pct !== null && threshold !== null ? contextUsageBand(pct, threshold) : 'normal'

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <span className="text-sm font-semibold">上下文容量</span>
        <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="打开详情" onClick={onOpenDetail}>
          <ArrowUpRight className="size-4" />
        </Button>
      </div>

      <div className="flex items-baseline gap-1.5">
        <b className="text-base font-semibold tabular-nums">{formatTokens(used)}</b>
        <span className="text-sm text-muted-foreground">/</span>
        <span className="text-sm text-muted-foreground">{window != null ? formatTokens(window) : '—'} token</span>
        {pct !== null && (
          <span className="ml-auto text-xs text-muted-foreground">
            已用 <b className="font-semibold text-foreground tabular-nums">{(pct * 100).toFixed(2)}%</b>
          </span>
        )}
      </div>

      {pct !== null && (
        <div className="flex flex-col gap-1.5">
          <div className="grid grid-cols-[56px_minmax(0,1fr)] items-center gap-2">
            <span className="text-xs text-muted-foreground">窗口占用</span>
            <span className="relative block h-2 overflow-hidden rounded-full bg-[repeating-linear-gradient(45deg,transparent_0_3px,var(--border)_3px_4px)]">
              <span className="absolute inset-y-0 left-0 rounded-full bg-foreground" style={{ width: `${pct * 100}%` }} />
              {threshold !== null && (
                <span
                  className="absolute inset-y-0 w-px bg-foreground/30"
                  style={{ left: `calc(${threshold * 100}% - 1px)` }}
                  title={`压缩触发线 ${(threshold * 100).toFixed(1)}%`}
                />
              )}
            </span>
          </div>
          <div className="grid grid-cols-[56px_minmax(0,1fr)] items-center gap-2">
            <span className="text-xs text-muted-foreground">已用构成</span>
            <span className="flex h-2 overflow-hidden rounded-full">
              {parts.map((part) => (
                <span
                  key={part.kind}
                  className={cn('block h-full', CONTEXT_KIND_BG[part.kind])}
                  style={{ width: `${(part.tokens / used) * 100}%` }}
                  title={`${CONTEXT_KIND_LABEL[part.kind]} ${formatTokens(part.tokens)}`}
                />
              ))}
            </span>
          </div>
        </div>
      )}

      {window === null && (
        <p className="truncate text-xs text-muted-foreground">模型窗口大小未知</p>
      )}

      <div className="flex flex-col gap-1.5">
        {parts.map((part) => (
          <span key={part.kind} className="flex min-w-0 items-center gap-1.5 text-xs">
            <span className={cn('size-2 shrink-0 rounded-full', CONTEXT_KIND_BG[part.kind])} />
            <span className="truncate">{CONTEXT_KIND_LABEL[part.kind]}</span>
            <span className="ml-auto text-muted-foreground tabular-nums">{formatTokens(part.tokens)}</span>
          </span>
        ))}
      </div>

      {data.cache !== null && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>缓存命中率</span>
          <b className="font-semibold text-foreground tabular-nums">{((data.cache.read / data.cache.total) * 100).toFixed(1)}%</b>
        </div>
      )}

      {/* 子智能体用量单列（子会话座）：次数与 token 是全会话合计，不进上方的占用与进度条 */}
      {subagents !== undefined && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>子智能体</span>
          <b className="font-semibold text-foreground tabular-nums">{subagents.calls} 次 · {formatTokens(subagents.tokens)}</b>
        </div>
      )}

      {/* 渐满时是次级小按钮，越线转警示色；压缩进行中即使已降回预警带以下也留着，免得进行中的反馈突然消失 */}
      {(band !== 'normal' || compacting) && (
        <Button
          variant={band === 'critical' ? 'destructive' : 'outline'}
          size="sm"
          className="self-start"
          disabled={running || compacting || compactDisabled}
          onClick={onCompact}
        >
          {compacting ? '正在压缩上下文…' : '压缩上下文'}
        </Button>
      )}
    </div>
  )
}
