/**
 * 子会话过程页（子会话座，`docs/模块/子会话座.md` §3.12）：工作区的一种标签，内容是子会话的
 * 只读转录、实时活动、该激活的改动条，以及「停止 / 发消息」两个动作（技能 fork 是一次性的，没有发消息）。一个子会话一个标签
 * （`workspace.openSubagent` 同键去重），从会话状态浮窗或对话里的行打开。
 *
 * 转录经 `session.subagentMessages` 回查（归属由父会话校验）。整棵树（含孙代）的快照都在根会话的
 * 同一份目录里，所以这里读的会话桶与对话里的行同源；孙代的行在本页里照常显示，点开是它自己的过程页。
 * 重取时机有两处：目录快照变化（状态迁移），以及本子会话的实时活动换了轮次或换了工具——
 * 子会话连跑几分钟工具时状态不变，但转录里已经多出工具调用与整轮回答。
 * 子会话的审批与提问仍上浮父会话面板（这里不出现裁决入口）。
 */
import { useEffect, useMemo, useState } from 'react'
import { BotIcon, SendIcon, SquareIcon, WandSparklesIcon } from 'lucide-react'
import { cn } from 'cn'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport
} from '@/components/agent/message-scroller'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { TurnGroup, groupTurns } from '@/features/home/TurnGroup'
import { TurnChangesBar } from '@/features/home/files/TurnChangesBar'
import { FileLinkContext } from '@/features/files/FileLink'
import { flattenSegments, useChatStore } from '@/stores/chat'
import { isSkillForkType, subagentDotClass, subagentStatusText, subagentTypeLabel } from '@/lib/subagents'
import { useContentTheme } from '@/lib/theme/content-theme'
import type { WorkspaceTab } from '@/stores/workspace'
import type { ChatMessage, SubagentActivity } from '@/env.d'

/** 会改动转录的活动位：轮次、正在跑的工具。正文尾部不算——流式正文要等整条消息落盘才进转录 */
function transcriptKey(activity: SubagentActivity | undefined): string {
  return `${activity?.turn ?? ''}|${activity?.tool?.name ?? ''}|${activity?.tool?.summary ?? ''}`
}

export function SubagentTab({ tab, active }: { tab: Extract<WorkspaceTab, { kind: 'subagent' }>; active: boolean }) {
  const subagent = useChatStore((state) => state.bySession[tab.sessionId]?.subagents.find((entry) => entry.id === tab.subagentId))
  const activity = useChatStore((state) => state.bySession[tab.sessionId]?.subagentActivity[tab.subagentId])
  // 目录快照的引用变化 = subagents.updated 到过
  const revision = useChatStore((state) => state.bySession[tab.sessionId]?.subagents)
  const themeProps = useContentTheme()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const running = subagent?.status === 'running' || subagent?.status === 'queued'
  const queued = subagent?.status === 'queued'
  // 技能 fork（技能座 context: fork）：一次性的子会话，不给发消息入口
  const isSkill = subagent !== undefined && isSkillForkType(subagent.type)
  const structural = transcriptKey(activity)

  useEffect(() => {
    let alive = true
    void window.cogent.engineRequest('session.subagentMessages', { sessionId: tab.sessionId, subagentId: tab.subagentId }).then(
      (result) => { if (alive) { setMessages(result.messages); setError(null) } },
      (cause: unknown) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)) }
    )
    return () => { alive = false }
  }, [tab.sessionId, tab.subagentId, revision, structural])

  const items = useMemo(() => flattenSegments(messages), [messages])
  const turns = useMemo(() => groupTurns(items), [items])
  // 该激活的改动条：子会话的改动记在根会话名下、回合 id 为 sub:<子会话 id>:<序号>
  const changeScope = useMemo(
    () => subagent?.changeTurnId === undefined ? null : { sessionId: tab.sessionId, turnId: subagent.changeTurnId, refs: [] },
    [subagent?.changeTurnId, tab.sessionId]
  )

  const stop = (): void => {
    void window.cogent.engineRequest('session.subagentInterrupt', { sessionId: tab.sessionId, subagentId: tab.subagentId }).catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause))
    })
  }

  const send = async (): Promise<void> => {
    const message = draft.trim()
    if (message === '' || sending) return
    setSending(true)
    try {
      await window.cogent.engineRequest('session.subagentSend', { sessionId: tab.sessionId, subagentId: tab.subagentId, message })
      setDraft('')
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-subagent-tab={tab.subagentId}>
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className={cn('size-2 shrink-0 rounded-full', subagent !== undefined ? subagentDotClass(subagent) : 'bg-muted-foreground/50')} aria-hidden="true" />
        {isSkill ? <WandSparklesIcon className="size-4 shrink-0 text-muted-foreground" /> : <BotIcon className="size-4 shrink-0 text-muted-foreground" />}
        <span className="min-w-0 shrink-0 text-sm font-medium">{subagent?.name ?? tab.title}</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {subagent !== undefined ? `${subagentTypeLabel(subagent.type)} · ${subagent.description}` : '子会话'}
        </span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
          {subagent !== undefined ? subagentStatusText(subagent, activity, Date.now()) : ''}
        </span>
        {running && (
          <Button variant="outline" size="xs" onClick={stop} disabled={queued}>
            <SquareIcon className="size-3" />
            停止
          </Button>
        )}
      </header>
      {error !== null && <div role="alert" className="border-b border-border px-3 py-1.5 text-xs text-destructive">{error}</div>}
      {/* 与对话流同一套滚动壳：TurnGroup 的消息行挂 MessageScrollerItem，必须在这个 Provider 里 */}
      <MessageScrollerProvider defaultScrollPosition="end">
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport>
            <MessageScrollerContent data-content-theme {...themeProps} className="chat-column gap-6 py-6 select-text">
              {turns.length === 0 ? (
                <p className="text-sm text-muted-foreground">{active ? '还没有消息。' : ''}</p>
              ) : (
                turns.map((turn) => (
                  <div key={turn.user?.id ?? turn.items[0].id} className="flex min-w-0 flex-col gap-3">
                    <TurnGroup turn={turn} phase="done" sessionId={tab.sessionId} />
                  </div>
                ))
              )}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>
      {changeScope !== null && (
        <div className="border-t border-border px-3 py-2">
          <FileLinkContext.Provider value={changeScope}>
            <TurnChangesBar />
          </FileLinkContext.Provider>
        </div>
      )}
      {isSkill ? (
        // 技能 fork 是一次性的子会话：结束后没有可续聊的定义，不发消息入口
        <div className="border-t border-border px-3 py-2 text-xs text-muted-foreground">一次性的技能执行，结束后不能续聊；要再做一次就在对话里重新调用该技能。</div>
      ) : (
        <div className="border-t border-border p-2">
          <div className="flex items-end gap-2">
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                // Enter 发消息，Shift+Enter 换行（与输入区同一习惯）
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void send()
                }
              }}
              rows={1}
              placeholder={`给 ${subagent?.name ?? '子智能体'} 发消息（空闲时即开始新的一轮）`}
              className="max-h-32 min-h-8 resize-none py-1.5 text-sm"
            />
            <Button variant="outline" size="sm" onClick={() => void send()} disabled={draft.trim() === '' || sending} aria-label="发送">
              <SendIcon className="size-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
