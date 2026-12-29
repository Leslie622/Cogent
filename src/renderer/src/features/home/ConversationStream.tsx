/**
 * 对话流（主页与子会话过程页共用的同一条渲染链，docs/模块/子会话座.md；对照 zcode 的同一个
 * SessionPane，a4b4445141eb SubagentSessionSidePane.tsx:43-61 / V4ChatPane.tsx:152-157）：
 * 滚动壳（MessageScroller，吸底/滚到底部悬浮钮现成）+ 按回合分组的消息（TurnGroup，ZCode 式
 * 两态：过程直播 → 完成收进「用时」轨迹，见 docs/模块/消息呈现.md）+ 对话索引轨道
 * （ConversationIndex，消息流左侧刻度列）。消息源是 chat store 的一个会话桶：主页读活动会话，
 * 过程页读子会话自己的桶（直播事件驱动）。
 *
 * 相位判定：末回合在跑是 live（过程中行逐字直播），否则按该回合的已知终态收进轨迹。运行位由
 * 调用方给——主页取活动会话的选择器，过程页取子会话桶的运行位；两处同源于桶的 runtime。
 *
 * 对话正文是「正文类内容」，按 AGENTS.md 方针 5 在内容容器上 select-text 放开选中。
 * 主会话专属的内容（压缩状态条、截断动作条、产物读取失败提示）由调用方经 children 插在
 * 回合之后；空列表的占位由 empty 给（主页的空态挂在 HomeChat 根节点上，不走这个槽）。
 */
import { useMemo, useRef, type ReactNode } from 'react'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerViewport,
} from '@/components/agent/message-scroller'
import { RevealPacingContext } from '@/components/agent/markdown'
import { HtmlRenderPreviewTheme } from '@/components/agent/html-render/HtmlRenderPreviewTheme'
import { createStreamingRevealPacing } from '@/lib/stream-reveal'
import { EMPTY_MESSAGES, useChatStore, type SessionBucket } from '@/stores/chat'
import { useContentTheme } from '@/lib/theme/content-theme'
import { ConversationIndex } from './ConversationIndex'
import { groupTurns, TurnGroup, type TurnPhase } from './TurnGroup'
import type { MessageLike } from './MessageRow'

const EMPTY_TURN_OUTCOMES: SessionBucket['turnOutcomes'] = {}

/** 回合相位：live 覆盖当前运行；stopped/failed 来自所属用户回合的已知终态，其余 done */
const terminalPhase = (outcome: SessionBucket['runtime']['lastRunOutcome'] | undefined): TurnPhase =>
  outcome === 'stopped' ? 'stopped' : outcome === 'failed' ? 'failed' : 'done'

export function ConversationStream({
  sessionId,
  catalogSessionId = sessionId ?? undefined,
  running,
  stopping,
  retry,
  lastRunOutcome,
  lastError = null,
  empty,
  dock,
  children,
  onRewind,
  rewindDisabled
}: {
  /** 读哪个会话桶的消息：主页是活动会话；过程页是子会话自己的桶 */
  sessionId: string | null
  /** 回合容器查目录、改动清单、产物与文件作用域用的会话：主页与 sessionId 相同；过程页是父会话（子会话的改动回合记在父会话名下） */
  catalogSessionId?: string
  running: boolean
  stopping: boolean
  /** 活跃重试状态（仅用于末回合唯一 WorkingLine 原地展示，无每秒倒计时） */
  retry?: import('@/env.d').RetryState
  lastRunOutcome: SessionBucket['runtime']['lastRunOutcome']
  /** 最近一次失败/操作拒绕的错误文案；只给末回合的 failed 头条折叠体 */
  lastError?: string | null
  /** 没有任何回合时渲染的占位 */
  empty?: ReactNode
  /** 停靠在滚动流末尾的输入卡（HomeChat 传入）；面板占位或只读流时不传 */
  dock?: ReactNode
  /** 挂在回合之后的主会话专属内容 */
  children?: ReactNode
  /** 从这里重新开始：主页活动会话传，子会话过程页不传（只读） */
  onRewind?: (message: MessageLike) => void
  rewindDisabled?: boolean
}) {
  const messages = useChatStore(
    (s) => s.bySession[sessionId ?? '']?.messages ?? EMPTY_MESSAGES
  )
  const turnOutcomes = useChatStore(
    (s) => s.bySession[sessionId ?? '']?.turnOutcomes ?? EMPTY_TURN_OUTCOMES
  )
  // 按明暗编译的主题变量挂消息流容器，extraCss 与文件预览共享。
  const themeProps = useContentTheme()

  // 结果属于用户回合；新提问只改变当前live，不能把旧中止/失败改成done。
  // 仅末尾无user兜底组沿用会话最近结果，其他未知结果默认done。
  const turns = groupTurns(messages)
  // 索引只预览已完成回合的末段回答；工具间已封段的正文也不能冒充最终回答。
  const indexAnswers = new Map<string, string>()
  for (const turn of turns) {
    // 合成回合的边界条目（hidden）不是提问：不进对话索引
    if (turn.user === undefined || turn.user.hidden === true || (turn === turns.at(-1) && running) || terminalPhase(turnOutcomes[turn.user.id]) !== 'done') continue
    const answer = turn.items.findLast((item) => item.type === undefined && item.role === 'assistant' && !item.placeholder && item.content.trim() !== '')
    if (answer !== undefined && answer.type === undefined) indexAnswers.set(turn.user.id, answer.content)
  }
  const index = useRef<{ messages: MessageLike[]; answers: Map<string, string> }>({ messages: [], answers: new Map() })
  const users = messages.filter((item): item is MessageLike => item.type === undefined && item.role === 'user' && item.hidden !== true)
  if (index.current.messages.length !== users.length || users.some((item, position) => item !== index.current.messages[position])) index.current.messages = users
  if (indexAnswers.size !== index.current.answers.size || [...indexAnswers].some(([id, answer]) => index.current.answers.get(id) !== answer)) index.current.answers = indexAnswers
  // 段间排期接力种子：随会话桶更换（切会话时消息全部重挂，旧段排期自然作废）
  const revealPacing = useMemo(() => createStreamingRevealPacing(), [sessionId])

  return (
    <RevealPacingContext.Provider value={revealPacing}>
    <MessageScroller className="chat-scroller min-h-0 flex-1">
      <MessageScrollerViewport className="chat-viewport" data-chat-dock={dock !== undefined ? '' : undefined}>
        {/* select-text：对话正文是正文类内容（AGENTS.md 方针 5 的首个放开点）。
            放开区里的 chrome 行在行上收回 select-none（TraceLine 轨迹行族 /
            用量行 / 时间戳）—— 放开的是正文，不是行头。
            正文与输入框共用 chat-column，索引仅使用列外留白；留白不足时收起，
            不靠正文单侧 padding 给索引让位，避免正文与输入框中心线错开。
            回合 = 视觉单元：外层 gap-6 雔回合，回合内 gap-3 紧凑成组。顶层
            条目（user/终答/live 过程行）挂 scroller item 供刻度/定位按
            messageId 查表；终态折叠体内的过程条目不挂 —— content-visibility
            会扰动开合动画的轨道分母（见 TurnGroup 终态分支）。
            列宽的容器单位（cqw）以最近的 .home-chat 尺寸容器解析：过程页的根节点
            也带这个类，列宽才按面板的实际宽度算 */}
        <MessageScrollerContent role="presentation" className="gap-0">
          <div data-slot="chat-stack" className="flex min-w-0 flex-1 flex-col">
            <div
              role="log"
              aria-relevant="additions"
              data-content-theme
              {...themeProps}
              className="chat-column flex flex-1 flex-col gap-6 py-6 select-text"
            >
            {/* 可视化预览器按正文此刻的主题截图；挂在列内才读得到内容主题的变量 */}
            <HtmlRenderPreviewTheme />
          {turns.length === 0 && empty}
          {turns.map((turn) => (
            // key：user 有则用 user；无 user 头组取首项 id（保留式下压缩条
            // 原位成组、可多条并存，静态 'head' 会撞 key；无 user 的组结构上
            // 必有首项 —— 压缩条组带 bar、尾部兜底组先 push 再填 items）
            <div key={turn.user?.id ?? turn.items[0].id} className="flex min-w-0 flex-col gap-3">
              <TurnGroup
                sessionId={catalogSessionId ?? undefined}
                turn={turn}
                phase={turn === turns.at(-1) && running
                  ? 'live'
                  : terminalPhase(turn.user !== undefined
                    ? turnOutcomes[turn.user.id]
                    : turn === turns.at(-1) ? lastRunOutcome : undefined)}
                error={turn === turns.at(-1) ? lastError : undefined}
                stopping={turn === turns.at(-1) && stopping}
                retry={turn === turns.at(-1) ? retry : undefined}
                onRewind={onRewind}
                rewindDisabled={rewindDisabled}
              />
            </div>
          ))}
          {children}
            </div>
            {dock !== undefined && (
              <div data-slot="chat-dock" className="sticky bottom-0 z-20 shrink-0 [overflow-anchor:none]">
                <div className="pointer-events-none absolute inset-x-0 bottom-full">
                  <MessageScrollerButton />
                </div>
                {dock}
              </div>
            )}
          </div>
        </MessageScrollerContent>
      </MessageScrollerViewport>
      {/* 索引轨道只标注内容消息（工具卡不是刻度目标，过滤掉） */}
      <ConversationIndex messages={index.current.messages} answers={index.current.answers} />
      {/* 非底部时浮现的"滚到底部"圆钮，message-scroller 现成；输入卡停靠时改随停靠层 */}
      {dock === undefined && <MessageScrollerButton />}
    </MessageScroller>
    </RevealPacingContext.Provider>
  )
}
