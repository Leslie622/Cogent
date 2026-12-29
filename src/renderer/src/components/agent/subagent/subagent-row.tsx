/**
 * 对话里的子智能体行（docs/计划/子会话座实现.md §3.12）：`subagent` 调用不是通用工具卡，
 * 而是一行——脸谱、类型名、任务概要，行尾跟随**子会话**的状态（运行到第几轮 / 等待审批 /
 * 已完成与用时），点击打开该子会话的过程页（标签标题与无障碍名称取任务概要，lib/subagents 的
 * subagentTitle）。技能 fork（`context: fork` 的技能经 skill 工具执行）
 * 也是这一行：类型显示成「技能 <技能名>」，脸谱按它的类型取色。
 *
 * 状态不跟工具调用：后台形态下工具调用立即返回（status=ok），子会话还在跑；行从会话桶的
 * subagents 快照与 subagents.activity 实时镜像读，历史回读时由 session.messages 的种子补齐。
 * 整棵树（含孙代）在根会话的同一份目录里，所以过程页里的行与对话里的行读同一处。
 */
import { TraceIcon, TraceLine, TraceTitle } from '@/components/agent/trace'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { useLiveNow } from '@/hooks/use-live-now'
import { useAppearanceStore } from '@/stores/appearance'
import { useChatStore } from '@/stores/chat'
import { useWorkspaceStore } from '@/stores/workspace'
import { liveDurationPrecision, type DurationPrecision } from '@/lib/format-duration'
import { subagentFaceState, subagentStatusText, subagentTitle, subagentTypeLabel } from '@/lib/subagents'
import { formatRetryLine } from '@/lib/retry-display'
import type { SubagentCallRecord } from '@/env.d'

/** 子会话行：点击打开过程页；状态文案与浮窗共用 lib/subagents 的同一实现 */
export function SubagentRow({
  record,
  sessionId,
  precision: precisionProp
}: {
  record: SubagentCallRecord
  sessionId?: string
  precision?: DurationPrecision
}) {
  const storedPrecision = useAppearanceStore((s) => s.durationPrecision)
  const precision = precisionProp ?? storedPrecision
  const subagent = useChatStore((s) => sessionId === undefined ? undefined : s.bySession[sessionId]?.subagents.find((state) => state.id === record.childSessionId))
  const activity = useChatStore((s) => sessionId === undefined ? undefined : s.bySession[sessionId]?.subagentActivity[record.childSessionId])
  const bucketRetry = useChatStore((s) => s.bySession[record.childSessionId]?.runtime.retry ?? s.bySession[record.childSessionId]?.runtime.compactionRetry)
  const childRetry = bucketRetry ?? subagent?.retries?.find((item) => item.status === 'waiting' || item.status === 'retrying')
  const live = subagent !== undefined && (subagent.status === 'running' || subagent.status === 'queued')
  const now = useLiveNow(live)
  const displayPrecision = live ? liveDurationPrecision(precision) : precision
  // 目录里没有记录 = 不可能在跑：Host 先落记录再启动，记录不在只剩「早已结束」一种解释
  const baseStatus = subagent === undefined ? '已结束' : subagentStatusText(subagent, activity, now, displayPrecision)
  const status = live && childRetry !== undefined ? `${baseStatus} · ${formatRetryLine(childRetry)}` : baseStatus
  const type = subagent?.type ?? record.type
  const description = subagent?.description ?? ''
  const title = subagentTitle(subagent ?? record)
  const open = (): void => {
    if (sessionId === undefined) return
    useWorkspaceStore.getState().openSubagent({ sessionId, subagentId: record.childSessionId, title })
  }
  return (
    <button
      type="button"
      onClick={open}
      aria-label={`打开子智能体 ${title} 的过程页`}
      className="group flex w-full min-w-0 items-center rounded-md py-0.5 text-left outline-none focus-visible:bg-muted"
    >
      <TraceLine status={subagent !== undefined && subagent.status === 'running' ? 'running' : undefined} className="w-full">
        <TraceIcon className="size-5">
          <SubagentFace state={subagent === undefined ? 'completed' : subagentFaceState(subagent)} color={subagent?.color} name={type} className="size-5" />
        </TraceIcon>
        <TraceTitle className="shrink-0">{subagentTypeLabel(type)}</TraceTitle>
        {description !== '' && <span className="min-w-0 truncate font-mono text-xs">{description}</span>}
        <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{status}</span>
      </TraceLine>
    </button>
  )
}
