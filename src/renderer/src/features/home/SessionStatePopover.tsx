/**
 * 会话状态浮窗（子会话座，2026-12-05 用户定调）：对话头右侧的「会话状态」钮取代原来的
 * 「更多」占位钮，点开浮窗看两组会话状态——子智能体与待办。两者都属「会话状态」而非
 * 消息流，收在一处（原先右上角的待办浮卡 `TodoStrip` 随之撤下）。
 *
 * 数据：读活动会话桶的 subagents / subagentActivity / todos（子会话快照随
 * `subagents.updated` 整段替换，实时活动经 `subagents.activity` 节流下发）。
 * 动作：点子会话行打开（或聚焦）它的过程页；运行中的行有停止钮；其余纯展示。
 * 排版沿 `ContextIndicator` 浮卡配方：主文案 + 次行 muted + `border-t` 分组。
 */
import { useState } from 'react'
import {
  IconCircleCheckFilled,
  IconCircleDashed,
  IconListDetails,
  IconListCheck,
  IconPlayerStop,
  IconProgress,
  IconUsersGroup
} from '@tabler/icons-react'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { SubagentFace } from '@/components/agent/subagent-face'
import { useLiveNow } from '@/hooks/use-live-now'
import { stopSubagent, useChatStore } from '@/stores/chat'
import { useWorkspaceStore } from '@/stores/workspace'
import { CHROME_HOVER } from '@/lib/chrome'
import { subagentFaceState, subagentStatusText, subagentTitle, subagentTypeLabel } from '@/lib/subagents'
import type { SubagentActivity, SubagentState, TodoItem } from '@/env.d'

/** 浮窗默认只列前 5 行子智能体，余下展开 */
const SUBAGENT_PREVIEW = 5
/** 稳定的空数组（zustand v5 严格相等下选择器里写 `?? []` 会死循环，约定 §1.2-8） */
const EMPTY_SUBAGENTS: SubagentState[] = []
const EMPTY_TODOS: TodoItem[] = []
const EMPTY_ACTIVITY: Record<string, SubagentActivity> = {}

function StatusIcon({ status }: { status: TodoItem['status'] }) {
  // 与原先 TodoStrip 同一配方：完成绿勾实色、进行中深色、待办虚线圈
  if (status === 'completed') return <IconCircleCheckFilled className="size-4 shrink-0 text-emerald-600" />
  if (status === 'in_progress') return <IconProgress className="size-4 shrink-0 text-foreground" />
  return <IconCircleDashed className="size-4 shrink-0 text-muted-foreground" />
}

function TodoRow({ item }: { item: TodoItem }) {
  return (
    <div className="flex min-w-0 items-center gap-2 py-0.5">
      <StatusIcon status={item.status} />
      <span className={cn('truncate text-sm', item.status === 'completed' ? 'text-muted-foreground line-through' : 'text-foreground')}>
        {item.content}
      </span>
    </div>
  )
}

/** 分组标题：小字 muted，与正文拉开一层 */
function GroupTitle({ icon, label, count }: { icon: React.ReactNode; label: string; count?: string }) {
  return (
    <div className="flex items-center gap-1.5">
      {icon}
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {count !== undefined && <span className="text-xs tabular-nums text-muted-foreground">{count}</span>}
    </div>
  )
}

export function SessionStatePopover() {
  const sessionId = useChatStore((s) => s.activeSessionId ?? undefined)
  const subagents = useChatStore((s) => (sessionId === undefined ? EMPTY_SUBAGENTS : s.bySession[sessionId]?.subagents ?? EMPTY_SUBAGENTS))
  const activity = useChatStore((s) => (sessionId === undefined ? EMPTY_ACTIVITY : s.bySession[sessionId]?.subagentActivity ?? EMPTY_ACTIVITY))
  const todos = useChatStore((s) => (sessionId === undefined ? EMPTY_TODOS : s.bySession[sessionId]?.todos ?? EMPTY_TODOS))
  const [expanded, setExpanded] = useState(false)
  const [open, setOpen] = useState(false)

  const running = subagents.filter((subagent) => subagent.status === 'running')
  const now = useLiveNow(open && subagents.some((s) => s.status === 'running' || s.status === 'queued'))
  // 运行中优先、最近活动在前；已结束的技能 fork 排在已结束的子智能体之后（一次性的执行，不挤占预览位）
  const ordered = [...subagents].sort((a, b) => {
    const rank = (state: SubagentState): number =>
      state.status === 'running' ? 0 : state.status === 'queued' ? 1 : state.skill !== undefined ? 3 : 2
    const byRank = rank(a) - rank(b)
    if (byRank !== 0) return byRank
    return (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt)
  })
  const visible = expanded ? ordered : ordered.slice(0, SUBAGENT_PREVIEW)
  const todoDone = todos.filter((todo) => todo.status === 'completed').length
  const activeTodos = todos.some((todo) => todo.status !== 'completed')
  const somethingLive = running.length > 0 || activeTodos || todos.some((todo) => todo.status === 'in_progress')

  const openSubagent = (subagent: SubagentState): void => {
    if (sessionId === undefined) return
    useWorkspaceStore.getState().openSubagent({ sessionId, subagentId: subagent.id, title: subagentTitle(subagent) })
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="icon-sm" className={cn(CHROME_HOVER, 'relative')} aria-label="会话状态" />
        }
      >
        <IconListDetails className="size-4" />
        {/* 呼吸点：有在跑的子会话或未完成的待办时提示「有进行中的会话状态」；
            草稿态（无会话桶）不亮 */}
        {sessionId !== undefined && somethingLive && (
          <span className="absolute top-1 right-1 size-1.5 animate-pulse rounded-full bg-emerald-500" aria-hidden="true" />
        )}
      </PopoverTrigger>
      <PopoverContent align="end" side="bottom" sideOffset={8} className="w-80 gap-0 p-0">
        {subagents.length === 0 && todos.length === 0 ? (
          <div className="px-3.5 py-3 text-sm text-muted-foreground">
            {sessionId === undefined ? '新聊天还没有会话状态。' : '这个会话还没有子智能体或待办。'}
          </div>
        ) : (
          <>
            {subagents.length > 0 && (
              <div className="px-2.5 py-3">
                <GroupTitle
                  icon={<IconUsersGroup className="size-4 text-muted-foreground" />}
                  label="子智能体"
                  count={running.length > 0 ? `运行中 ${running.length}` : undefined}
                />
                <div className="mt-1.5 flex flex-col">
                  {visible.map((subagent) => {
                    const live = activity[subagent.id] ?? (subagent.status === 'running' ? subagent.activity : undefined)
                    const isRunning = subagent.status === 'running' || subagent.status === 'queued'
                    return (
                      <div
                        key={subagent.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => openSubagent(subagent)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            openSubagent(subagent)
                          }
                        }}
                        className="group flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 outline-hidden transition-colors duration-(--hover-transition-duration) hover:bg-accent focus-visible:bg-accent"
                      >
                        <SubagentFace
                          state={subagentFaceState(subagent)}
                          color={subagent.color}
                          name={subagent.type}
                          className="size-5"
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          {/* 标题是任务概要（模型面的名字只是收件地址，不上界面），类型名跟在旁边 */}
                          <span className="flex min-w-0 items-baseline gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">{subagentTitle(subagent)}</span>
                            <span className="shrink-0 text-xs text-muted-foreground">{subagentTypeLabel(subagent.type)}</span>
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {subagentStatusText(subagent, live, now)}
                          </span>
                        </span>
                        {isRunning && sessionId !== undefined && (
                          <Hint tip="停止" side="left">
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`停止 ${subagentTitle(subagent)}`}
                              className="shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-accent focus-visible:bg-accent focus-visible:opacity-100"
                              onClick={(event) => {
                                event.stopPropagation()
                                // 与过程页的停止钮同一入口：先乐观置停止位，终态消费；拒绝的原因落子会话桶的错误条
                                void stopSubagent(sessionId, subagent.id)
                              }}
                            >
                              <IconPlayerStop className="size-4" />
                            </Button>
                          </Hint>
                        )}
                      </div>
                    )
                  })}
                  {ordered.length > SUBAGENT_PREVIEW && (
                    <Button variant="ghost" size="sm" className="mt-0.5 justify-start text-xs text-muted-foreground hover:bg-accent" onClick={() => setExpanded((value) => !value)}>
                      {expanded ? '收起' : `展开其余 ${ordered.length - SUBAGENT_PREVIEW} 个`}
                    </Button>
                  )}
                </div>
              </div>
            )}
            {todos.length > 0 && (
              <div className={cn('px-2.5 py-3', subagents.length > 0 && 'border-t')}>
                <GroupTitle
                  icon={<IconListCheck className="size-4 text-muted-foreground" />}
                  label="待办"
                  count={`${todoDone}/${todos.length}`}
                />
                <div className="mt-1.5 max-h-56 overflow-y-auto">
                  {todos.map((todo, index) => (
                    <TodoRow key={`${index}-${todo.content}`} item={todo} />
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
