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
 * 会话视图的自成一域单元已拆至同目录单文件：对话流（ConversationStream，滚动壳 + 回合 +
 * 索引轨道，主页与子会话过程页共用同一条渲染链）、回合容器（TurnGroup，内含分组/
 * 切分/聚合，复用 MessageRow）、单条消息（MessageRow，导出 UsageLine/MessageLike）、
 * 对话索引轨道（ConversationIndex，消息流左侧刻度列）、模型下拉（ModelMenu，只做
 * 输入框触发钮与 store 绑定，面板和思考力度滑杆是共用件 components/model-picker.tsx）、
 * 上下文指示器（ContextIndicator）。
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
import { Checkbox } from '@/components/ui/checkbox'
import {
  InputGroup,
  InputGroupAddon,
} from '@/components/ui/input-group'
import {
  MessageScrollerProvider,
  useMessageScroller,
} from '@/components/agent/message-scroller'
import { useHomeStore, type HomeSession } from '@/stores/home'
import { bindChatDraft, chatDraftId, EMPTY_DRAFT, useAttachmentStore, useChatDraftId, type Draft } from '@/stores/attachments'
import { AttachmentRejections } from './composer/AttachmentRejections'
import { AttachmentMenu } from './composer/AttachmentMenu'
import { ATTACHMENT_LIMITS, formatAttachmentBytes } from '@shared/attachments'
import { matchesSendShortcut } from '@shared/shortcuts'
import { AttachmentCards, isReferenceOnlyAttachment } from './composer/AttachmentCards'
import { unwrapIpcError } from '@/lib/ipc'
import { showErrorToast } from '@/components/ui/sonner'
import { focusComposer } from '@/lib/composer/focus-bus'
import {
  isChatSubmissionPending,
  selectRunning,
  selectStopping,
  selectLastRunOutcome,
  selectLastError,
  selectCompacting,
  selectCompactionRetry,
  selectRewinding,
  selectRetry,
  selectTruncated,
  useChatStore,
} from '@/stores/chat'
import { formatRetryLine } from '@/lib/retry-display'
import { useProjectStore } from '@/stores/project'
import { ProjectPicker } from './ProjectPicker'
import { ApprovalPanel } from './panels/ApprovalPanel'
import { PermissionMenu } from './PermissionMenu'
import { PlanToggle } from './composer/PlanToggle'
import { ensureIm3PreviewSync, isIm3PagesAvailable, useIm3PreviewStore } from '@/stores/im3-preview'
import { QuestionPanel } from './panels/QuestionPanel'
import { SecretPanel } from './panels/SecretPanel'
import { PlanPanel } from './panels/PlanPanel'
import { ElicitationPanel } from './panels/ElicitationPanel'
import { useEngineStore, type SendShortcut } from '@/stores/engine'
import { isSelectionSaving, useComposerSelection, useSelectionBusy } from '@/stores/chat/selection/use-selection'
import { SearchNavigator } from './search/SearchNavigator'
import { ConversationStream } from './ConversationStream'
import { RewindDialog } from './dialogs/RewindDialog'
import type { MessageLike } from './MessageRow'
import { ActiveSubagentsBar } from './ActiveSubagentsBar'
import { ModelMenu } from './ModelMenu'
import { ContextIndicator } from './ContextIndicator'
import { RenameChatDialog } from './dialogs/RenameChatDialog'
import { useUiStore } from '@/stores/ui'
import { ComposerLexicalEditor, type LocalSlashAction } from './composer/ComposerLexicalEditor'
import { prepareComposerSubmission } from './composer/commands'
import { HomeHero } from './hero/HomeHero'
import { ENTITY_SENTINEL, type ComposerEntity } from '../../lib/composer/types'
import { observeWorkspace, workspaceScope } from '@/stores/workspace-context'
import { plainComposerText, referenceImageIds, referenceOf, referencePictureKeys, referenceTabIds } from '@/lib/composer/references'

// ConversationIndex/ModelMenu 经本文件取消息渲染形状 —— 再导出保持既有导入路径
export type { MessageLike } from './MessageRow'

/** 对话流：消息源 = chat store 活动会话（引擎事件流驱动，含流式占位与工具卡行）。
    滚动壳、回合分组（TurnGroup 管两态呈现）与索引轨道在 ConversationStream，与子会话过程页
    共用同一条渲染链；本组件只挂主会话专属的三件。截断动作条挂在消息末尾
    （stopReason=length 是正常结束的附属信息，不是错误）；运行/操作失败
    （lastError）不进对话流，App 层 useErrorToast 弹 toast 呈现 */
/** 截断动作条：只在横幅出现时挂载并自行订阅选择 busy，不把 saving 波动挂在整条消息流上。 */
function TruncatedBanner({ activeSessionId }: { activeSessionId: string | null }) {
  const bannerSlide = useHoverSlide()
  const blocked = useSelectionBusy(activeSessionId === null ? { kind: 'new' } : { kind: 'chat', chatId: activeSessionId })
  return (
    <div ref={bannerSlide.containerRef} className={cn(bannerSlide.containerClassName, 'flex items-center justify-center gap-1.5 text-xs text-warning')}>
      {bannerSlide.pill}
      <span>回复被输出长度上限截断</span>
      <Button
        variant="ghost"
        size="xs"
        data-hover-slide
        className="h-6 gap-1 rounded-lg px-2 text-warning hover:bg-warning/10 hover:text-warning"
        onClick={() => void useChatStore.getState().continueGeneration()}
        disabled={blocked}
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
        disabled={blocked}
      >
        <IconStack2Filled className="size-3" aria-hidden="true" />
        立即压缩
      </Button>
    </div>
  )
}

// dock：停在滚动流末尾的输入卡（HomeChat 传入）；面板占位时不传。
const ChatMessages = memo(function ChatMessages({ dock }: { dock?: ReactNode }) {
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const running = useChatStore(selectRunning)
  const stopping = useChatStore(selectStopping)
  const retry = useChatStore(selectRetry)
  const lastRunOutcome = useChatStore(selectLastRunOutcome)
  const lastError = useChatStore(selectLastError)
  const truncated = useChatStore(selectTruncated)
  // 压缩进行中：started→completed 窗口，消息流内状态条
  const compacting = useChatStore(selectCompacting)
  const compactionRetry = useChatStore(selectCompactionRetry)
  const rewinding = useChatStore(selectRewinding)
  const outputHistoryError = useChatStore((state) => activeSessionId === null ? undefined : state.bySession[activeSessionId]?.outputErrors.history)
  // 回退入口与确认框由本件持有：打开时锁定目标会话身份，切换会话时清掉待确认弹窗以免跨会话误回退。
  const [rewindTarget, setRewindTarget] = useState<{ sessionId: string; message: MessageLike } | null>(null)
  useEffect(() => {
    setRewindTarget((current) => (current !== null && current.sessionId !== activeSessionId ? null : current))
  }, [activeSessionId])
  const { scrollToEnd } = useMessageScroller()
  const onRewind = useCallback((message: MessageLike) => {
    const sessionId = useChatStore.getState().activeSessionId
    if (sessionId === null) return
    setRewindTarget({ sessionId, message })
  }, [])
  const confirmRewind = (target: { sessionId: string; message: MessageLike }): void => {
    const { sessionId, message } = target
    const entryId = message.sources?.[0]?.id
    if (entryId === undefined) return
    setRewindTarget(null)
    const draftId = chatDraftId(sessionId)
    void (async () => {
      try {
        const drafts = useAttachmentStore.getState()
        await drafts.load(draftId)
        const draft = useAttachmentStore.getState().drafts[draftId]
        if (draft?.loaded !== true || draft.composerUnavailable) throw new Error('请先恢复当前草稿，再回退对话')
        const restore = await useChatStore.getState().rewind(sessionId, entryId)
        // 回填写回原会话草稿：即使回退期间切走了会话，也不把原文丢进当前输入区。
        await useAttachmentStore.getState().restoreInput(draftId, restore, sessionId)
        if (useChatStore.getState().activeSessionId === sessionId) {
          focusComposer(draftId)
          scrollToEnd()
        }
      } catch (error) {
        showErrorToast(unwrapIpcError(error))
      }
    })()
  }
  // 只在确认框打开时读一次目标会话桶，不订阅消息流（避免逐 token 重渲染外层）。
  const discardedTurns = rewindTarget === null ? 0 : (() => {
    const messages = useChatStore.getState().bySession[rewindTarget.sessionId]?.messages ?? []
    const index = messages.findIndex((item) => item.type === undefined && item.id === rewindTarget.message.id)
    return index < 0 ? 1 : messages.slice(index).filter((item) =>
      item.type === undefined && item.role === 'user' && item.hidden !== true).length
  })()

  return (
    <>
    <ConversationStream sessionId={activeSessionId} running={running} stopping={stopping} retry={retry} lastRunOutcome={lastRunOutcome} lastError={lastError} dock={dock}
      onRewind={onRewind} rewindDisabled={running || stopping || compacting || rewinding}>
      {/* 压缩中状态条（Codex 两态的前态）：started→completed 窗口
          常驻行；摘要是一次秒级 LLM 调用，期间本条与流式占位/工具卡并存 */}
      {compacting && (
        <div data-slot="compaction-status" className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <span className="size-1.5 animate-pulse rounded-full bg-muted-foreground" aria-hidden="true" />
          {compactionRetry !== undefined ? `正在压缩上下文 · ${formatRetryLine(compactionRetry)}` : '正在压缩上下文…'}
        </div>
      )}
      {/* 截断动作条：自动续写预算尽
          （3 次）仍截断时交还用户 ——「继续生成」走 session.continue（引擎注入
          续写指令并再给满预算），「立即压缩」走 session.compact（腾地后重发更
          稳）。流式中隐藏（续写中 truncated 已被乐观清位，双保险） */}
      {truncated && !running && <TruncatedBanner activeSessionId={activeSessionId} />}
      {outputHistoryError !== undefined && <p role="alert" className="text-sm">产物记录读取失败：{outputHistoryError}</p>}
    </ConversationStream>
    {rewindTarget !== null && (
      <RewindDialog discardedTurns={discardedTurns} onCancel={() => setRewindTarget(null)} onConfirm={() => confirmRewind(rewindTarget)} />
    )}
    </>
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
  if (event.nativeEvent.isComposing) return false
  return matchesSendShortcut(event, shortcut)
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
  const rewinding = useChatStore(selectRewinding)
  const truncated = useChatStore(selectTruncated)
  const hasMessages = useChatStore((s) => {
    if (session.kind !== 'chat') return false
    return (s.bySession[session.chatId]?.messages.length ?? 0) > 0
  })
  const submitInput = useChatStore((s) => s.submitInput)
  const scopeId = workspaceScope(session)
  const abort = useChatStore((s) => s.abort)
  const sendShortcut = useEngineStore((s) => s.sendShortcut)
  const im3Settings = useIm3PreviewStore((s) => s.settings)
  const hasIm3Pages = isIm3PagesAvailable(im3Settings)
  useEffect(() => { ensureIm3PreviewSync() }, [])
  const selection = useComposerSelection(session)
  const [commandError, setCommandError] = useState<string | null>(null)
  const [textOnlyPictures, setTextOnlyPictures] = useState(false)
  useEffect(() => {
    setCommandError(null)
    setTextOnlyPictures(false)
  }, [draftId])
  const [oldEngine, setOldEngine] = useState(window.cogent.workspaceContext === undefined)
  const [verifyingSubmission, setVerifyingSubmission] = useState(false)
  // 命令候选面板的停靠槽（输入卡外侧、与卡片同宽），见下方 JSX 注释
  const [suggestionSlot, setSuggestionSlot] = useState<HTMLDivElement | null>(null)
  // 工具行悬停滑动（2026-11-28）：左右两簇各一组 —— 左簇（附件 / 权限 / 计划 chip）挂在插件条本身上，
  // 右簇（上下文 / 模型 / 发送）挂在 composer-actions 上；中间的弹性留白不是行，胶囊不横跨它。
  // 触发钮自己的悬停类不动，由外观「开启滑动动画」全局控制
  const toolSlide = useHoverSlide()
  const actionSlide = useHoverSlide()
  // 图片能力与本会话下次选择同源；实际请求仍由 Host 校验。
  const imageInput = selection.imageInput
  const pictureKeys = referencePictureKeys(entities)
  const imageIds = referenceImageIds(entities)
  const items = draft.items.filter(item => item.picture === undefined || pictureKeys.has(item.key))
  const visibleItems = items.filter(item => item.picture === undefined && (item.ref === undefined || !imageIds.has(item.ref.id)))
  const hasReferencePictures = pictureKeys.size > 0 || imageIds.size > 0
  const needsImageChoice = hasReferencePictures && selection.hasModel && !imageInput
  const referenceOnly = items.some((item) => item.ref !== undefined && isReferenceOnlyAttachment(item.ref, imageInput))
  const overCapacity = items.reduce((n, item) => n + item.size, 0) > ATTACHMENT_LIMITS.messageBytes
  const editable = draft.loaded && !draft.composerUnavailable
  const blocked = !editable || draft.receipt !== undefined || items.some((item) => item.status !== 'ready') ||
    overCapacity || selection.issue !== undefined
  const sendLabel = referenceOnly ? '作为文件发送' : '发送'
  const reportError = (error: unknown): void => {
    useAttachmentStore.setState((state) => ({
      drafts: { ...state.drafts, [draftId]: { ...(state.drafts[draftId] ?? EMPTY_DRAFT), error: unwrapIpcError(error) } }
    }))
  }
  const add = (files: import('@shared/attachments').AttachmentSource[]): void => useAttachmentStore.getState().add(draftId, files)
  const projects = useProjectStore((s) => s.projects)
  // 只订阅信息区用到的两个标量：选档保存会换 sessions 数组与摘要对象，全数组订阅会让整张输入卡重绘。
  const sessionProjectId = useChatStore((s) => session.kind === 'new'
    ? session.projectId
    : s.sessions.find((item) => item.id === session.chatId)?.projectId)
  const sessionCwd = useChatStore((s) => session.kind === 'chat'
    ? s.sessions.find((item) => item.id === session.chatId)?.cwd
    : undefined)
  const { scrollToEnd } = useMessageScroller()

  // 信息区回显：发起时带 projectId → 项目卡（project store）；已有会话按
  // projectId 反查项目。目录胶囊 = 主根（cwds[0]）basename，悬停 title 看全路径；
  // 多根项目其余目录收在工作区面板（后续件），信息区只露主根不挤占。git 分支
  // 胶囊暂缺——分支属会话级动态信息（引擎协议无通道），工作区面板 后续件补
  const projectId = sessionProjectId
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined
  const primaryCwd = project?.cwds[0] ?? sessionCwd
  const cwdBasename =
    primaryCwd !== undefined ? (primaryCwd.split(/[\\/]/).filter(Boolean).at(-1) ?? primaryCwd) : undefined

  const commandContext = useMemo(
    () => ({
      isExistingSession: session.kind === 'chat',
      hasMessages,
      running,
      compacting,
      truncated,
      hasWorkspace: primaryCwd !== undefined,
      hasIm3Pages
    }),
    [session.kind, hasMessages, running, compacting, truncated, primaryCwd, hasIm3Pages]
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
    if (action === 'im') {
      useIm3PreviewStore.getState().requestOpen()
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

  useEffect(() => {
    let owns = true
    if (window.cogent.workspaceContext === undefined) return
    void window.cogent.getStatus().then(status => {
      if (owns && status.state === 'running') setOldEngine(status.workspaceContextVersion !== 1)
    }).catch(() => {})
    return () => { owns = false }
  }, [draft.loaded, scopeId])

  const verifySubmission = async (): Promise<void> => {
    const receipt = draft.receipt
    if (receipt === undefined) return
    setVerifyingSubmission(true)
    try {
      if (await useAttachmentStore.getState().confirmSubmission(draftId) && useChatStore.getState().bySession[receipt.sessionId] !== undefined)
        await useChatStore.getState().hydrateSession(receipt.sessionId, 0, true)
    } catch (error) { setCommandError(unwrapIpcError(error)) }
    finally { setVerifyingSubmission(false) }
  }

  const send = (plain = false) => {
    if (running || compacting || rewinding || blocked || isSelectionSaving(session)) return
    // 同一事件批次的连按可能尚未重绘；先核对store的同步预约，避免替换首个提交身份。
    if (isChatSubmissionPending()) return
    const resolved = entities.map(entity => {
      if (entity.kind !== 'workspace-reference' || entity.pictureKey === undefined) return entity
      const item = items.find(item => item.key === entity.pictureKey)
      if (item?.ref === undefined || item.picture === undefined) return entity
      return { ...entity, reference: { ...entity.reference, image: { attachmentId: item.ref.id, kind: item.picture } } }
    })
    const incomplete = resolved.some(entity => entity.kind === 'workspace-reference' && entity.pictureKey !== undefined && entity.reference.image === undefined)
    if (incomplete) { setCommandError('请确认配图，或在引用中选择只保留摘录'); return }
    if (needsImageChoice && !textOnlyPictures && !plain) { setCommandError('请选择支持图片的模型，或确认本次仅发送文字'); return }
    if (needsImageChoice && textOnlyPictures && !plain && resolved.some(entity => {
      const reference = referenceOf(entity)
      return reference?.image !== undefined && !reference.excerpt.trim() && !reference.note?.trim()
    })) { setCommandError('只有图片的引用需要说明或支持图片的模型'); return }
    const outgoing = needsImageChoice && textOnlyPictures ? resolved.map(entity =>
      entity.kind === 'workspace-reference' && entity.reference.image !== undefined
        ? { ...entity, reference: { ...entity.reference, image: { ...entity.reference.image, textOnly: true as const } } }
        : entity) : resolved
    const prepared = prepareComposerSubmission(plain ? plainComposerText(value, outgoing) : value, plain ? [] : outgoing, items.length)
    if (prepared.kind === 'empty') return
    if (prepared.kind === 'error') {
      setCommandError(prepared.message)
      return
    }
    if (prepared.kind === 'message' && prepared.references !== undefined && oldEngine) {
      setCommandError('当前引擎不支持结构化引用。可更新引擎或预览后转为纯文字发送')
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
    const attachmentIds = items.flatMap(item => item.ref === undefined ? [] : [item.ref.id])
    const inputId = 'u-' + crypto.randomUUID()
    const desktop = oldEngine ? undefined : {
      inputId,
      snapshot: observeWorkspace(scopeId, { mode: 'summary', preferred: referenceTabIds(entities) }),
      ...(prepared.references !== undefined && {
        beforeDispatch: (sessionId: string) => useAttachmentStore.getState().rememberSubmission(draftId, draft, sessionId, inputId, attachmentIds),
        onRejected: () => useAttachmentStore.getState().clearSubmission(draftId, inputId)
      })
    }
    // submit 可能要先按需建会话（空列表着陆页直发，chat store 内物化）——必须
    // 受理结果直接携带目标 sessionId，不能在 await 后用可能已切走的活动会话猜归属。
    // 清空输入放在受理成功之后：
    // submit 失败（引擎不可用）会 rethrow，此时输入框保留原文供改后重发
    void (async () => {
      try {
        const acceptedSessionId = await submitInput({
          text: prepared.text,
          references: prepared.references,
          attachments: items.flatMap(item => item.ref === undefined ? [] : [item.ref]),
          directories: items.flatMap(item => item.directory === undefined ? [] : [item.directory]),
          skills: prepared.skills, command: prepared.command, mcpResources: prepared.mcpResources, mcpPrompts: prepared.mcpPrompts,
          draftId, target: session, desktop
        })
        if (acceptedSessionId === false) return
        const consumed = useAttachmentStore.getState().consume(draftId, draft, token)
        if (!consumed) return
        setTextOnlyPictures(false)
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
      } finally {
        useAttachmentStore.getState().finishSubmission(draftId, token)
      }
    })()
  }

  return (
    <div className="chat-column chat-composer-column" data-logo-dots-ignore>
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

      {/* 有运行中或排队中的子智能体时，输入框上方显出轻量状态条 */}
      <ActiveSubagentsBar sessionId={session.kind === 'chat' ? session.chatId : undefined} />
      {rewinding && <div role="status" className="mx-4 mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span className="size-1.5 animate-pulse rounded-full bg-muted-foreground" aria-hidden="true" />
        正在回退对话…
      </div>}

      {/* 信息条与输入卡上沿相接，不再向卡内伸入 12px：卡片透光后，原先被不透明
          卡面盖住的灰条会从卡顶透出来。圆角与阴影由原语的 composer 档统一维护。 */}
      {/* 命令候选面板不走 Base UI 浮层，原先直接渲染在输入卡内部。卡片透光后自身带
          backdrop-filter，成了模糊的采样边界，卡内的面板采不到卡片外面的消息、只剩透明
          底色。面板改 portal 到卡片外侧的停靠槽：零高、贴卡片上沿、与卡片同宽，面板自己的
          bottom-full 仍落在卡片上方。 */}
      <div className="relative" inert={rewinding}>
        <div ref={setSuggestionSlot} data-slot="composer-suggestion-slot" className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0" />
        <InputGroup variant="composer" className="relative">
          {visibleItems.length > 0 && <InputGroupAddon align="block-start" className="w-full px-4 pt-3">
            <AttachmentCards items={visibleItems}
              onRemove={editable ? (key) => useAttachmentStore.getState().remove(draftId, key) : undefined}
              onRetry={editable ? (key) => useAttachmentStore.getState().retry(draftId, key) : undefined} />
          </InputGroupAddon>}
          <ComposerLexicalEditor
            draftId={draftId}
            scopeId={scopeId}
            text={value}
            entities={entities}
            disabled={!editable}
            placeholder="随心输入，输入 / 使用命令，输入 $ 使用技能"
            sendShortcut={sendShortcut}
            primaryCwd={primaryCwd}
            projectId={projectId}
            commandContext={commandContext}
            onChange={(nextText, nextEntities) => {
              if (!editable) return
              if (commandError !== null) setCommandError(null)
              onContentChange(nextText, nextEntities)
            }}
            onSend={() => send()}
            onExecuteAction={executeLocalAction}
            onPasteFiles={add}
            onPasteError={reportError}
            suggestionSlot={suggestionSlot}
          />
          {/* gap-1：工具行三块（+ / 权限钮 / 计划 chip）紧凑（2026-11-16 用户
              定调，曾 gap-2 偏松）；分隔线自身 mx 已归零由本 gap 接管间距 */}
          <InputGroupAddon align="block-end" ref={toolSlide.containerRef} className={cn(toolSlide.containerClassName, 'composer-toolbar gap-1 p-2')}>
            {toolSlide.pill}
            <AttachmentMenu draftId={draftId} disabled={!editable} onAdd={add} onError={reportError} />
            {/* 权限模式菜单（三档单选 + 顶部计划开关项）+ 计划开关外置 chip
                （正交开关 v3：chip 常显开关态，菜单项等价入口，两处同源同步） */}
            <PermissionMenu session={session} />
            <PlanToggle session={session} />
            <div ref={actionSlide.containerRef} className={cn(actionSlide.containerClassName, 'composer-actions ml-auto flex min-w-0 items-center gap-3')}>
              {actionSlide.pill}
              {/* 上下文指示器紧邻模型下拉：分母（contextWindow）跟着模型走 */}
              <ContextIndicator session={session} />
              <ModelMenu session={session} />
              {/* 发送/停止双态：流式中变方块停止钮（abort 后 store 由 run.* 事件复位）。
                  图标按钮沿用 icon-sm 圆角档；空输入置灰；cursor-pointer（2026-11-16 用户定调，
                  Button 原语默认 cursor-default）；Hint 文案按双态切换 */}
              <ComposerSendButton
                session={session}
                running={running || compacting}
                disabled={blocked || rewinding || !hasSubmittableContent}
                sendLabel={sendLabel}
                onSend={() => send()}
                onAbort={() => void abort()}
              />
            </div>
          </InputGroupAddon>
          {needsImageChoice && <InputGroupAddon align="block-end" className="flex-wrap">
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Checkbox checked={textOnlyPictures} onCheckedChange={checked => setTextOnlyPictures(checked === true)} />
              本次仅发送文字，配图留在消息历史
            </label>
          </InputGroupAddon>}
          {draft.receipt !== undefined && <InputGroupAddon align="block-end" className="flex-wrap" role="status">
            发送结果待确认。你可以继续编辑草稿。
            <Button size="xs" variant="outline" disabled={verifyingSubmission} onClick={() => void verifySubmission()}>核对发送结果</Button>
          </InputGroupAddon>}
          {oldEngine && entities.some(entity => referenceOf(entity) !== undefined) && <InputGroupAddon align="block-end" className="flex-wrap">
            <details className="w-full text-xs">
              <summary className="cursor-pointer">预览兼容纯文字</summary>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{plainComposerText(value, entities)}</pre>
              <Button size="xs" variant="outline" disabled={blocked || running} onClick={() => send(true)}>作为文字和附件发送</Button>
            </details>
          </InputGroupAddon>}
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

/** 发送/停止钮：独立订阅选择 busy，等待保存时只禁用本钮，不让整张输入卡随 saving 重绘。 */
function ComposerSendButton({
  session,
  running,
  disabled,
  sendLabel,
  onSend,
  onAbort,
}: {
  session: HomeSession
  running: boolean
  disabled: boolean
  sendLabel: string
  onSend: () => void
  onAbort: () => void
}) {
  const busy = useSelectionBusy(session)
  if (running) {
    return (
      <Hint tip="停止" side="top">
        <Button
          size="icon-sm"
          data-hover-slide
          className="size-7 cursor-pointer bg-foreground/85 hover:bg-foreground"
          aria-label="停止"
          onClick={onAbort}
        >
          <IconSquare className="size-3 fill-current" />
        </Button>
      </Hint>
    )
  }
  return (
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
        disabled={disabled || busy}
        onClick={onSend}
      >
        <IconArrowUp className="size-3.5" />
      </Button>
    </Hint>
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
  const hasPendingSecret = useChatStore(
    (s) => (s.bySession[s.activeSessionId ?? '']?.pendingSecrets.length ?? 0) > 0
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
  // 新会话空态：没有消息时在内容区主体铺一层主页特效背景 + 打字机问候
  // （挂在本组件根节点上，不进滚动流；首条消息落库即卸载）
  const emptySession = useChatStore((s) => (s.bySession[s.activeSessionId ?? '']?.messages.length ?? 0) === 0)
  const [renaming, setRenaming] = useState(false)
  const recoveredDraftId = useChatDraftId(session.kind === 'chat' ? session.chatId : undefined)
  const draftId = recoveredDraftId ?? `new-${session.kind === 'new' ? session.draftId ?? 'default' : 'default'}`
  const draftEditable = useAttachmentStore((s) => {
    const draft = s.drafts[draftId]
    return draft?.loaded === true && !draft.composerUnavailable
  })
  useEffect(() => { void useAttachmentStore.getState().load(draftId) }, [draftId])
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const hasActiveSession = activeSessionSummary !== undefined
  const requestRename = useCallback(() => {
    if (hasActiveSession) setRenaming(true)
  }, [hasActiveSession])
  // 元素引用保持稳定：HomeChat 因拖拽态、草稿加载重渲染时，ChatMessages 的 memo 仍有效。
  const composer = useMemo(() => <ConnectedComposer session={session} draftId={draftId} onRequestRename={requestRename} />, [session, draftId, requestRename])
  // 面板占位时输入卡卸载、面板接回视口外的输入位；无面板时输入卡停进滚动流末尾。
  const panel = hasPendingApproval
    ? <ApprovalPanel />
    : hasPendingSecret
      ? <SecretPanel />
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
        if (!draftEditable || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault(); dragDepth.current++; setDragging(true)
      }}
      onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' } }}
      onDragLeave={(event) => { event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false) }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault(); dragDepth.current = 0; setDragging(false)
        if (draftEditable) useAttachmentStore.getState().add(draftId, Array.from(event.dataTransfer.files))
      }}>
      {dragging && <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center rounded-lg border-2 border-dashed bg-background/90" role="status">添加到当前聊天</div>}
      {emptySession && (
        <div className="pointer-events-none absolute inset-0">
          <HomeHero />
        </div>
      )}
      {/* 吸底跟随不走库 autoScroll（已关）：其 RO→rAF→scrollTo 链路慢一帧，
          流式期间"增长帧推下、下一帧拉回"即工作中行抖动；跟随由
          message-scroller 的 useStreamingBottomPin 独占（增长当帧贴底），
          滚走释放/滚回恢复同样在彼处。defaultScrollPosition（初始定位）、
          发送时 scrollToEnd（显式 API）不受影响；悬浮钮显隐由库按位置自判 */}
      <MessageScrollerProvider defaultScrollPosition="end">
        <SearchNavigator />
        {/* 内容区主体：子智能体与待办同属会话状态，已迁到对话头的会话状态浮窗
            （2026-12-05 用户定调），消息流不再挂浮动卡。
            输入卡停靠时主体在视口下方留 16px：不放在滚动根的内边距上，
            对话索引轨道与滚动几何的基准仍是完整视口 */}
        <div className={cn('relative flex min-h-0 flex-1 flex-col', panel === null && 'pb-4')}>
          <ChatMessages dock={panel === null ? composer : undefined} />
        </div>
        {panel}
      </MessageScrollerProvider>
      {renaming && activeSessionSummary !== undefined && (
        <RenameChatDialog chat={activeSessionSummary} onClose={() => setRenaming(false)} />
      )}
    </div>
  )
}
