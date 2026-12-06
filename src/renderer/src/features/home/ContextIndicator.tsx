/**
 * 上下文窗口指示器（输入卡工具行，模型下拉左侧）：常驻只读仪表 + hover 悬浮卡 + 详情弹窗。
 *
 * 触发器的占用与预警线仍由 chat store 的 usage 聚合即时算出（不用等 RPC）；
 * 悬浮卡与弹窗改用 `session.context` 的 7 类拆分（Host 只读投影，按实报总量对账），
 * 取数失败只影响卡片，指示器本体照常。压缩入口只留在悬浮卡。
 */
import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { EMPTY_MESSAGES, useChatStore } from '@/stores/chat'
import { findActiveModel, useEngineStore } from '@/stores/engine'
import type { HomeSession } from '@/stores/home'
import type { MessageUsage } from '@/env.d'
import { ContextDialog } from '@/components/context/ContextDialog'
import { ContextHoverCard } from '@/components/context/ContextHoverCard'
import { useContextOverview } from '@/components/context/useContextOverview'

export { formatTokens } from '@/lib/format-tokens'

const COMPACT_THRESHOLD_FALLBACK = 0.9

/** 触发器横条：斜纹轨道 + 实色填充 + 预警线（透明度只落在背景，合决定 12） */
function ContextBar({
  pct,
  tone,
  className,
  warnAt
}: {
  pct: number
  tone: string
  className?: string
  warnAt?: number
}) {
  return (
    <span className={cn('relative block overflow-hidden rounded-full bg-muted', className)}>
      <span className="absolute inset-0 bg-[repeating-linear-gradient(45deg,transparent_0_3px,var(--color-border)_3px_4px)]" />
      <span className={cn('absolute inset-y-0 left-0 rounded-full transition-[width] duration-300', tone)} style={{ width: `${pct * 100}%` }} />
      {warnAt !== undefined && warnAt > 0 && warnAt < 1 && (
        <span className="absolute inset-y-0 w-px bg-foreground/25" style={{ left: `${warnAt * 100}%` }} aria-hidden="true" />
      )}
    </span>
  )
}

export function ContextIndicator({ session }: { session: HomeSession }) {
  const messages = useChatStore(useShallow((s) => {
    const items = (session.kind === 'chat' ? s.bySession[session.chatId]?.messages : undefined) ?? EMPTY_MESSAGES
    return items.filter((item) => item.type === undefined && (item.usage !== undefined || item.role === 'compaction'))
  }))
  const contextLive = useChatStore((s) =>
    session.kind === 'chat' ? s.bySession[session.chatId]?.runtime.contextLive : undefined
  )
  const running = useChatStore((s) => (session.kind === 'chat' ? s.bySession[session.chatId]?.runtime.running === true : false))
  const compacting = useChatStore((s) => (session.kind === 'chat' ? s.bySession[session.chatId]?.runtime.compacting === true : false))
  const compactNow = useChatStore((s) => s.compactNow)
  const activeModel = useEngineStore((s) =>
    findActiveModel(s.models, s.keyConfigured, s.activeModelId, s.activeProviderId)
  )
  const contextWindow = activeModel?.contextWindow ?? 0
  const compactThreshold = activeModel?.compactionThresholdRatio ?? COMPACT_THRESHOLD_FALLBACK

  const [open, setOpen] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const sessionId = session.kind === 'chat' ? session.chatId : null
  const context = useContextOverview(sessionId, open || dialogOpen, null)

  const { used, approximate } = useMemo(() => {
    let usage: MessageUsage | undefined
    let usageAt = 0
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const item = messages[i]
      if (item.type !== undefined) continue
      if (item.usage !== undefined && usage === undefined) {
        usage = item.usage
        usageAt = item.timestamp
      }
    }
    let compactionAfter: number | undefined
    let compactionAt = 0
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const item = messages[i]
      if (item.type === undefined && item.role === 'compaction') {
        compactionAfter = item.compaction?.tokensAfter
        compactionAt = item.timestamp
        break
      }
    }
    const overridden = compactionAfter !== undefined && compactionAt > usageAt ? compactionAfter : undefined
    return {
      used:
        contextLive != null
          ? contextLive.input + contextLive.cacheRead + contextLive.cacheWrite + contextLive.output
          : overridden ?? (usage ? usage.input + usage.cacheRead + usage.cacheWrite + usage.output : 0),
      approximate: contextLive == null && overridden !== undefined
    }
  }, [messages, contextLive])

  if (used === 0) return null

  const pct = contextWindow > 0 ? Math.min(used / contextWindow, 1) : 0
  const pctNum = pct * 100
  const pctLabel = `${approximate ? '≈' : ''}${pctNum < 0.005 ? '<0.01' : pctNum.toFixed(2)}`
  const tone = pct >= compactThreshold ? 'bg-destructive' : pct >= compactThreshold - 0.15 ? 'bg-warning' : 'bg-foreground'

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          delay={300}
          closeDelay={100}
          openOnHover
          render={
            <Button variant="ghost" size="xs" data-hover-slide className="composer-context-trigger h-7 gap-1.5 px-2" aria-label={`上下文窗口用量：${pctLabel}%`} />
          }
        >
          <span className="context-wide">
            <ContextBar pct={pct} tone={tone} warnAt={compactThreshold} className="h-1.5 w-20" />
            <span className="text-xs tabular-nums">{pctLabel}%</span>
          </span>
          <svg
            className={cn(
              'context-ring size-[18px] -rotate-90',
              pct >= compactThreshold ? 'text-destructive' : pct >= compactThreshold - 0.15 ? 'text-warning' : 'text-foreground'
            )}
            viewBox="0 0 18 18"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="9" cy="9" r="7" stroke="currentColor" strokeWidth="2" opacity="0.15" />
            <circle cx="9" cy="9" r="7" stroke="currentColor" strokeWidth="2" pathLength="100" strokeDasharray="100" strokeDashoffset={100 - pct * 100} />
          </svg>
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={8} className="w-[264px] gap-0 rounded-2xl p-3.5">
          <ContextHoverCard
            data={context.data}
            loading={context.loading}
            error={context.error}
            running={running}
            compacting={compacting}
            onCompact={() => void compactNow()}
            onReload={() => void context.reload()}
            onOpenDetail={() => {
              setOpen(false)
              setDialogOpen(true)
            }}
          />
        </PopoverContent>
      </Popover>
      <ContextDialog open={dialogOpen} onOpenChange={setDialogOpen} sessionId={sessionId} />
    </>
  )
}
