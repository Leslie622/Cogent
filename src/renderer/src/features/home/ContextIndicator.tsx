/**
 * 上下文窗口指示器（输入卡工具行，模型下拉左侧）：常驻只读圆环 + hover 悬浮卡 + 详情弹窗。
 *
 * 触发器的占用与预警线仍由 chat store 的 usage 聚合即时算出（不用等 RPC）；
 * 悬浮卡与弹窗改用 `session.context` 的 7 类拆分（Host 只读投影，按实报总量对账），
 * 取数失败只影响卡片，指示器本体照常。压缩入口只留在悬浮卡，且已用进入预警带才出现。
 */
import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { EMPTY_MESSAGES, useChatStore } from '@/stores/chat'
import { useSessionSelection } from '@/stores/chat/selection/use-selection'
import type { HomeSession } from '@/stores/home'
import type { MessageUsage } from '@/env.d'
import { ContextDialog } from '@/components/context/ContextDialog'
import { ContextHoverCard } from '@/components/context/ContextHoverCard'
import { useContextOverview } from '@/components/context/use-context-overview'
import { COMPACT_THRESHOLD_FALLBACK, contextUsageBand } from '@/lib/context-usage'

export { formatTokens } from '@/lib/format-tokens'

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
  const { applied, issue, saving } = useSessionSelection(session)
  const awaitingContext = useChatStore(state => session.kind === 'chat' && state.bySession[session.chatId]?.runtime.contextPending === true)
  const contextWindow = applied?.contextWindow ?? 0
  const compactThreshold = applied?.compactionThresholdRatio ?? COMPACT_THRESHOLD_FALLBACK

  const [open, setOpen] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const sessionId = session.kind === 'chat' ? session.chatId : null
  const context = useContextOverview(sessionId, open || dialogOpen, null)

  const { used, approximate, subagents } = useMemo(() => {
    let usage: MessageUsage | undefined
    let usageAt = 0
    // 子会话用量（子会话座）全会话合计：每笔只挂在归它的那一段上（前台 = 工具调用所在段，
    // 后台 = 接收结算的那段），逐段相加即总数。子会话的 token 不进本会话上下文，不计入上方占用
    let subagentCalls = 0
    let subagentTokens = 0
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const item = messages[i]
      if (item.type !== undefined) continue
      if (item.usage !== undefined && usage === undefined) {
        usage = item.usage
        usageAt = item.timestamp
      }
      if (item.usage?.subagents !== undefined) {
        subagentCalls += item.usage.subagents.calls
        subagentTokens += item.usage.subagents.totalTokens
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
      approximate: contextLive == null && overridden !== undefined,
      subagents: subagentCalls > 0 ? { calls: subagentCalls, tokens: subagentTokens } : undefined
    }
  }, [messages, contextLive])

  if (used === 0) return null

  const pct = contextWindow > 0 ? Math.min(used / contextWindow, 1) : 0
  const pctNum = pct * 100
  const pctLabel = awaitingContext || contextWindow <= 0 ? undefined : `${approximate ? '≈' : ''}${pctNum < 0.005 ? '<0.01' : pctNum.toFixed(2)}`
  const band = contextUsageBand(pct, compactThreshold)

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          delay={300}
          closeDelay={100}
          openOnHover
          render={
            <Button variant="ghost" size="xs" data-hover-slide className="composer-context-trigger h-7 w-7 justify-center p-0" aria-label={pctLabel === undefined ? '上下文窗口用量：待更新' : `上下文窗口用量：${pctLabel}%`} />
          }
        >
          <svg
            className={cn(
              'context-ring size-[18px] -rotate-90',
              band === 'critical' ? 'text-destructive' : band === 'warning' ? 'text-warning' : 'text-foreground'
            )}
            viewBox="0 0 18 18"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="9" cy="9" r="7" stroke="currentColor" strokeWidth="2" opacity="0.15" />
            <circle cx="9" cy="9" r="7" stroke="currentColor" strokeWidth="2" pathLength="100" strokeDasharray="100" strokeDashoffset={pctLabel === undefined ? 100 : 100 - pct * 100} />
          </svg>
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={8} className="w-[264px] gap-0 rounded-2xl p-3.5">
          <ContextHoverCard
            data={context.data}
            loading={context.loading}
            error={context.error}
            running={running}
            compacting={compacting}
            compactDisabled={issue !== undefined || saving}
            subagents={subagents}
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
