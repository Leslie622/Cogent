/**
 * 子会话过程页（子会话座，`docs/模块/子会话座.md`）：工作区的一种标签，内容是子会话的只读对话流
 * ——与主页同一条渲染链（ConversationStream），运行中逐字直播；顶部仅保留轻量的「隶属于 · <父会话>」
 * 归属行、带悬停提示的同会话兄弟切换箭头（多子智能体时）与运行/排队中的停止钮（无下边框、不重复
 * 标签页里的名字/类型或冗余「已完成 · 用时」文案，对齐 T3 Code 极简顶栏）。只读：没有输入框。
 */
import { useEffect, useState } from 'react'
import { ChevronLeftIcon, ChevronRightIcon, CornerDownRightIcon, SquareIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { MessageScrollerProvider } from '@/components/agent/message-scroller'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { ConversationStream } from '@/features/home/ConversationStream'
import { bindCallRows, flattenSegments, messageDeltas, patchBucket, stopSubagent, useChatStore, watchSubagent, type MessageItem } from '@/stores/chat'
import { subagentFaceState, subagentTitle } from '@/lib/subagents'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import type { SubagentState } from '@/env.d'

const EMPTY_SUBAGENTS: SubagentState[] = []

/** 协议回查结果里的子会话状态（兼容缺省返回仅含 messages 的测试桩） */
function seedSubagentOf(result: { subagent?: SubagentState }): SubagentState | undefined {
  return result.subagent
}

/** 重载时若直播先落了片段、历史快照才补回：将前序历史拼到直播项之前并去重已有 id 与本次激活的输入气泡 */
function mergeSeedWithLive(history: MessageItem[], live: MessageItem[]): MessageItem[] {
  if (live.length === 0) return history
  const liveIds = new Set(live.map((item) => item.id))
  const firstLiveUser = live.find((item) => item.type === undefined && item.role === 'user')
  let filtered = history.filter((item) => !liveIds.has(item.id))
  if (firstLiveUser !== undefined && firstLiveUser.type === undefined) {
    const dupIndex = filtered.findLastIndex(
      (item) => item.type === undefined && item.role === 'user' && item.content === firstLiveUser.content
    )
    if (dupIndex !== -1 && dupIndex >= filtered.length - 2) {
      filtered = [...filtered.slice(0, dupIndex), ...filtered.slice(dupIndex + 1)]
    }
  }
  return [...filtered, ...live]
}

export function SubagentTab({ tab, active }: { tab: Extract<WorkspaceTab, { kind: 'subagent' }>; active: boolean }) {
  const siblings = useChatStore((state) => state.bySession[tab.sessionId]?.subagents ?? EMPTY_SUBAGENTS)
  const subagent = siblings.find((entry) => entry.id === tab.subagentId)
  const parentTitle = useChatStore((state) => state.sessions.find((entry) => entry.id === tab.sessionId)?.title)
  // 目录快照的引用变化 = subagents.updated 到过（回查失败后的重试时机）
  const revision = useChatStore((state) => state.bySession[tab.sessionId]?.subagents)
  const bucket = useChatStore((state) => state.bySession[tab.subagentId])
  const [seedError, setSeedError] = useState<string | null>(null)
  const [seedSubagent, setSeedSubagent] = useState<SubagentState | null>(null)
  const resolvedSubagent = subagent ?? (seedSubagent?.id === tab.subagentId ? seedSubagent : undefined)
  const historyLoaded = bucket?.historyLoaded === true
  const snapshotRetry = resolvedSubagent?.retries?.find((item) => item.status === 'waiting' || item.status === 'retrying')
  const retry = bucket?.runtime.retry ?? bucket?.runtime.compactionRetry ?? snapshotRetry
  // 重载时直播桶尚未建立运行态，结合快照中的活跃重试状态恢复 live 相位与 WorkingLine。
  const running = bucket?.runtime.running === true || retry !== undefined
  const live = running || resolvedSubagent?.status === 'running' || resolvedSubagent?.status === 'queued'

  // 观看登记：在跑的桶保留，卸载时没人看又不在跑即回收
  useEffect(() => watchSubagent(tab.subagentId), [tab.subagentId])

  // 种子：未收齐完整历史才回查转录（无桶或重载错过 run.started 只有半截直播时；失败等目录快照再来时重试）
  useEffect(() => {
    let alive = true
    if (useChatStore.getState().bySession[tab.subagentId]?.historyLoaded === true) return
    void window.cogent.engineRequest('session.subagentMessages', { sessionId: tab.sessionId, subagentId: tab.subagentId }).then(
      (result) => {
        if (!alive) return
        const seeded = seedSubagentOf(result)
        if (seeded !== undefined) setSeedSubagent(seeded)
        // 回查在途期间 run.started / 终态 / 另一份种子已提供完整历史：手里的更新，迟到的转录丢弃
        if (useChatStore.getState().bySession[tab.subagentId]?.historyLoaded === true) return
        // 替换 messages 引用前先冲刷在途流式增量，避免 store 订阅把未落桶的 delta 整批丢弃。
        messageDeltas.flush(tab.subagentId)
        const siblingsSnapshot = useChatStore.getState().bySession[tab.sessionId]?.subagents
        const catalog = siblingsSnapshot ?? (seeded !== undefined ? [seeded] : [])
        const history = bindCallRows(flattenSegments(result.messages), catalog)
        useChatStore.setState((state) => {
          if (state.bySession[tab.subagentId]?.historyLoaded === true) return state
          const effectiveSubagent = seeded ?? siblingsSnapshot?.find((entry) => entry.id === tab.subagentId)
          return patchBucket(state, tab.subagentId, (current) => {
            const messages = mergeSeedWithLive(history, current.messages)
            const lastUser = messages.findLast((item) => item.type === undefined && item.role === 'user')
            const lastTurnUser = messages.findLast((item) => item.type === undefined && item.role === 'user' && item.turnId !== undefined)
            const failedTurnId = effectiveSubagent?.status === 'failed' ? effectiveSubagent.changeTurnId : undefined
            // 仅当末次失败激活的回合身份确已进入转录时才标记末回合失败，避免把上一轮成功回答误标为出错。
            const shouldMarkFailed =
              failedTurnId !== undefined &&
              lastUser !== undefined &&
              lastTurnUser !== undefined &&
              lastTurnUser.type === undefined &&
              lastTurnUser.turnId === failedTurnId &&
              current.turnOutcomes[lastUser.id] === undefined &&
              !current.runtime.running
            return {
              ...current,
              historyLoaded: true,
              messages,
              ...(shouldMarkFailed && {
                turnOutcomes: { ...current.turnOutcomes, [lastUser.id]: 'failed' as const }
              })
            }
          })
        })
        setSeedError(null)
      },
      (cause: unknown) => { if (alive) setSeedError(cause instanceof Error ? cause.message : String(cause)) }
    )
    return () => { alive = false }
  }, [tab.sessionId, tab.subagentId, historyLoaded, revision])

  const lastUser = bucket?.messages.findLast((item) => item.type === undefined && item.role === 'user')
  const lastTurnFailed = lastUser !== undefined && bucket?.turnOutcomes[lastUser.id] === 'failed'
  const bucketError = bucket?.runtime.lastError ?? null
  const subagentFuseError = !running && resolvedSubagent?.status === 'failed' ? resolvedSubagent.lastError ?? null : null
  // 仅当末回合明确标为 failed 且非运行中时，才将失败详情落入 RunTrace；
  // 停止请求被拒（运行中）或新激活未接收输入就失败（末回合未标 failed）时保留页头独立提示，不吞错也不误标旧回合。
  const traceError = !running && lastTurnFailed ? (bucketError ?? subagentFuseError) : null
  const error = seedError ?? (traceError === null ? (bucketError ?? subagentFuseError) : null)
  const lastRunOutcome =
    bucket?.runtime.lastRunOutcome ??
    (!running && lastTurnFailed ? 'failed' : null)
  const siblingIndex = siblings.findIndex((entry) => entry.id === tab.subagentId)
  const prevSibling = siblingIndex > 0 ? siblings[siblingIndex - 1] : undefined
  const nextSibling = siblingIndex >= 0 && siblingIndex < siblings.length - 1 ? siblings[siblingIndex + 1] : undefined

  const switchTo = (target: SubagentState | undefined): void => {
    if (target === undefined) return
    useWorkspaceStore.getState().openSubagent({ sessionId: tab.sessionId, subagentId: target.id, title: subagentTitle(target) }, tab.scopeId)
  }

  return (
    <div className="home-chat flex h-full min-h-0 min-w-0 flex-col" data-subagent-tab={tab.subagentId}>
      <header className="flex min-w-0 items-center gap-2 px-3 py-2 select-none">
        <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5 text-xs text-muted-foreground">
          {resolvedSubagent !== undefined ? (
            <SubagentFace state={subagentFaceState(resolvedSubagent)} color={resolvedSubagent.color} name={resolvedSubagent.type} className="size-5 shrink-0" />
          ) : (
            <SubagentFace state="waiting" name={tab.title} className="size-5 shrink-0 opacity-50" />
          )}
          <CornerDownRightIcon className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">隶属于 · {parentTitle ?? '主会话'}</span>
        </div>
        {(siblings.length > 1 || live) && (
          <div className="flex shrink-0 items-center gap-1">
            {siblings.length > 1 && (
              <div className="flex items-center gap-0.5">
                <Hint tip={prevSibling !== undefined ? `上一个子智能体：${subagentTitle(prevSibling)}` : '没有上一个子智能体'} side="bottom">
                  <span className="inline-flex">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="上一个子智能体"
                      disabled={prevSibling === undefined}
                      onClick={() => switchTo(prevSibling)}
                    >
                      <ChevronLeftIcon className="size-3.5" />
                    </Button>
                  </span>
                </Hint>
                <Hint tip={nextSibling !== undefined ? `下一个子智能体：${subagentTitle(nextSibling)}` : '没有下一个子智能体'} side="bottom">
                  <span className="inline-flex">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="下一个子智能体"
                      disabled={nextSibling === undefined}
                      onClick={() => switchTo(nextSibling)}
                    >
                      <ChevronRightIcon className="size-3.5" />
                    </Button>
                  </span>
                </Hint>
              </div>
            )}
            {/* 排队中的也能停（服务在闸门外直接落定），与会话状态浮窗的停止钮同一口径 */}
            {live && (
              <Button variant="outline" size="xs" onClick={() => void stopSubagent(tab.sessionId, tab.subagentId, live)}>
                <SquareIcon className="size-3" />
                停止
              </Button>
            )}
          </div>
        )}
      </header>
      {error !== null && <div role="alert" className="px-3 py-1.5 text-xs text-destructive">{error}</div>}
      {/* 与对话流同一套滚动壳：TurnGroup 的消息行挂 MessageScrollerItem，必须在这个 Provider 里 */}
      <MessageScrollerProvider defaultScrollPosition="end">
        <ConversationStream
          sessionId={tab.subagentId}
          catalogSessionId={tab.sessionId}
          running={running}
          stopping={bucket?.runtime.stopping === true}
          retry={retry}
          lastRunOutcome={lastRunOutcome}
          lastError={traceError}
          empty={active ? <p className="text-sm text-muted-foreground">还没有消息。</p> : undefined}
        />
      </MessageScrollerProvider>
    </div>
  )
}
