/**
 * 主要区（区域代号见 AGENTS.md）会话本体：单段滚动视口 ——
 *   ① 对话流：MessageScroller（@shadcn/react）—— 吸底/滚到底部悬浮钮现成；
 *      消息按回合分组渲染（TurnGroup，ZCode 式两态：过程直播 → 完成收进
 *      「用时」轨迹，见 docs/模块/消息呈现.md）；消息源是 useChatStore
 *      （引擎事件流驱动，流式占位 id='streaming' 由 store 维护）。
 *      对话正文是"正文类内容"，按 AGENTS.md 方针 5 在内容容器上 select-text 放开选中
 *   ② 输入框：shadcn AI 组件（components/ui/input-group）—— 发送组合键按
 *      设置页「发送快捷键」分流（缺省 Enter 发送、Shift+Enter 换行；中文
 *      输入法组词中不误发，判 isComposing）、
 *      流式中发送钮变停止钮（agent.abort）
 * 输入卡不是视口外的兄弟节点，而是滚动内容末尾的 sticky dock（zcode 同做法）：
 * 视口铺到输入卡下沿，消息从半透明卡片后面滚过。因此卡片高度自然计入滚动范围，
 * 末条消息总能滚到卡片上方，流底工作行的尾距也随之取到卡片下沿。
 * 审批 / 提问 / 计划 / 信息请求面板仍占视口外的输入位，不进 dock。
 * 会话头（标题 + 更多 + 标签页区展开入口）不在本组件：它挂在应用头部的中块
 * （ChatHeader，由 AppHeader 渲染），与侧栏块、标签页块同处一行。
 * 会话视图的自成一域单元已拆至同目录单文件：回合容器（TurnGroup，内含分组/
 * 切分/聚合，复用 MessageRow）、单条消息（MessageRow，导出 UsageLine/MessageLike）、
 * 对话索引轨道（ConversationIndex，消息流左侧刻度列）、模型下拉（ModelMenu，
 * 内嵌思考力度滑杆 ThinkingSlider）、上下文指示器（ContextIndicator）。
 * 项目回显走 project store（真数据）。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconArrowUp,
  IconDeviceDesktop,
  IconPlayerPlayFilled,
  IconSquare,
  IconStack2Filled,
} from '@tabler/icons-react'
import { Hint } from '@/components/Hint'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import {
  InputGroup,
  InputGroupAddon,
} from '@/components/ui/input-group'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/agent/message-scroller'
import { RevealPacingContext } from '@/components/agent/markdown'
import { createStreamingRevealPacing } from '@/lib/stream-reveal'
import { useHomeStore, type HomeSession } from '@/stores/home'
import { bindChatDraft, chatDraftId, EMPTY_DRAFT, useAttachmentStore, type Draft } from '@/stores/attachments'
import { AttachmentRejections } from './AttachmentRejections'
import { AttachmentMenu } from './AttachmentMenu'
import { ATTACHMENT_LIMITS, formatAttachmentBytes } from '@shared/attachments'
import { AttachmentCards, isReferenceOnlyAttachment } from './AttachmentCards'
import { unwrapIpcError } from '@/lib/ipc'
import {
  EMPTY_MESSAGES,
  isChatSubmissionPending,
  selectRunning,
  selectStopping,
  selectLastRunOutcome,
  selectCompacting,
  selectTruncated,
  useChatStore,
  type SessionBucket,
} from '@/stores/chat'
import { useProjectStore } from '@/stores/project'
import { ProjectPicker } from './ProjectPicker'
import { ApprovalPanel } from './ApprovalPanel'
import { PermissionMenu } from './PermissionMenu'
import { PlanToggle } from './PlanToggle'
import { TodoStrip } from './TodoStrip'
import { QuestionPanel } from './QuestionPanel'
import { PlanPanel } from './PlanPanel'
import { ElicitationPanel } from './ElicitationPanel'
import { findActiveModel, useEngineStore, type SendShortcut } from '@/stores/engine'
import { SearchNavigator } from './search/SearchNavigator'
import { ConversationIndex } from './ConversationIndex'
import { ModelMenu } from './ModelMenu'
import { ContextIndicator } from './ContextIndicator'
import { useContentTheme } from '@/lib/theme/content-theme'
import type { MessageLike } from './MessageRow'
import { groupTurns, TurnGroup, type TurnPhase } from './TurnGroup'
import { RenameChatDialog } from './RenameChatDialog'
import { useUiStore } from '@/stores/ui'
import { ComposerLexicalEditor, type LocalSlashAction } from './composer/ComposerLexicalEditor'
import { prepareComposerSubmission } from './composer/commands'
import { ENTITY_SENTINEL, type ComposerEntity } from '../../lib/composer/types'

// ConversationIndex/ModelMenu 经本文件取消息渲染形状 —— 再导出保持既有导入路径
export type { MessageLike } from './MessageRow'

const EMPTY_TURN_OUTCOMES: SessionBucket['turnOutcomes'] = {}

/** 对话流：消息源 = chat store 活动会话（引擎事件流驱动，含流式占位与工具卡行），
    渲染期按回合分组（TurnGroup 管两态呈现）。截断动作条挂在消息末尾
    （stopReason=length 是正常结束的附属信息，不是错误）；运行/操作失败
    （lastError）不进对话流，App 层 useErrorToast 弹 toast 呈现 */
// dock：停在滚动流末尾的输入卡（HomeChat 传入）；面板占位时不传。
const ChatMessages = memo(function ChatMessages({ dock }: { dock?: ReactNode }) {
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const messages = useChatStore(
    (s) => s.bySession[activeSessionId ?? '']?.messages ?? EMPTY_MESSAGES
  )
  const turnOutcomes = useChatStore(
    (s) => s.bySession[s.activeSessionId ?? '']?.turnOutcomes ?? EMPTY_TURN_OUTCOMES
  )
  // 按明暗编译的主题变量挂消息流容器，extraCss 与文件预览共享。
  const themeProps = useContentTheme()
  const running = useChatStore(selectRunning)
  const stopping = useChatStore(selectStopping)
  const lastRunOutcome = useChatStore(selectLastRunOutcome)
  const truncated = useChatStore(selectTruncated)
  // 压缩进行中：started→completed 窗口，消息流内状态条
  const compacting = useChatStore(selectCompacting)
  const outputHistoryError = useChatStore((state) => activeSessionId === null ? undefined : state.bySession[activeSessionId]?.outputErrors.history)

  // 结果属于用户回合；新提问只改变当前live，不能把旧中止/失败改成done。
  // 仅末尾无user兜底组沿用会话最近结果，其他未知结果默认done。
  const turns = groupTurns(messages)
  const terminalPhase = (outcome: SessionBucket['runtime']['lastRunOutcome'] | undefined): TurnPhase =>
    outcome === 'stopped' ? 'stopped' : outcome === 'failed' ? 'failed' : 'done'
  // 索引只预览已完成回合的末段回答；工具间已封段的正文也不能冒充最终回答。
  const indexAnswers = new Map<string, string>()
  for (const turn of turns) {
    if (turn.user === undefined || (turn === turns.at(-1) && running) || terminalPhase(turnOutcomes[turn.user.id]) !== 'done') continue
    const answer = turn.items.findLast((item) => item.type === undefined && item.role === 'assistant' && !item.placeholder && item.content.trim() !== '')
    if (answer !== undefined && answer.type === undefined) indexAnswers.set(turn.user.id, answer.content)
  }
  const index = useRef<{ messages: MessageLike[]; answers: Map<string, string> }>({ messages: [], answers: new Map() })
  const users = messages.filter((item): item is MessageLike => item.type === undefined && item.role === 'user')
  if (index.current.messages.length !== users.length || users.some((item, position) => item !== index.current.messages[position])) index.current.messages = users
  if (indexAnswers.size !== index.current.answers.size || [...indexAnswers].some(([id, answer]) => index.current.answers.get(id) !== answer)) index.current.answers = indexAnswers
  // 段间排期接力种子：随活动会话更换（切会话时消息全部重挂，旧段排期自然作废）
  const revealPacing = useMemo(() => createStreamingRevealPacing(), [activeSessionId])
  // 截断动作条两个按钮之间的悬停滑动（2026-11-28）；由外观「开启滑动动画」全局控制
  const bannerSlide = useHoverSlide()

  return (
    <RevealPacingContext.Provider value={revealPacing}>
    <MessageScroller className="chat-scroller min-h-0 flex-1">
      <MessageScrollerViewport className="chat-viewport" data-chat-dock={dock !== undefined ? '' : undefined}>
        {/* select-text：对话正文是正文类内容（AGENTS.md 方针 5 的首个放开点）。
            放开区里的 chrome 行在行上收回 select-none（TraceLine 轨道行族 /
            用量行 / 时间戳）—— 放开的是正文，不是行头。
            正文与输入框共用 chat-column，索引仅使用列外留白；留白不足时收起，
            不靠正文单侧 padding 给索引让位，避免正文与输入框中心线错开。
            回合 = 视觉单元：外层 gap-6 回合间，回合内 gap-3 紧凑成组。顶层
            条目（user/终答/live 过程行）挂 scroller item 供刻度/定位按
            messageId 查表；终态折叠体内的过程条目不挂 —— content-visibility
            会扰动开合动画的轨道分母（见 TurnGroup 终态分支）。

            消息列单独成一层：log 语义、正文主题变量与可选中范围都只到这一层，
            输入卡不落进 live region，也不继承主题字体。外层内容槽只是滚动流
            （库按它的子节点量滚动范围），因此改 role=presentation。
            正文与停靠卡片再叠进同一层常规流：库按内容槽的直接子节点量滚动
            范围，而 sticky 卡片贴在视口下沿时下沿不随滚动变 —— 直接当子节点会
            让"还能向下滚"的判定多出一个卡高的死区（离底不到一个卡高时回底
            圆钮不出现）。库只量这一层常规流，卡片钉在哪都不影响。 */}
        <MessageScrollerContent role="presentation" className="gap-0">
          <div data-slot="chat-stack" className="flex min-w-0 flex-1 flex-col">
            <div
              role="log"
              aria-relevant="additions"
              data-content-theme
              {...themeProps}
              className="chat-column flex-1 gap-6 py-6 select-text"
            >
              {turns.map((turn) => (
                // key：user 有则用 user；无 user 头组取首项 id（保留式下压缩条
                // 原位成组、可多条并存，静态 'head' 会撞 key；无 user 的组结构上
                // 必有首项 —— 压缩条组带 bar、尾部兜底组先 push 再填 items）
                <div key={turn.user?.id ?? turn.items[0].id} className="flex min-w-0 flex-col gap-3">
                  <TurnGroup
                    sessionId={activeSessionId ?? undefined}
                    turn={turn}
                    phase={turn === turns.at(-1) && running
                      ? 'live'
                      : terminalPhase(turn.user !== undefined
                        ? turnOutcomes[turn.user.id]
                        : turn === turns.at(-1) ? lastRunOutcome : undefined)}
                    stopping={turn === turns.at(-1) && stopping}
                  />
                </div>
              ))}
              {/* 压缩中状态条（Codex 两态的前态）：started→completed 窗口
                  常驻行；摘要是一次秒级 LLM 调用，期间本条与流式占位/工具卡并存 */}
              {compacting && (
                <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                  <span className="size-1.5 animate-pulse rounded-full bg-muted-foreground" aria-hidden="true" />
                  正在压缩上下文…
                </div>
              )}
              {/* 截断动作条：自动续写预算尽
                  （3 次）仍截断时交还用户 ——「继续生成」走 session.continue（引擎注入
                  续写指令并再给满预算），「立即压缩」走 session.compact（腾地后重发更
                  稳）。流式中隐藏（续写中 truncated 已被乐观清位，双保险） */}
              {truncated && !running && (
                <div ref={bannerSlide.containerRef} className={cn(bannerSlide.containerClassName, 'flex items-center justify-center gap-1.5 text-xs text-warning')}>
                  {bannerSlide.pill}
                  <span>回复被输出长度上限截断</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    data-hover-slide
                    className="h-6 gap-1 rounded-lg px-2 text-warning hover:bg-warning/10 hover:text-warning"
                    onClick={() => void useChatStore.getState().continueGeneration()}
                  >
                    <IconPlayerPlayFilled className="size-3" aria-hidden="true" />
                    继续生成
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    data-hover-slide
                    className="h-6 gap-1 rounded-lg px-2 text-warning hover:bg-warning/10 hover:text-warning"
                    onClick={() => void useChatStore.getState().compactNow()}
                  >
                    <IconStack2Filled className="size-3" aria-hidden="true" />
                    立即压缩
                  </Button>
                </div>
              )}
              {outputHistoryError !== undefined && <p role="alert" className="text-sm">产物记录读取失败：{outputHistoryError}</p>}
            </div>
            {/* 输入卡停靠在滚动流末尾：未滚到底时 sticky 把卡片贴在视口下沿，到底后
                回到内容末位，两种位置是同一 DOM。overflow-anchor:none 把卡片子树
                排除出原生滚动锚点 —— 否则内容骤缩（切到空草稿）时 Chromium 会选
                sticky 卡片当锚点，覆盖跟随控制器的贴底（zcode 同坑）。 */}
            {dock !== undefined && (
              <div data-slot="chat-dock" className="sticky bottom-0 z-20 shrink-0 [overflow-anchor:none]">
                {/* 回底圆钮挂在停靠层上沿之外：留在滚动根上会被卡片盖住 */}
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
})

/**
 * 发送组合键判定（导出供单测）：shortcut 选中组合 → true（发送并吃掉默认
 * 行为），其余 Enter 组合 → false（textarea 原生换行）；IME 组词中恒 false
 * （输入法确认键也是 Enter，不判 isComposing 会把组词当发送）。
 * enter 档只挡 shift —— 与首发行为一致（Ctrl+Enter 同发，主流输入框惯例）；
 * 另两档做精确单键匹配（Ctrl+Shift+Enter 这类跨档组合不误发）。
 */
export function isSendKey(
  event: { key: string; shiftKey: boolean; ctrlKey: boolean; nativeEvent: { isComposing: boolean } },
  shortcut: SendShortcut
): boolean {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return false
  if (shortcut === 'enter') return !event.shiftKey
  if (shortcut === 'shift+enter') return event.shiftKey && !event.ctrlKey
  return event.ctrlKey && !event.shiftKey
}

/**
 * 底部输入区：输入卡上方灰条（项目会话信息区，新聊天限定）+
 * 输入卡（InputGroup 原生圆角白卡 + 极浅 1px 边，聚焦无反馈）：发送组合键
 * 按设置页「发送快捷键」分流（isSendKey；缺省 Enter，IME 组词中不误发）、
 * 流式中发送钮变停止钮（agent.abort）、底部工具行 = 裸 +
 * 附件 / 权限模式菜单 / 上下文指示器 / 模型下拉（ModelMenu）/ 发送。
 * 输入草稿由独立仓通过 props 提供：待审批时本组件整体被
 * ApprovalPanel **替换**（2026-11-11 用户定调：审批卡覆盖输入位、不支持
 * 输入 —— run 挂起中本就发不出，留着能打字的框是误导），本地态会随卸载
 * 丢草稿，独立仓持有则裁决后回来字还在。
 * 返回的是停靠层的内容（外层 sticky 由 ChatMessages 的 dock 承担），自身只
 * 定列宽与卡片；下方 16px 留白在 HomeChat 的主体上。
 */
function ChatComposer({
  session,
  draftId,
  draft,
  value,
  entities,
  onContentChange,
  onRequestRename
}: {
  session: HomeSession
  draftId: string
  draft: Draft
  value: string
  entities: readonly ComposerEntity[]
  onContentChange: (nextText: string, nextEntities: ComposerEntity[]) => void
  onRequestRename: () => void
}) {
  // 草稿仓持有提交身份与编辑代次；输入区因审批卸载也不丢提交后的新编辑。
  const running = useChatStore(selectRunning)
  const compacting = useChatStore(selectCompacting)
  const truncated = useChatStore(selectTruncated)
  const hasMessages = useChatStore((s) => {
    if (session.kind !== 'chat') return false
    return (s.bySession[session.chatId]?.messages.length ?? 0) > 0
  })
  const submit = useChatStore((s) => s.submit)
  const abort = useChatStore((s) => s.abort)
  const sendShortcut = useEngineStore((s) => s.sendShortcut)
  const activeModelId = useEngineStore((s) => s.activeModelId)
  const thinkingLevel = useEngineStore((s) => s.thinkingLevel)
  const [commandError, setCommandError] = useState<string | null>(null)
  // 命令候选面板的停靠槽（输入卡外侧、与卡片同宽），见下方 JSX 注释
  const [suggestionSlot, setSuggestionSlot] = useState<HTMLDivElement | null>(null)
  // 工具行悬停滑动（2026-11-28）：左右两簇各一组 —— 左簇（附件 / 权限 / 计划 chip）挂在插件条本身上，
  // 右簇（上下文 / 模型 / 发送）挂在 composer-actions 上；中间的弹性留白不是行，胶囊不横跨它。
  // 触发钮自己的悬停类不动，由外观「开启滑动动画」全局控制
  const toolSlide = useHoverSlide()
  const actionSlide = useHoverSlide()
  // 活动模型的 provider：双键查找（findActiveModel）。id 单键两处撞车 —— 全集里
  // 撞未配 key 的收录家（azure 也收录 deepseek-v4-pro），可用集里撞同名可用家
  // （zai 目录与自定义网关都有 glm-5.3，都配了 key 时永远命中目录在前那份，
  // 自定义厂商"选不上"即此，2026-11-10）
  const activeProvider = useEngineStore((s) =>
    findActiveModel(s.models, s.keyConfigured, s.activeModelId, s.activeProviderId)?.provider
  )
  const imageInput = useEngineStore((s) => findActiveModel(s.models, s.keyConfigured, s.activeModelId, s.activeProviderId)?.input?.includes('image') === true)
  const items = draft.items
  const referenceOnly = items.some((item) => item.ref !== undefined && isReferenceOnlyAttachment(item.ref, imageInput))
  const overCapacity = items.reduce((n, item) => n + item.size, 0) > ATTACHMENT_LIMITS.messageBytes
  const blocked = !draft.loaded || items.some((item) => item.status !== 'ready') || overCapacity
  const sendLabel = referenceOnly ? '作为文件发送' : '发送'
  const reportError = (error: unknown): void => {
    useAttachmentStore.setState((state) => ({ drafts: { ...state.drafts, [draftId]: { ...state.drafts[draftId]!, error: unwrapIpcError(error) } } }))
  }
  const add = (files: import('@shared/attachments').AttachmentSource[]): void => useAttachmentStore.getState().add(draftId, files)
  const projects = useProjectStore((s) => s.projects)
  const sessions = useChatStore((s) => s.sessions)
  const { scrollToEnd } = useMessageScroller()

  // 信息区回显：发起时带 projectId → 项目卡（project store）；已有会话按
  // projectId 反查项目。目录胶囊 = 主根（cwds[0]）basename，悬停 title 看全路径；
  // 多根项目其余目录收在工作区面板（后续件），信息区只露主根不挤占。git 分支
  // 胶囊暂缺——分支属会话级动态信息（引擎协议无通道），工作区面板 后续件补
  const projectId =
    session.kind === 'new'
      ? session.projectId
      : sessions.find((s) => s.id === session.chatId)?.projectId
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined
  const primaryCwd =
    project?.cwds[0] ??
    (session.kind === 'chat' ? sessions.find((s) => s.id === session.chatId)?.cwd : undefined)
  const cwdBasename =
    primaryCwd !== undefined ? (primaryCwd.split(/[\\/]/).filter(Boolean).at(-1) ?? primaryCwd) : undefined

  const commandContext = useMemo(
    () => ({
      isExistingSession: session.kind === 'chat',
      hasMessages,
      running,
      compacting,
      truncated,
      hasWorkspace: primaryCwd !== undefined
    }),
    [session.kind, hasMessages, running, compacting, truncated, primaryCwd]
  )

  const executeLocalAction = (action: LocalSlashAction): void => {
    setCommandError(null)
    if (action === 'plan') {
      if (session.kind === 'new') useHomeStore.getState().updateNewChat({ planEnabled: true })
      else void useChatStore.getState().setPlanMode(session.chatId, true)
      return
    }
    if (action === 'new') {
      // 与侧栏「新建聊天」（HomeSidebar.startNew）同款两步落点：startNewChat
      // 只翻视图态不清 chat store 的 activeSessionId，消息列表读的是后者 ——
      // 漏清会出现视图已切「新聊天」但对话仍停在旧会话的裂脑。
      useChatStore.setState({ activeSessionId: null })
      useHomeStore.getState().startNewChat()
      return
    }
    if (action === 'settings') {
      useUiStore.getState().setView('settings')
      return
    }
    if (action === 'rename') {
      onRequestRename()
      return
    }
    const mode = action === 'mode-ask' ? 'ask' : action === 'mode-auto' ? 'auto' : 'autonomous'
    if (session.kind === 'new') useHomeStore.getState().updateNewChat({ permissionMode: mode })
    else void useChatStore.getState().setPermission(session.chatId, mode)
  }

  const hasSubmittableContent =
    value.replaceAll(ENTITY_SENTINEL, '').trim().length > 0 || entities.length > 0 || items.length > 0

  const send = () => {
    if (running || blocked) return
    // 同一事件批次的连按可能尚未重绘；先核对store的同步预约，避免替换首个提交身份。
    if (isChatSubmissionPending()) return
    const prepared = prepareComposerSubmission(value, entities, items.length)
    if (prepared.kind === 'empty') return
    if (prepared.kind === 'error') {
      setCommandError(prepared.message)
      return
    }
    setCommandError(null)
    if (prepared.kind === 'standalone') {
      useAttachmentStore.getState().clearContent(draftId)
      if (prepared.name === 'compact') {
        void useChatStore.getState().compactNow(prepared.instructions)
      } else {
        void useChatStore.getState().continueGeneration()
      }
      return
    }
    const token = useAttachmentStore.getState().startSubmission(draftId)
    const view = useHomeStore.getState().session
    // submit 可能要先按需建会话（空列表着陆页直发，chat store 内物化）——必须
    // 受理结果直接携带目标 sessionId，不能在 await 后用可能已切走的活动会话猜归属。
    // 清空输入放在受理成功之后：
    // submit 失败（引擎不可用）会 rethrow，此时输入框保留原文供改后重发
    void (async () => {
      try {
        const acceptedSessionId = await submit(
          prepared.text,
          activeModelId,
          thinkingLevel,
          activeProvider,
          items.flatMap((item) => (item.ref === undefined ? [] : [item.ref])),
          items.flatMap((item) => (item.directory === undefined ? [] : [item.directory])),
          prepared.skills,
          prepared.command,
          prepared.mcpResources,
          prepared.mcpPrompts,
          draftId
        )
        if (acceptedSessionId === false) return
        const consumed = useAttachmentStore.getState().consume(draftId, draft, token)
        if (!consumed) return
        if (view.kind === 'new') {
          bindChatDraft(acceptedSessionId, draftId)
          useHomeStore.getState().finishNewChat(view.draftId ?? 'default', acceptedSessionId)
        }
        const visible = useHomeStore.getState().session
        if (visible.kind === 'chat' && visible.chatId === acceptedSessionId) {
          useChatStore.setState({ activeSessionId: acceptedSessionId })
          scrollToEnd()
        }
      } catch {
        return // 失败态已由 store 落（错误 toast + 运行位复位），原文留在输入框
      }
    })()
  }

  return (
    <div className="chat-column chat-composer-column">
      {/* 灰舌头（项目会话信息区）：见函数头注释 —— 新聊天限定。
          项目归属 = 只显项目卡（名称 + 悬停见全部根路径）——项目必含目录，
          再出目录卡是重复信息（用户实测：项目叫 Cogent、目录 basename 也叫
          Cogent 时出现两个"Cogent"）；目录卡只在"无项目但会话直接绑了
          目录"时兜底显示。高 36px = 原 48px 减去被卡片盖住的 12px，可见几何不变。 */}
      {session.kind === 'new' && (
        <div className="relative mx-4 flex h-9 items-center gap-6 rounded-t-xl bg-muted px-4">
          {project || projectId === undefined ? (
            /* ProjectPicker 同时负责项目清单和会话物化。不能在这里仅改视图态，
                因为 projectId 只能在 session.create 时绑定，否则首条消息会串归属。 */
            <ProjectPicker
              projectId={projectId}
              onProjectId={(nextProjectId) => {
                useHomeStore.getState().updateNewChat({ projectId: nextProjectId })
              }}
            />
          ) : primaryCwd ? (
            /* 目录胶囊：basename 为主显示，悬停看全路径（shadcn Tooltip） */
            <Hint tip={primaryCwd} side="top">
              <Button
                variant="ghost"
                size="xs"
                className="gap-1.5 px-1 font-normal text-sm"
              >
                <IconDeviceDesktop className="size-4.5 text-muted-foreground" />
                {cwdBasename}
              </Button>
            </Hint>
          ) : null}
        </div>
      )}

      {/* 信息条与输入卡上沿相接，不再向卡内伸入 12px：卡片透光后，原先被不透明
          卡面盖住的灰条会从卡顶透出来。圆角与阴影由原语的 composer 档统一维护。 */}
      {/* 命令候选面板不走 Base UI 浮层，原先直接渲染在输入卡内部。卡片透光后自身带
          backdrop-filter，成了模糊的采样边界，卡内的面板采不到卡片外面的消息、只剩透明
          底色。面板改 portal 到卡片外侧的停靠槽：零高、贴卡片上沿、与卡片同宽，面板自己的
          bottom-full 仍落在卡片上方。 */}
      <div className="relative">
        <div ref={setSuggestionSlot} data-slot="composer-suggestion-slot" className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0" />
        <InputGroup variant="composer" className="relative">
          {items.length > 0 && <InputGroupAddon align="block-start" className="w-full px-4 pt-3">
            <AttachmentCards items={items}
              onRemove={(key) => useAttachmentStore.getState().remove(draftId, key)}
              onRetry={(key) => useAttachmentStore.getState().retry(draftId, key)} />
          </InputGroupAddon>}
          <ComposerLexicalEditor
            draftId={draftId}
            text={value}
            entities={entities}
            disabled={!draft.loaded}
            placeholder="随心输入，输入 / 使用命令，输入 $ 使用技能"
            sendShortcut={sendShortcut}
            primaryCwd={primaryCwd}
            projectId={projectId}
            commandContext={commandContext}
            onChange={(nextText, nextEntities) => {
              if (commandError !== null) setCommandError(null)
              onContentChange(nextText, nextEntities)
            }}
            onSend={send}
            onExecuteAction={executeLocalAction}
            onPasteFiles={add}
            onPasteError={reportError}
            suggestionSlot={suggestionSlot}
          />
          {/* gap-1：工具行三块（+ / 权限钮 / 计划 chip）紧凑（2026-11-16 用户
              定调，曾 gap-2 偏松）；分隔线自身 mx 已归零由本 gap 接管间距 */}
          <InputGroupAddon align="block-end" ref={toolSlide.containerRef} className={cn(toolSlide.containerClassName, 'composer-toolbar gap-1 p-2')}>
            {toolSlide.pill}
            <AttachmentMenu draftId={draftId} disabled={!draft.loaded} onAdd={add} onError={reportError} />
            {/* 权限模式菜单（三档单选 + 顶部计划开关项）+ 计划开关外置 chip
                （正交开关 v3：chip 常显开关态，菜单项等价入口，两处同源同步） */}
            <PermissionMenu session={session} />
            <PlanToggle session={session} />
            <div ref={actionSlide.containerRef} className={cn(actionSlide.containerClassName, 'composer-actions ml-auto flex min-w-0 items-center gap-3')}>
              {actionSlide.pill}
              {/* 上下文指示器紧邻模型下拉：分母（contextWindow）跟着模型走 */}
              <ContextIndicator session={session} />
              <ModelMenu />
              {/* 发送/停止双态：流式中变方块停止钮（abort 后 store 由 run.* 事件复位）。
                  图标按钮沿用 icon-sm 圆角档；空输入置灰；cursor-pointer（2026-11-16 用户定调，
                  Button 原语默认 cursor-default）；Hint 文案按双态切换 */}
              {running ? (
                <Hint tip="停止" side="top">
                  <Button
                    size="icon-sm"
                    data-hover-slide
                    className="size-7 cursor-pointer bg-foreground/85 hover:bg-foreground"
                    aria-label="停止"
                    onClick={() => void abort()}
                  >
                    <IconSquare className="size-3 fill-current" />
                  </Button>
                </Hint>
              ) : (
                <Hint tip={sendLabel} side="top">
                  <Button
                    size="icon-sm"
                    /* 禁用态 cursor-not-allowed（2026-11-16 用户定调）：原语
                       disabled:pointer-events-none 会把光标回落成父层的 default
                       （Hint 外层接住 pointer 事件），显式声明禁用光标；允许
                       pointer 事件穿透到钮上是安全的 —— button disabled 属性
                       本身就不派发 click */
                    data-hover-slide
                    className="size-7 cursor-pointer bg-foreground/85 hover:bg-foreground disabled:pointer-events-auto disabled:cursor-not-allowed disabled:hover:bg-foreground/85"
                    aria-label={sendLabel}
                    disabled={blocked || !hasSubmittableContent}
                    onClick={send}
                  >
                    <IconArrowUp className="size-3.5" />
                  </Button>
                </Hint>
              )}
            </div>
          </InputGroupAddon>
          {commandError !== null && (
            <InputGroupAddon align="block-end" role="alert" className="px-4 pb-2.5 text-xs text-destructive">
              {commandError}
            </InputGroupAddon>
          )}
          {/* 错误文案与重试钮允许换行：输入卡停在滚动视口内，横向溢出会让视口能横滚。 */}
          {draft.error !== null && <InputGroupAddon align="block-end" role="alert" className="flex-wrap [overflow-wrap:anywhere]">{draft.error}
            {!draft.loaded && <Button variant="ghost" size="xs" onClick={() => void useAttachmentStore.getState().load(draftId)}>重试恢复</Button>}
          </InputGroupAddon>}
          {draft.rejections !== undefined && draft.rejections.length > 0 && <InputGroupAddon align="block-end">
            <AttachmentRejections items={draft.rejections} onClear={() => useAttachmentStore.getState().clearRejections(draftId)} />
          </InputGroupAddon>}
          {overCapacity && <InputGroupAddon align="block-end" role="alert">附件合计超过 {formatAttachmentBytes(ATTACHMENT_LIMITS.messageBytes)}，请移除部分文件。</InputGroupAddon>}
        </InputGroup>
      </div>
    </div>
  )
}

function ConnectedComposer({ session, draftId, onRequestRename }: { session: HomeSession; draftId: string; onRequestRename: () => void }) {
  const draft = useAttachmentStore(state => state.drafts[draftId] ?? EMPTY_DRAFT)
  return <ChatComposer session={session} draftId={draftId} draft={draft} value={draft.text} entities={draft.entities}
    onContentChange={(text, entities) => useAttachmentStore.getState().setContent(draftId, text, entities)} onRequestRename={onRequestRename} />
}

export function HomeChat() {
  const session = useHomeStore((s) => s.session)
  // 待审批 = ApprovalPanel **替换**输入区（2026-11-11 用户定调：审批卡覆盖
  // 输入位、待审批不支持输入）。草稿由独立仓持有，Composer 卸载不丢字。
  // 挂起提问（4c-2）同款占位（QuestionPanel 与审批面板互斥呈现 —— 都是
  // run 挂起中的人机裁决，同一时刻至多一类挂起是引擎执行模型的自然结果）
  const hasPendingApproval = useChatStore(
    (s) => (s.bySession[s.activeSessionId ?? '']?.pendingApprovals.length ?? 0) > 0
  )
  const hasPendingQuestion = useChatStore(
    (s) => (s.bySession[s.activeSessionId ?? '']?.pendingQuestions.length ?? 0) > 0
  )
  const hasPendingPlan = useChatStore(
    (s) => (s.bySession[s.activeSessionId ?? '']?.pendingPlans.length ?? 0) > 0
  )
  const hasPendingElicitation = useChatStore((s) => (s.bySession[s.activeSessionId ?? '']?.pendingElicitations?.length ?? 0) > 0)
  const activeSessionSummary = useChatStore((s) =>
    session.kind === 'chat' ? s.sessions.find((x) => x.id === session.chatId) : undefined
  )
  const [renaming, setRenaming] = useState(false)
  const draftId = session.kind === 'chat' ? chatDraftId(session.chatId) : `new-${session.draftId ?? 'default'}`
  const draftLoaded = useAttachmentStore((s) => s.drafts[draftId]?.loaded ?? false)
  useEffect(() => { void useAttachmentStore.getState().load(draftId) }, [draftId])
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const requestRename = useCallback(() => {
    if (activeSessionSummary !== undefined) setRenaming(true)
  }, [activeSessionSummary])
  // 元素引用保持稳定：HomeChat 因拖拽态、草稿加载重渲染时，ChatMessages 的 memo 仍有效。
  const composer = useMemo(() => <ConnectedComposer session={session} draftId={draftId} onRequestRename={requestRename} />, [session, draftId, requestRename])
  // 面板占位时输入卡卸载、面板接回视口外的输入位；无面板时输入卡停进滚动流末尾。
  const panel = hasPendingApproval
    ? <ApprovalPanel />
    : hasPendingPlan
      ? <PlanPanel />
      : hasPendingElicitation
        ? <ElicitationPanel />
        : hasPendingQuestion
          ? <QuestionPanel />
          : null
  return (
    <div className="home-chat relative flex h-full min-w-0 flex-col" data-chat-session={session.kind === 'chat' ? session.chatId : undefined}
      onDragEnter={(event) => {
        if (!draftLoaded || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault(); dragDepth.current++; setDragging(true)
      }}
      onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' } }}
      onDragLeave={(event) => { event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false) }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault(); dragDepth.current = 0; setDragging(false)
        if (draftLoaded) useAttachmentStore.getState().add(draftId, Array.from(event.dataTransfer.files))
      }}>
      {dragging && <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center rounded-lg border-2 border-dashed bg-background/90" role="status">添加到当前聊天</div>}
      {/* 吸底跟随不走库 autoScroll（已关）：其 RO→rAF→scrollTo 链路慢一帧，
          流式期间"增长帧推下、下一帧拉回"即工作中行抖动；跟随由
          message-scroller 的 useStreamingBottomPin 独占（增长当帧贴底），
          滚走释放/滚回恢复同样在彼处。defaultScrollPosition（初始定位）、
          发送时 scrollToEnd（显式 API）不受影响；悬浮钮显隐由库按位置自判 */}
      <MessageScrollerProvider defaultScrollPosition="end">
        <SearchNavigator />
        {/* 内容区主体（relative 供 TodoStrip absolute 挂靠）：清单浮在消息流
            右上角（2026-11-16 用户定调），不再占输入区上方布局位 —— 跨回合的
            "进行中"状态与"当下"输入（下方的面板/输入框）彻底分离。
            输入卡停靠时主体在视口下方留 16px：不放在滚动根的内边距上，
            对话索引轨道与滚动几何的基准仍是完整视口 */}
        <div className={cn('relative flex min-h-0 flex-1 flex-col', panel === null && 'pb-4')}>
          <ChatMessages dock={panel === null ? composer : undefined} />
          <TodoStrip />
        </div>
        {panel}
      </MessageScrollerProvider>
      {renaming && activeSessionSummary !== undefined && (
        <RenameChatDialog chat={activeSessionSummary} onClose={() => setRenaming(false)} />
      )}
    </div>
  )
}
