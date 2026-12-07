/**
 * 输入框上方的活跃子智能体状态条（Phase 2 / T3 Code 对齐）：
 * 当前会话存在 `running` 或 `queued` 的子智能体且底部未切换为审批/提问等交互面板时，
 * 展示主子智能体状态、实时用时与「详情 / 停止」快捷入口。
 */
import { useState } from 'react'
import { IconCircleDashed } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { WorkingSpinner } from '@/components/WorkingSpinner'
import { useLiveNow } from '@/hooks/use-live-now'
import { formatDuration } from '@/lib/format-duration'
import { subagentElapsedMs } from '@/lib/subagents'
import { useAppearanceStore } from '@/stores/appearance'
import { stopSubagent, useChatStore } from '@/stores/chat'
import { useWorkspaceStore } from '@/stores/workspace'
import type { SubagentState } from '@/env.d'

const EMPTY_SUBAGENTS: SubagentState[] = []

function statusWord(subagent: SubagentState): string {
  if (subagent.status === 'queued') return '排队中'
  if (subagent.waitingFor === 'approval') return '等待确认'
  if (subagent.waitingFor === 'question') return '等待回答'
  return '运行中'
}

function sortActive(active: SubagentState[]): SubagentState[] {
  return [...active].sort((a, b) => {
    const rank = (s: SubagentState): number => (s.status === 'running' ? 0 : 1)
    const diff = rank(a) - rank(b)
    if (diff !== 0) return diff
    return (b.lastActivityAt ?? b.startedAt ?? b.createdAt) - (a.lastActivityAt ?? a.startedAt ?? a.createdAt)
  })
}

export function ActiveSubagentsBar({ sessionId }: { sessionId?: string }) {
  const subagents = useChatStore((s) => (sessionId === undefined ? EMPTY_SUBAGENTS : s.bySession[sessionId]?.subagents ?? EMPTY_SUBAGENTS))
  const precision = useAppearanceStore((s) => s.durationPrecision)
  const [stoppingId, setStoppingId] = useState<string | null>(null)

  const active = sortActive(subagents.filter((item) => item.status === 'running' || item.status === 'queued'))
  const now = useLiveNow(sessionId !== undefined && active.length > 0)

  if (sessionId === undefined || active.length === 0) return null

  const primary = active[0]
  const elapsedMs = subagentElapsedMs(primary, now)
  const waiting = primary.status === 'queued' || primary.waitingFor !== undefined
  const isStopping = stoppingId === primary.id

  return (
    <div
      data-active-subagents-bar
      className="mb-1.5 flex min-w-0 items-center justify-between gap-2 px-3 text-xs text-muted-foreground select-none"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {waiting ? (
          <IconCircleDashed className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
        ) : (
          <WorkingSpinner className="shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 truncate text-foreground/85">
          {statusWord(primary)} · {primary.name}
        </span>
        {active.length > 1 && (
          <span className="shrink-0 text-xs text-muted-foreground">等 {active.length} 个</span>
        )}
        {elapsedMs !== undefined && (
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {formatDuration(elapsedMs, precision, 'chinese')}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-6 cursor-pointer px-1.5 text-xs text-foreground/80 hover:text-foreground"
          onClick={() => useWorkspaceStore.getState().openSubagent({ sessionId, subagentId: primary.id, title: primary.name })}
        >
          详情
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={isStopping}
          aria-label={`停止 ${primary.name}`}
          className="h-6 cursor-pointer px-1.5 text-xs text-foreground/80 hover:text-destructive"
          onClick={() => {
            setStoppingId(primary.id)
            void stopSubagent(sessionId, primary.id).finally(() => {
              setStoppingId((current) => (current === primary.id ? null : current))
            })
          }}
        >
          停止
        </Button>
      </div>
    </div>
  )
}
