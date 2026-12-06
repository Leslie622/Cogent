/**
 * 对话里的子智能体行（docs/计划/子会话座实现.md §3.12）：`subagent` 调用不是通用工具卡，
 * 而是一行——图标、类型名、任务概要，行尾跟随**子会话**的状态（运行到第几轮 / 等待审批 /
 * 已完成与用时），点击打开该子会话的过程页。技能 fork（`context: fork` 的技能经 skill 工具执行）
 * 也是这一行：图标换成技能的，类型显示成「技能 <技能名>」。
 *
 * 状态不跟工具调用：后台形态下工具调用立即返回（status=ok），子会话还在跑；行从会话桶的
 * subagents 快照与 subagents.activity 实时镜像读，历史回读时由 session.messages 的种子补齐。
 * 整棵树（含孙代）在根会话的同一份目录里，所以过程页里的行与对话里的行读同一处。
 */
import { BotIcon, WandSparklesIcon } from 'lucide-react'
import { cn } from 'cn'
import { TraceIcon, TraceLine, TraceTitle } from '@/components/agent/trace'
import { useChatStore } from '@/stores/chat'
import { useWorkspaceStore } from '@/stores/workspace'
import { subagentDotClass, subagentStatusText, subagentTypeLabel, isSkillForkType } from '@/lib/subagents'
import type { SubagentCallRecord, SubagentTurnOrigin } from '@/env.d'

/** 子会话行：点击打开过程页；状态文案与浮窗共用 lib/subagents 的同一实现 */
export function SubagentRow({ record, sessionId }: { record: SubagentCallRecord; sessionId?: string }) {
  const subagent = useChatStore((s) => sessionId === undefined ? undefined : s.bySession[sessionId]?.subagents.find((state) => state.id === record.childSessionId))
  const activity = useChatStore((s) => sessionId === undefined ? undefined : s.bySession[sessionId]?.subagentActivity[record.childSessionId])
  // 目录里没有记录 = 不可能在跑：Host 先落记录再启动，记录不在只剩「早已结束」一种解释
  const status = subagent === undefined ? '已结束' : subagentStatusText(subagent, activity, Date.now())
  const type = subagent?.type ?? record.type
  const isSkill = isSkillForkType(type)
  const description = subagent?.description ?? ''
  const open = (): void => {
    if (sessionId === undefined) return
    useWorkspaceStore.getState().openSubagent({ sessionId, subagentId: record.childSessionId, title: record.name })
  }
  return (
    <button
      type="button"
      onClick={open}
      aria-label={`打开子智能体 ${record.name} 的过程页`}
      className="group flex w-full min-w-0 items-center rounded-md py-0.5 text-left outline-none focus-visible:bg-muted"
    >
      <TraceLine status={subagent !== undefined && subagent.status === 'running' ? 'running' : undefined} className="w-full">
        <span className={cn('size-2 shrink-0 rounded-full', subagent !== undefined ? subagentDotClass(subagent) : 'bg-muted-foreground/50')} aria-hidden="true" />
        <TraceIcon>
          {isSkill ? <WandSparklesIcon /> : <BotIcon />}
        </TraceIcon>
        <TraceTitle className="shrink-0">{subagentTypeLabel(type)}</TraceTitle>
        {description !== '' && <span className="min-w-0 truncate font-mono text-xs">{description}</span>}
        <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{status}</span>
      </TraceLine>
    </button>
  )
}

/** 合成回合的标注：这个回合由子会话的结果触发（消息上的 origin 随首段落盘，历史同样还原） */
export function SubagentTurnNote({ origin }: { origin: SubagentTurnOrigin }) {
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground select-none">
      <BotIcon className="size-3.5 shrink-0" aria-hidden="true" />
      <span>由子智能体结果触发</span>
      {origin.names.length > 0 && <span className="truncate font-mono">{origin.names.join('、')}</span>}
    </div>
  )
}
