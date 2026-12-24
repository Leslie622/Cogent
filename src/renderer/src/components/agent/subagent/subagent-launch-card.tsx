/**
 * 对话回合里的子智能体启动摘要卡（Phase 2 / T3 Code 对齐）：
 * 终态折叠 RunTrace 时，不把 `subagent` / `skill` fork 调用吞进「用时 X 秒 >」里，
 * 而是作为常驻摘要卡留在终答之上（叠放脸谱、汇总状态计数、总用时与展开行列表）；
 * 折叠体常驻挂载（keepMounted）并按 childSessionId 实时订阅目录与活动镜像。
 */
import { useState } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { cn } from 'cn'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { SubagentRow } from '@/components/agent/subagent/subagent-row'
import { useLiveNow } from '@/hooks/use-live-now'
import { formatDuration, liveDurationPrecision } from '@/lib/format-duration'
import { subagentBadgeLabel, subagentFaceState, subagentTitle } from '@/lib/subagents'
import { useAppearanceStore } from '@/stores/appearance'
import { useChatStore, type ToolItem } from '@/stores/chat'
import type { SubagentActivity, SubagentCallRecord, SubagentState, SubagentStatus } from '@/env.d'

const EMPTY_SUBAGENTS: SubagentState[] = []
const EMPTY_ACTIVITY: Record<string, SubagentActivity> = {}

export type BoundSubagentTool = ToolItem & { subagent: SubagentCallRecord }

const SUMMARY_STATUS_ORDER: readonly SubagentStatus[] = [
  'running',
  'queued',
  'completed',
  'interrupted',
  'max_turns',
  'failed',
  'lost'
]

function resolveStatus(tool: BoundSubagentTool, state: SubagentState | undefined): SubagentStatus {
  if (state !== undefined) return state.status
  if (tool.status === 'running') return 'running'
  if (tool.status === 'error' || tool.status === 'blocked') return 'failed'
  return 'completed'
}

export function SubagentLaunchCard({ calls, sessionId }: { calls: readonly BoundSubagentTool[]; sessionId?: string }) {
  const [open, setOpen] = useState(false)
  const subagents = useChatStore((s) => (sessionId === undefined ? EMPTY_SUBAGENTS : s.bySession[sessionId]?.subagents ?? EMPTY_SUBAGENTS))
  const activities = useChatStore((s) => (sessionId === undefined ? EMPTY_ACTIVITY : s.bySession[sessionId]?.subagentActivity ?? EMPTY_ACTIVITY))
  const precision = useAppearanceStore((s) => s.durationPrecision)

  const resolved = calls.map((tool) => {
    const state = subagents.find((entry) => entry.id === tool.subagent.childSessionId)
    const status = resolveStatus(tool, state)
    return { tool, state, status, activity: activities[tool.subagent.childSessionId] }
  })

  const hasLive = resolved.some((entry) => entry.status === 'running' || entry.status === 'queued')
  const now = useLiveNow(hasLive)

  const counts = new Map<SubagentStatus, number>()
  for (const entry of resolved) {
    counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1)
  }

  let subtitle = ''
  if (resolved.length === 1) {
    const only = resolved[0]
    // 只留任务概要：状态与用时已在行尾（汇总时长 + 脸谱状态），副标题再报
    // 「已完成 · 用时 X 秒」是同一事实的第二遍（2026-11-29 用户验收）
    subtitle = subagentTitle(only.state ?? only.tool.subagent)
  } else {
    // 多个时只报非完成态（运行 / 排队 / 失败…）：全部完成是常态，不占一行
    subtitle = SUMMARY_STATUS_ORDER
      .filter((status) => status !== 'completed' && (counts.get(status) ?? 0) > 0)
      .map((status) => `${counts.get(status)} 个${subagentBadgeLabel(status)}`)
      .join(' · ')
  }

  const starts = resolved
    .map((entry) => entry.state?.startedAt ?? entry.state?.createdAt ?? entry.tool.startedAt)
    .filter((value): value is number => value !== undefined)
  const minStart = starts.length > 0 ? Math.min(...starts) : undefined
  const maxEnd = hasLive
    ? now
    : Math.max(
        0,
        ...resolved
          .map((entry) => entry.state?.endedAt ?? entry.tool.endedAt ?? entry.state?.startedAt ?? entry.tool.startedAt)
          .filter((value): value is number => value !== undefined)
      )
  const spanMs = minStart !== undefined && maxEnd >= minStart ? maxEnd - minStart : undefined

  const faces = resolved.slice(0, 3)

  return (
    <div data-subagent-launch-card className="select-none rounded-xl bg-muted/35">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-left outline-none transition-colors hover:bg-muted/55 focus-visible:bg-muted/55">
          <div className="flex shrink-0 items-center -space-x-1.5" aria-hidden="true">
            {faces.map((entry) => {
              const faceState = entry.state !== undefined
                ? subagentFaceState(entry.state)
                : subagentFaceState({ status: entry.status })
              const type = entry.state?.type ?? entry.tool.subagent.type
              return (
                <span key={entry.tool.id} className="inline-flex rounded-full ring-2 ring-background">
                  <SubagentFace state={faceState} color={entry.state?.color} name={type} className="size-5" />
                </span>
              )
            })}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-medium text-foreground">
              {resolved.length} 个子智能体
            </span>
            {subtitle !== '' && (
              <span className="truncate text-xs text-muted-foreground">{subtitle}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
            {spanMs !== undefined && <span>{formatDuration(spanMs, hasLive ? liveDurationPrecision(precision) : precision, 'chinese')}</span>}
            <ChevronDownIcon className={cn('size-4 transition-transform duration-150', open && 'rotate-180')} aria-hidden="true" />
          </div>
        </CollapsibleTrigger>
        <CollapsibleContent
          keepMounted
          className="grid min-w-0 grid-rows-[minmax(0,0fr)] overflow-hidden transition-[grid-template-rows] duration-(--hover-transition-duration) ease-out data-open:grid-rows-[minmax(0,1fr)] data-open:duration-[calc(var(--hover-transition-duration)*2)] data-open:ease-in-out data-starting-style:grid-rows-[minmax(0,0fr)] data-ending-style:grid-rows-[minmax(0,0fr)] motion-reduce:transition-none"
        >
          {/* 裁剪层不做 flex 容器：行列表的间距随完整列表一起被裁，收起时不残留缝隙 */}
          <div className="min-h-0 min-w-0 px-2.5 pb-2 pt-1">
            <div className="flex flex-col gap-1">
              {calls.map((tool) => (
                <SubagentRow key={tool.id} record={tool.subagent} sessionId={sessionId} precision={precision} />
              ))}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
