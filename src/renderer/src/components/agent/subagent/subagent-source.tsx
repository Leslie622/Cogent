/**
 * 审批 / 提问面板顶部的来源行（子会话座）：「来自子智能体 <任务标题>（<类型>）」。
 * wire 上的 SubagentOrigin 只带模型面的名字与类型，任务概要在父会话目录里，按 childSessionId 回查；
 * 目录里没有记录时只剩名字可用。两个面板共用，文案只在这里一处。
 */
import { useChatStore } from '@/stores/chat'
import { subagentTitle, subagentTypeLabel } from '@/lib/subagents'
import type { SubagentOrigin } from '@/env.d'

export function SubagentSourceLine({ source, className }: { source: SubagentOrigin; className?: string }) {
  const subagent = useChatStore((s) => s.bySession[source.parentSessionId]?.subagents.find((entry) => entry.id === source.childSessionId))
  return (
    <div className={className}>
      来自子智能体 {subagent !== undefined ? subagentTitle(subagent) : source.name}（{subagentTypeLabel(subagent?.type ?? source.type)}）
    </div>
  )
}
