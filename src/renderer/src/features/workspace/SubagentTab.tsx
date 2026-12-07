/**
 * 子会话过程页（子会话座，`docs/模块/子会话座.md`）：工作区的一种标签，内容是子会话的只读对话流
 * ——与主页同一条渲染链（ConversationStream），运行中逐字直播；页头一行是脸谱、名字、类型、描述、
 * 状态与停止钮。只读：没有输入框（对照 zcode 的只读子会话面板，a4b4445141eb SessionPane.tsx:6372），
 * 要指挥子智能体回对话里说。一个子会话一个标签（`workspace.openSubagent` 同键去重），从会话状态
 * 浮窗或对话里的行打开。
 *
 * 消息在子会话自己的会话桶里（stores/chat/subagent-stream.ts：直播事件驱动，激活结束以权威转录
 * 整段替换）。没有桶（从没直播过，或桶已回收）时经 `session.subagentMessages` 回查一次做种子；
 * 回查在途期间直播开了头或终态到了，迟到的转录就丢弃。整棵树（含孙代）的目录都在根会话的同一份
 * 快照里，所以这里读的会话桶与对话里的行同源；孙代的行在本页里照常显示，点开是它自己的过程页。
 * 子会话的审批与提问仍上浮父会话面板（这里不出现裁决入口）。
 *
 * 回合身份是本次激活的改动回合（sub-<子会话 id>-<序号>），记在父会话名下：本轮改动条、产物与文件入口
 * 的作用域都按它查父会话的桶（与对话流同一套 TurnGroup）；文件服务据此回到子会话的转录取来源。
 * 只读流：用户气泡不出编辑入口（ReadOnlyStreamContext）。
 *
 * 根节点带 `.home-chat`：正文列宽（.chat-column）按容器单位算，尺寸容器就取这个面板。工作区面板
 * 挂在主页的容器之外，没有它列宽会按视口算、比面板宽（右侧被裁）。
 */
import { useEffect, useState } from 'react'
import { SquareIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { MessageScrollerProvider } from '@/components/agent/message-scroller'
import { SubagentFace } from '@/components/agent/subagent-face'
import { ConversationStream } from '@/features/home/ConversationStream'
import { flattenSegments, patchBucket, stopSubagent, useChatStore, watchSubagent } from '@/stores/chat'
import { subagentFaceState, subagentStatusText, subagentTypeLabel } from '@/lib/subagents'
import type { WorkspaceTab } from '@/stores/workspace'

export function SubagentTab({ tab, active }: { tab: Extract<WorkspaceTab, { kind: 'subagent' }>; active: boolean }) {
  const subagent = useChatStore((state) => state.bySession[tab.sessionId]?.subagents.find((entry) => entry.id === tab.subagentId))
  const activity = useChatStore((state) => state.bySession[tab.sessionId]?.subagentActivity[tab.subagentId])
  // 目录快照的引用变化 = subagents.updated 到过（回查失败后的重试时机）
  const revision = useChatStore((state) => state.bySession[tab.sessionId]?.subagents)
  const bucket = useChatStore((state) => state.bySession[tab.subagentId])
  const [seedError, setSeedError] = useState<string | null>(null)
  const hasBucket = bucket !== undefined
  // 直播的运行位（桶里）与目录里的状态取并：run.started 还没到、目录已说在跑，也要按直播呈现
  const running = bucket?.runtime.running === true
  const live = running || subagent?.status === 'running' || subagent?.status === 'queued'

  // 观看登记：在跑的桶保留，卸载时没人看又不在跑即回收
  useEffect(() => watchSubagent(tab.subagentId), [tab.subagentId])

  // 种子：没有桶才回查转录（每打开一次至多一次；失败等目录快照再来时重试）
  useEffect(() => {
    let alive = true
    if (useChatStore.getState().bySession[tab.subagentId] !== undefined) return
    void window.cogent.engineRequest('session.subagentMessages', { sessionId: tab.sessionId, subagentId: tab.subagentId }).then(
      (result) => {
        if (!alive) return
        // 回查在途期间直播开了头，或别的回查先落了桶：手里的更新，迟到的转录丢弃
        if (useChatStore.getState().bySession[tab.subagentId] !== undefined) return
        useChatStore.setState((state) => patchBucket(state, tab.subagentId, (empty) => ({ ...empty, messages: flattenSegments(result.messages) })))
        setSeedError(null)
      },
      (cause: unknown) => { if (alive) setSeedError(cause instanceof Error ? cause.message : String(cause)) }
    )
    return () => { alive = false }
  }, [tab.sessionId, tab.subagentId, hasBucket, revision])

  const error = seedError ?? bucket?.runtime.lastError ?? null
  const detail = subagent !== undefined ? `${subagentTypeLabel(subagent.type)} · ${subagent.description}` : '子会话'

  return (
    <div className="home-chat flex h-full min-h-0 min-w-0 flex-col" data-subagent-tab={tab.subagentId}>
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        {subagent !== undefined ? (
          <SubagentFace state={subagentFaceState(subagent)} color={subagent.color} name={subagent.type} className="size-5" />
        ) : (
          // 目录里还没这条记录（父会话的桶没加载）：中性脸占位
          <SubagentFace state="waiting" name={tab.title} className="size-5 opacity-50" />
        )}
        <span className="min-w-0 shrink-0 text-sm font-medium">{subagent?.name ?? tab.title}</span>
        {/* 窄面板下描述截断：整句放悬停提示里（Hint，不用原生 title） */}
        <Hint tip={detail}>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{detail}</span>
        </Hint>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
          {subagent !== undefined ? subagentStatusText(subagent, activity, Date.now()) : ''}
        </span>
        {/* 排队中的也能停（服务在闸门外直接落定），与会话状态浮窗的停止钮同一口径 */}
        {live && (
          <Button variant="outline" size="xs" onClick={() => void stopSubagent(tab.sessionId, tab.subagentId)}>
            <SquareIcon className="size-3" />
            停止
          </Button>
        )}
      </header>
      {error !== null && <div role="alert" className="border-b border-border px-3 py-1.5 text-xs text-destructive">{error}</div>}
      {/* 与对话流同一套滚动壳：TurnGroup 的消息行挂 MessageScrollerItem，必须在这个 Provider 里 */}
      <MessageScrollerProvider defaultScrollPosition="end">
        <ConversationStream
          sessionId={tab.subagentId}
          catalogSessionId={tab.sessionId}
          running={running}
          stopping={bucket?.runtime.stopping === true}
          lastRunOutcome={bucket?.runtime.lastRunOutcome ?? null}
          readOnly
          empty={active ? <p className="text-sm text-muted-foreground">还没有消息。</p> : undefined}
        />
      </MessageScrollerProvider>
    </div>
  )
}
