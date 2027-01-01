/** RunCoordinator拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { Agent } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type {
  AgentSession
} from '@earendil-works/pi-coding-agent'
import { formatDimensionNote, resizeImage } from '@earendil-works/pi-coding-agent'
import { existsSync, readFileSync } from 'node:fs'
import type { AgentSubmitParams, ChatMessage, SessionSelection, SubagentUsageSummary, TurnOrigin } from '../../../protocol'
import { ProtocolError, REFERENCE_MEDIA_ENTRY, RpcErrorCode } from '../../../protocol'
import type { OutputOutcome } from '../../../shared/outputs'
import type { KernelNotifier } from '../../kernel/contract'
import { recoverReferenceInputs } from '../../kernel/reference-recovery'
import {
  readPiTranscript
} from '../../kernel/pi-session-factory'
import { SessionArtifactRetention } from '../artifact-retention'
import { DirectoryGrants } from '../attachments/directory-grants'
import { assertNewImageMessage } from '../attachments/request-limits'
import { AttachmentService } from '../attachments/service'
import { AttachmentConfig } from '../attachments/config'
import { inputSignature } from '../attachments/submissions'
import { formatReferenceDetails, formatReferenceText, hasRequestedReferencePictures, markReferenceInput } from '../../kernel/reference-encoding'
import { WorkspaceChangesService } from '../changes/service'
import { SessionInspector, type TitleTrace } from '../inspector'
import { prepareMcpInput } from '../mcp/input'
import { McpRuntimeManager } from '../mcp/runtime'
import { mergeSubagentTurnOrigin, toChatMessages } from '../message-projection'
import { OutputsService } from '../outputs/service'
import type { OfficeCandidates } from '../office/candidates/service'
import {
  AUTO_CONTINUE_MESSAGE,
  buildNamedAgentPrompt,
  formatAttachmentsBlock,
  formatDirectoryReferencesBlock,
  parseNamedAgentCommand
} from '../prompts'
import { buildManualSkillPrompt } from '../skills/prompt'
import { SkillStore } from '../skills/store'
import type { AgentTypeResolution } from '../subagents/policy'
import type { Delivery, HostPrefixMessage } from '../subagents/types'
import { displaySegments } from './segments'
import { AUTO_CONTINUE_LIMIT, consumeHostOrigin, INIT_COMMAND_PROMPT, noteHostOrigin, Session, StreamingState, TITLE_MAX_CHARS, unnoteHostOrigin, WorkspaceSnapshot } from './state'
import type { SessionSelectionService } from './selection/service'
import { SessionTitleConfig } from './title-config'
interface RunCoordinatorContext {
  readonly selections: SessionSelectionService
  readonly requireSession: (sessionId: string) => Session
  readonly assertWorkspaceAvailable: (session: Session) => void
  readonly captureWorkspace: (session: Session) => WorkspaceSnapshot
  readonly workspaceRoots: (session: Session) => string[]
  readonly skillStore: SkillStore
  readonly directoryGrants: DirectoryGrants
  readonly attachments: AttachmentService
  readonly transcriptCwd: (session: Session) => string
  readonly hostRoot: string
  readonly writeSession: (session: Session, deleted?: boolean) => void
  readonly persist: (sessionId: string) => void
  readonly notify: KernelNotifier
  readonly ensureInspector: (session: Session) => SessionInspector
  readonly ensureSystemPrompt: (session: Session) => string
  readonly titleSettings: SessionTitleConfig
  readonly artifacts: SessionArtifactRetention
  readonly outputs: OutputsService
  readonly officeCandidates?: OfficeCandidates
  readonly changes: WorkspaceChangesService
  readonly ensurePiSession: (session: Session, selection?: SessionSelection) => Promise<AgentSession>
  readonly activateExplicitOfficeSkills: (session: Session, refs: readonly string[]) => void
  readonly mcpRuntime: McpRuntimeManager
  readonly projectIdOf: (session: Session) => string | undefined
  readonly sessions: Map<string, Session>
  readonly titleTasks: Map<string, { controller: AbortController; trace: TitleTrace; inspector: SessionInspector; owner: StreamingState; response?: AssistantMessage }>
  readonly cancelTitle: (sessionId: string, reason: string) => void
  readonly messages: (sessionId: string) => ChatMessage[]
  /** 回退预约（与 streaming/compacting 同一忙账本）：回退在途时提交/续写/压缩/投递全部拒绝 */
  readonly rewinding: ReadonlySet<string>
  /** 会话所属项目正在切换目录（宿主消息投递期间的并发护栏，与 submit 的同步拒绝同源） */
  readonly projectBusy: (session: Session) => boolean
  /** 合成回合在没有任何一段回答时失败：宿主消息交还子会话座，由它在下一回合首次模型请求前再送 */
  readonly requeueHostMessage: (sessionId: string, text: string, names: readonly string[], usage: SubagentUsageSummary | undefined) => void
  /** 后台 Shell 合成回合未产生回答即失败：退回 pending 并暂缓至下次受信用户输入 */
  readonly requeueShellMessage?: (sessionId: string, jobIds: readonly string[]) => void
  /** 后台 Shell 合成回合已收到有效回答：将 delivering 确认置为 done */
  readonly confirmShellDelivered?: (sessionId: string, jobIds: readonly string[]) => void
  /** 后台 Shell 工具结果未提交就收口：将 delivering 退回 pending */
  readonly releaseShellDelivery?: (sessionId: string, jobIds: readonly string[]) => void
  /** 用户停止回复时暂缓 Shell 自动唤醒 */
  readonly onShellDeferred?: (sessionId: string) => void
  /** 仅受信桌面用户输入进入实际发送前解除 Shell 暂缓态并重置预算 */
  readonly onShellUserSubmit?: (sessionId: string) => void
  /** 在单条后台 Shell 前缀提醒实际写入转录后确认已送达，防止写入失败丢提醒 */
  readonly confirmShellPrefix?: (sessionId: string, jobIds: readonly string[], kind: 'user_stopped' | 'event') => void
  /** 手动压缩正常释放预约后重新路由待送通知（子会话优先，其次 Shell） */
  readonly onCompactEnded?: (sessionId: string) => void
  /** 父会话下一次运行在首次模型请求前代送的宿主消息（失联说明、挂起与交还的通知）；没有就为空 */
  readonly takeHostPrefix: (sessionId: string, desktopOrigin: boolean) => Array<{
    text: string
    origin?: HostPrefixMessage['origin']
    shellOrigin?: import('../../../protocol').ShellTurnOrigin
    shellConfirm?: { jobIds: string[]; kind: 'user_stopped' | 'event' }
  }>
  /** 键入式点名（/agent:<类型> <任务>）的受理解析：与 subagent 工具同一套类型解析；解析不出即同步拒绝 */
  readonly resolveNamedAgent: (session: Session, requested: string) => AgentTypeResolution
  /** 回合开始前同步委派工具与当前配置（避免运行时启停导致提示词与工具脱节） */
  readonly syncDelegationTools?: (sessionId: string, pi: AgentSession) => void
  /** 回合开始前按本轮来源同步 bash（是否含 run_in_background）与 shell_* 工具声明 */
  readonly syncShellTools?: (sessionId: string, desktopOrigin: boolean, pi: AgentSession) => void
  /** 回合开始前按本轮调用主体与生效配置同步原生联网工具 */
  readonly syncWebTools?: (sessionId: string, callerKind: import('../web/types').WebCallerKind, pi: AgentSession) => void
  /** M0a：用户停止时优先收口活跃重试状态为 stopped，防 pi 随后误报 success: true */
  readonly onRetryStopped?: (sessionId: string) => void
  /** M1b：压缩硬熔断时暂缓子会话通知自动唤醒父会话（早于 finishRun.finally 的 onParentRunEnded）。 */
  readonly onGuardrailTripped?: (sessionId: string) => void
  /** M1b：用户主动提交新消息时解除子会话通知暂缓态（随后经 takeHostPrefix 一并送达）。 */
  readonly onUserSubmit?: (sessionId: string) => void
}
export class RunCoordinator {
  constructor(private readonly context: RunCoordinatorContext) { }

  streaming = new Map<string, StreamingState>()

  /**
   * 手动压缩进行中的会话（并发护栏）：pi.compact() 是 async RPC，窗口期
   * submit/continueSession 需同步拒绝（pi prompt 对压缩窗口的 throw 发生在
   * 异步段，落不到"受理即拒"的协议形态）。自动压缩（threshold/overflow）由
   * pi 在 prompt 生命周期内自管，不经此Map。对象身份保护迟到finally不释放新操作。
   */
  compacting = new Map<string, { operationId: string; stopRequested: boolean }>()

  /**
   * length 续写剩余次数(按会话):submit/手动续写时重置为 3。
   * agent_settled(抑制终态)与 settleRun(注入续写)两处同读 —— 前者据此抑制
   * 终态(续写还会接着跑),后者据此决定是否注入续写消息并扣减
   */
  continuationBudget = new Map<string, number>()

  /** 单一忙账本：运行窗口、手动压缩、对话回退三者任一在途都不允许新的受理 */
  private busy(sessionId: string): boolean {
    return this.streaming.has(sessionId) || this.compacting.has(sessionId) || this.context.rewinding.has(sessionId)
  }


  // ———— Agent 主链路 ————
  //
  // 受理与执行的时序（owner 小图，涉及会话状态/异步链路，约定.md 硬规则 5）：
  //
  //   submit(同步段)          异步段（driveRun）                    终态（事件）
  //   ───────────────         ───────────────────────              ────────────
  //   requireSession          ensurePiSession（惰性+导入）          agent_settled
  //   根目录复查              setModel/setThinkingLevel             ├ aborted/errorMessage→run.failed
  //   busy 查 streaming/      pi.prompt(text)                      │   （pi 内聚恢复
  //     compacting            └→ pi 内聚：重试/溢出压缩             │    已全部消化完）
  //   模型目录解析(同步throw)     /阈值压缩（不外显）               ├ lengthContinuable
  //   标题/updatedAt/persist  settleRun：AUTO_CONTINUE              │   → 抑制（续写链接管）
  //   run.started             链（每段又是一个 prompt               └ 否则 → run.completed
  //   streaming.set           生命周期，逐段 agent_settled）
  //
  //   submit/continue在首await前预约StreamingState，manualcompact持有自己的操作对象。
  //   abort先记stopRequested；每个await后查owner，started回调补交pi取消。
  //   未prompt中止先保存user；handled无pi终态则Host收口；删除使旧owner失效。

  /**
   * 提交用户输入。同步校验（会话存在、会话空闲、模型已知）后立即受理返回，
   * LLM 循环异步执行、进度经事件流推送 —— 协议刻意把"长任务"设计为事件驱动：
   * LLM 循环以分钟计，请求-响应会挂死宿主。
   *
   * 为什么校验必须同步 throw（→ dispatch 转错误响应帧）：dispatch 的 try/catch
   * 只包住 handler 的同步段，异步拒绝会变成 unhandledRejection 直接崩掉引擎
   * 进程（全部会话随之丢失）——此前 `void sessions.submit(...)` 正是踩了这一坑。
   *
   * busy 判定（单一账本 = streaming map + 手动压缩集 + 回退预约）：streaming 窗口覆盖
   * "受理→agent_settled 终态"全程，比 pi 的 isStreaming 更宽（后者在 pi 内聚
   * 恢复/续写链的 run 间隙会瞬时为 false，查它会放双 prompt 进同一个链）。
   */
  submit(
    input: Omit<AgentSubmitParams, 'thinkingLevel'> & { thinkingLevel?: string },
    workspaceObservation?: StreamingState['workspaceObservation'],
    desktopOrigin = false,
    webCallerKind: import('../web/types').WebCallerKind = 'restricted'
  ): { runId: string; turnId: string } {
    const {
      sessionId, text, model, thinkingLevel, provider, attachmentIds = [], inputId = crypto.randomUUID(),
      skills = [], command, mcpResources = [], mcpPrompts = [], draftId, expectedSelectionRevision, references
    } = input
    let { directories = [] } = input
    const session = this.context.requireSession(sessionId)
    const signature = references === undefined ? undefined : inputSignature(input)
    if (signature !== undefined) {
      const prior = this.context.attachments.submissions.get(sessionId, inputId)
      if (prior !== undefined) {
        workspaceObservation?.close()
        if (prior.signature !== signature) throw new ProtocolError(RpcErrorCode.InvalidParams, '同一发送记录对应的输入已变化')
        return { runId: prior.runId, turnId: prior.turnId }
      }
    }
    this.context.assertWorkspaceAvailable(session)
    const workspace = this.context.captureWorkspace(session)
    // 工作区复查（多根）：任一根目录被删/移动 → 显式报错（外部世界会变，
    // 静默继续 = 模型对不存在的目录输出幻觉操作）。同步 throw → dispatch 错误帧
    for (const root of this.context.workspaceRoots(session)) {
      if (!existsSync(root)) {
        throw new ProtocolError(RpcErrorCode.InvalidRequest, `工作区目录不存在或已被移动: ${root}`)
      }
    }
    if (this.busy(sessionId)) {
      // 文案不带 sessionId（渲染层 lastError 直出给用户看；定位信息走日志）
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回复、压缩或回退中，请先停止或等待完成')
    }
    if (command?.name === 'init' && workspace.roots.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '/init 需要先绑定项目或工作区目录')
    }
    this.context.skillStore.assertSkillsAvailable(skills, workspace.roots)
    // 键入式点名 /agent:<类型> <任务>：类型在受理段解析、解析不出同步驳回（用户消息尚未落盘）。
    // 带结构化技能/命令实体时正文是它们的任务文本，不按点名解释
    const authored = references === undefined ? text : formatReferenceText(text, references)
    const firstReference = references?.items[0]?.at
    const commandPrefix = text.slice(0, firstReference ?? text.length)
    const namedAgent = skills.length === 0 && command === undefined && parseNamedAgentCommand(commandPrefix) !== undefined
      ? this.namedAgent(session, authored) : undefined
    this.context.selections.assertRevision(session, expectedSelectionRevision)

    // 目录能力先于模型解析：配置失效时也必须明确拒绝未经选择授权的目录。
    if (directories.length > 0) {
      if (draftId === undefined) throw new Error('目录提交需要草稿身份')
      directories = this.context.directoryGrants.prepare(draftId, directories)
      directories.forEach(ref => this.context.directoryGrants.resolve(ref.id!, ref.owner!))
    }
    const selection = this.context.selections.resolve(session, model, thinkingLevel, provider)
    const runId = crypto.randomUUID()
    const timestamp = Date.now()
    const firstInput = session.autoTitle === 'ready'
    const previousInput = firstInput && (session.legacyTranscript ?? readPiTranscript(
      this.context.transcriptCwd(session), this.context.hostRoot, sessionId
    ) ?? []).some((message) => message.role === 'user')
    const titlePolicy = this.context.titleSettings.get()
    const explicitSkills = skills.length > 0 ? this.context.skillStore.resolveSkillIdentities(skills, workspace.roots) : undefined
    workspaceObservation?.browser?.setImageSupport(this.context.selections.validate(selection).input.includes('image'))
    let attachments: import('../../../protocol').AttachmentRef[]
    if (references !== undefined && signature !== undefined) {
      if (draftId !== `chat-${sessionId}` && (session.creationDraftId === undefined || draftId !== `new-${session.creationDraftId}`))
        throw new Error('引用草稿不属于当前会话')
      const oldDraft = new AttachmentConfig(this.context.hostRoot, this.context.directoryGrants).readDraft(draftId)
      attachments = this.context.attachments.prepareReferenceClaim(attachmentIds, sessionId, draftId, oldDraft.legacyIds ?? [])
      for (const { image } of references.items) {
        if (image !== undefined && !attachments.some(ref => ref.id === image.attachmentId && /^image\/(?:png|jpeg|gif|webp)$/.test(ref.mime)))
          throw new Error('引用配图缺失或不属于本条消息')
      }
      const selectedModel = this.context.selections.validate(selection)
      if (hasRequestedReferencePictures(references) && !selectedModel.input.includes('image'))
        throw new Error('当前模型无法读取引用配图，请更换模型或选择仅发文字')
      if (selectedModel.input.includes('image')) {
        const retained = new Set(references.items.flatMap(item => item.image?.textOnly ? [item.image.attachmentId] : []))
        assertNewImageMessage(attachments.filter(ref => /^image\/(?:png|jpeg|gif|webp)$/.test(ref.mime) && !retained.has(ref.id)).length, selectedModel)
      }
      try {
        if (directories.length > 0) directories = this.context.directoryGrants.stageClaim(draftId, directories, sessionId, inputId)
        this.context.attachments.submissions.publish(sessionId, { runId, turnId: inputId }, signature, {
          text, timestamp, references, attachments, directories, cwd: workspace.cwd, roots: [...workspace.roots], skills, command, mcpResources, mcpPrompts,
          ...(namedAgent !== undefined && { namedAgent: namedAgent.type })
        })
      } catch (error) {
        if (directories.length > 0) {
          try { this.context.directoryGrants.discardStagedClaim(directories, sessionId, inputId) }
          catch (cleanupError) { process.stderr.write(`[host] 未提交目录认领待回收：${String(cleanupError)}\n`) }
        }
        throw error
      }
    } else {
      attachments = this.context.attachments.claim(attachmentIds, sessionId)
      if (directories.length > 0) directories = this.context.directoryGrants.claim(draftId!, directories, sessionId, inputId)
    }
    const streaming: StreamingState = {
      selection,
      workspace,
      workspaceObservation,
      referenceInput: references,
      runId,
      turnId: inputId,
      fileReferences: new Map(),
      messageId: `m-${crypto.randomUUID()}`,
      stopRequested: false,
      baseSegments: [],
      input: { text, timestamp },
      inputDelivered: false,
      disposition: undefined,
      segments: [],
      text: '',
      thinking: '',
      tools: [],
      explicitSkills,
      ...(namedAgent !== undefined && { namedAgent }),
      desktopOrigin,
      webCallerKind
    }
    session.lastTurnFromDesktop = desktopOrigin
    session.lastWebCallerKind = webCallerKind
    if (mcpResources.length > 0 || mcpPrompts.length > 0) streaming.mcpInput = { text, resources: mcpResources, prompts: mcpPrompts, bound: false }
    if (skills.length > 0 || command !== undefined) {
      streaming.skillInput = {
        text,
        ...(skills.length > 0 && { skills }),
        ...(command !== undefined && { command }),
        bound: false
      }
    }
    if (attachments.length > 0 || directories.length > 0) streaming.attachmentInput = {
      inputId, text, attachments,
      ...(directories.length > 0 && { directories }), bound: false
    }
    this.streaming.set(sessionId, streaming)
    const started = () => this.context.notify('run.started', { sessionId, runId, turnId: inputId,
      input: { text, timestamp, ...(references !== undefined && { references, attachments, directories }) } })
    try {
      if (references !== undefined) started()
      this.context.selections.accept(session, selection)
      if (firstInput) session.autoTitle = 'attempted'
      const authoredLabels = [
        ...(command !== undefined ? [`/${command.name}`] : []),
        ...skills.map(ref => `$${SkillStore.refLabel(ref)}`),
        ...[...attachments, ...directories].map(item => item.name)
      ]
      if (firstInput && !previousInput && session.summary.titleManual !== true) {
        const labels = [...authoredLabels, ...(references?.items.map(item => item.label) ?? [])]
        session.summary.title = (text.trim() || labels.join('、')).slice(0, TITLE_MAX_CHARS) || session.summary.title
      }
      session.summary.updatedAt = Date.now()
      let titleSaved = false
      if (firstInput) {
        try { this.context.writeSession(session); titleSaved = true }
        catch (error) { process.stderr.write(`[host] 自动标题资格保存失败（${sessionId}）: ${String(error)}\n`) }
      } else this.context.persist(sessionId)
      if (firstInput && !previousInput) this.context.notify('session.summaryChanged', { summary: { ...session.summary } })
      if (firstInput && !previousInput && titleSaved && titlePolicy.enabled && session.summary.titleManual !== true) {
        streaming.titleInput = { text: Array.from([text, ...authoredLabels].join('\n')).slice(0, 4_000).join('') }
      }
      this.context.ensureInspector(session).runStarted(text, this.context.ensureSystemPrompt(session), selection.thinkingLevel)
      this.context.artifacts.invalidate()
      if (references === undefined) started()
      this.context.outputs.begin(sessionId, inputId, streaming)
      this.context.changes.begin(sessionId, inputId, streaming, workspace.roots)
      this.continuationBudget.set(sessionId, AUTO_CONTINUE_LIMIT)
      void this.driveRun(session, authored, selection, streaming).catch(error => this.failRun(session, streaming, error))
    } catch (error) {
      void this.failRun(session, streaming, error)
      if (references === undefined) throw error
    }
    return { runId, turnId: inputId }
  }

  /**
   * 解析 /agent:<类型> <任务>（子会话座）。类型不可用则在受理段同步拒绝（与未知模型同一处理位）：
   * 点名却不存在的类型不能把原文发给模型——那是静默换成主会话自己做。返回归一后的类型名。
   */
  private namedAgent(session: Session, text: string): NonNullable<StreamingState['namedAgent']> | undefined {
    const named = parseNamedAgentCommand(text)
    if (named === undefined) return undefined
    const resolved = this.context.resolveNamedAgent(session, named.type)
    if (!resolved.ok) throw new ProtocolError(RpcErrorCode.InvalidParams, resolved.error)
    return { type: resolved.definition.name, task: named.task, bound: false }
  }

  /**
   * 受理之后异步段的失败收口（装配炸 / prompt 前置校验拒 / 续写链异常都归到 run.failed）：
   * run.started 已发，宿主在等终态事件，不能让拒绝裸奔。submit 与 deliver 共用这一道门。
   */
  private async failRun(session: Session, streaming: StreamingState, error: unknown): Promise<void> {
    const sessionId = session.summary.id
    // 终态已由 pi 事件收口或会话已删时，旧异步链不能再发第二份终态、更不能清新 run。
    if (this.streaming.get(sessionId) !== streaming) return
    try {
      if (streaming.attachmentInput !== undefined || streaming.referenceInput !== undefined) {
        if (session.pi !== undefined) this.saveUnstartedInput(session.pi, streaming)
        else if (streaming.referenceInput !== undefined)
          recoverReferenceInputs(this.context.attachments.submissions, this.context.transcriptCwd(session), this.context.hostRoot, sessionId,
            { legacy: session.legacyTranscript })
      }
      await this.finishRun(session, streaming, 'error', () => this.context.notify('run.failed', {
        runId: streaming.runId, turnId: streaming.turnId,
        sessionId,
        reason: 'error',
        message: error instanceof Error ? error.message : String(error)
      }))
    } catch (cleanupError) {
      // 失败收尾本身也可能写盘失败；后台 catch 不能再产生无人处理的 rejection 或永久占住预约。
      const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      process.stderr.write(`[host] 运行失败后的收尾失败（${sessionId}）: ${detail}\n`)
      if (!this.ownsRun(session, streaming)) return
      streaming.workspaceObservation?.close()
      this.streaming.delete(sessionId)
      void this.context.artifacts.collect()
      try { this.context.notify('run.failed', { runId: streaming.runId, turnId: streaming.turnId, sessionId, reason: 'error', message: detail }) }
      catch (notifyError) { process.stderr.write(`[host] 失败终态投递失败: ${String(notifyError)}\n`) }
    }
  }

  /**
   * 宿主消息起合成回合（子会话座的结算队列在父会话空闲时的投递路径）。
   * 与 submit 同一预约、同一条异步链、同一个收口门；差异只在来源——没有用户输入可显示：
   * input 是带隐藏前缀的宿主消息（不成泡、不触发自动标题），run.started 带 origin，段上带子会话用量。
   * 调用方是后台队列，所以不同步 throw，五种结果经返回值交回：会话没了丢弃、已归档挂起、
   * 在忙（回合中 / 手动压缩 / 项目切目录）稍后合流、工作区根不在挂起。
   */
  deliver(
    sessionId: string,
    text: string,
    origin: TurnOrigin,
    usage: SubagentUsageSummary | undefined,
    options?: { shellJobIds?: string[]; desktopOrigin?: boolean; webCallerKind?: import('../web/types').WebCallerKind }
  ): Delivery {
    const session = this.context.sessions.get(sessionId)
    if (session === undefined) return 'dropped'
    if (session.summary.archivedAt !== undefined) return 'held'
    if (this.busy(sessionId) || this.context.projectBusy(session)) return 'busy'
    const workspace = this.context.captureWorkspace(session)
    // 工作区根被删/移（多根复查，同 submit）：合成回合没有用户在场修正，挂起等调用方稍后重试
    const missingRoot = this.context.workspaceRoots(session).find((root) => !existsSync(root))
    if (missingRoot !== undefined) {
      process.stderr.write(`[host] 宿主消息未投递（${sessionId}）：工作区目录不存在或已被移动: ${missingRoot}\n`)
      return 'held'
    }
    let selection: SessionSelection
    try {
      selection = this.context.selections.resolve(session)
      this.context.selections.accept(session, selection)
    } catch (error) {
      process.stderr.write(`[host] 宿主消息等待模型配置（${sessionId}）：${String(error)}\n`)
      return 'held'
    }
    const runId = crypto.randomUUID()
    const turnId = crypto.randomUUID()
    this.context.ensureInspector(session).runStarted(text, this.context.ensureSystemPrompt(session))
    const streaming: StreamingState = {
      selection,
      workspace,
      runId,
      turnId,
      fileReferences: new Map(),
      messageId: `m-${crypto.randomUUID()}`,
      stopRequested: false,
      baseSegments: [],
      // 留着原文：准备期被停时照 submit 的规矩补存进转录；没等到回答就失败时交还子会话座
      input: { text, timestamp: Date.now() },
      inputDelivered: false,
      disposition: undefined,
      segments: [],
      text: '',
      thinking: '',
      tools: [],
      origin,
      ...(usage !== undefined && { originUsage: usage, subagentUsage: usage, turnHostUsage: usage }),
      ...(options?.shellJobIds !== undefined && { shellDeliveryIds: options.shellJobIds }),
      desktopOrigin: options?.desktopOrigin === true,
      webCallerKind: options?.webCallerKind ?? session.lastWebCallerKind ?? 'restricted'
    }
    this.context.artifacts.invalidate()
    this.streaming.set(sessionId, streaming)
    this.context.notify('run.started', { sessionId, runId, turnId, origin })
    this.context.outputs.begin(sessionId, turnId, streaming)
    this.context.changes.begin(sessionId, turnId, streaming, workspace.roots)
    this.continuationBudget.set(sessionId, AUTO_CONTINUE_LIMIT)
    void this.driveRun(session, text, selection, streaming).catch((error: unknown) => this.failRun(session, streaming, error))
    return 'started'
  }


  /** submit 异步段：装配 pi 内核 → 应用模型/思考档 → prompt → 续写链收尾 */
  async driveRun(
    session: Session,
    text: string,
    selection: SessionSelection,
    streaming: StreamingState
  ): Promise<void> {
    await this.context.artifacts.beforeWrite()
    const pi = await this.context.ensurePiSession(session, selection)
    if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
    await this.context.selections.apply(session, pi, selection, () => this.ownsRun(session, streaming) && !streaming.stopRequested, streaming.runId)
    if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
    this.context.syncDelegationTools?.(session.summary.id, pi)
    this.context.syncShellTools?.(session.summary.id, streaming.desktopOrigin === true, pi)
    this.context.syncWebTools?.(session.summary.id, streaming.webCallerKind ?? 'restricted', pi)
    this.context.ensureInspector(session).runConfigured(pi.thinkingLevel)
    // 显式技能触发（结构化 `$skill` 实体或 `/skill:name args`）：统一改写为引导模型
    // 先调专用 `skill` 工具的回合指令（对标 zcode `buildManualSkillPrompt`），确保手动
    // 触发与模型自主触发共享同一条工具调用链、UI 技能卡与注意力聚焦。
    if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
    let prompt: string
    if (streaming.skillInput !== undefined) {
      const taskParts = [
        ...(streaming.skillInput.command?.name === 'init' ? [INIT_COMMAND_PROMPT] : []),
        ...(text.trim().length > 0 ? [text] : [])
      ]
      const taskText = taskParts.join('\n\n')
      const explicitNames = streaming.skillInput.skills?.map((ref) => SkillStore.refLabel(ref)) ?? []
      this.context.activateExplicitOfficeSkills(session, explicitNames)
      prompt = explicitNames.length > 0 ? buildManualSkillPrompt(explicitNames, taskText) : taskText
      } else if (streaming.namedAgent !== undefined) {
        // 子智能体点名（/agent:<类型> <任务>）：类型已在受理段解析，这里改写成引导模型调 subagent 的回合指令
        prompt = buildNamedAgentPrompt(streaming.namedAgent.type, streaming.namedAgent.task)
      } else {
        const roots = this.context.workspaceRoots(session)
        const firstReference = streaming.referenceInput?.items[0]?.at
        const authoredPrefix = firstReference === undefined ? text : streaming.input?.text.slice(0, firstReference) ?? ''
        const canParse = firstReference === undefined || authoredPrefix.startsWith('/skill:') && authoredPrefix.slice(7).includes(' ')
        const parsed = canParse ? this.context.skillStore.parseSkillCommand(text, roots) : undefined
        if (parsed !== undefined) {
          streaming.explicitSkills = this.context.skillStore.resolveSkillIdentities([parsed.ref], roots)
          this.context.activateExplicitOfficeSkills(session, [parsed.ref])
          prompt = buildManualSkillPrompt([parsed.ref], parsed.args)
        } else {
          prompt = text
        }
      }
    const references = streaming.referenceInput
    if (references !== undefined) {
      if (streaming.input?.text.trim() === '' && streaming.skillInput === undefined) prompt = `查看用户引用的材料，必要时询问希望如何处理。\n${text}`
      prompt = markReferenceInput(streaming.turnId!, prompt + formatReferenceDetails(references))
    }
    if (streaming.attachmentInput !== undefined) {
      const refs = streaming.attachmentInput.attachments
      const controller = new AbortController()
      streaming.attachmentPreparation = controller
      let prepared: Array<{ id: string; locator: string }>
      try { prepared = await this.context.attachments.prepareForSend('local', refs, controller.signal) }
      catch (error) {
        if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
        throw error
      }
      if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
      const images: import('@earendil-works/pi-ai').ImageContent[] = []
      const referenceImages = new Map(references?.items.flatMap(item => item.image === undefined ? [] : [[item.image.attachmentId, item.image] as const]))
      if (references !== undefined) streaming.referenceImages = new Map()
      const lines: string[] = []
      const nativeCount = pi.model?.input.includes('image') === true ? refs.filter(ref => /^image\/(?:png|jpeg|gif|webp)$/.test(ref.mime) && !referenceImages.get(ref.id)?.textOnly).length : 0
      assertNewImageMessage(nativeCount, pi.model)
      for (const [index, ref] of refs.entries()) {
        const nativeImage = pi.model?.input.includes('image') === true && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref.mime)
        const picture = referenceImages.get(ref.id)
        if (picture !== undefined && !picture.textOnly && !nativeImage)
          throw new Error('当前模型无法读取引用配图，请更换模型或选择仅发文字')
        if (nativeImage && !picture?.textOnly) {
          // pi 的 prompt 归一化会把解码失败降成 omitted 文本；先显式预检，不能让 UI 显示已发送而静默丢图。
          const processed = await resizeImage(readFileSync(prepared[index].locator), ref.mime, pi.model.inputLimits?.images?.resize)
          if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
          if (processed === null) throw new Error(`图片无法解码或缩放：${ref.name}。可重新附加或检查图片文件。`)
          const image = { type: 'image' as const, data: processed.data, mimeType: processed.mimeType }
          if (picture === undefined) images.push(image)
          else streaming.referenceImages!.set(ref.id, image)
          const note = formatDimensionNote(processed)
          if (note !== undefined) lines.push(note)
        }
        if (picture === undefined) lines.push(JSON.stringify({
          id: ref.id, name: ref.name, mime: ref.mime, size: ref.size,
          // content 只陈述事实：内容有没有随本条消息发给模型。读不到的类型用哪个工具，由模型对着工具目录自己选。
          path: prepared[index].locator, content: nativeImage ? '已随消息发送' : '未随消息发送'
        }))
      }
      streaming.images = images
      if (lines.length > 0) prompt += formatAttachmentsBlock(lines)
      const directories = streaming.attachmentInput.directories
      if (directories !== undefined) {
        // 目录保持实时引用，按需用现有工具访问；它不是项目根，也不授予额外写权限。
        prompt += formatDirectoryReferencesBlock(directories)
      }
    }
    if (streaming.mcpInput !== undefined) {
      const controller = streaming.attachmentPreparation ?? new AbortController()
      streaming.attachmentPreparation = controller
      let prepared: Awaited<ReturnType<typeof prepareMcpInput>>
      try {
        prepared = await prepareMcpInput({
          runtime: this.context.mcpRuntime,
          scope: { cwd: streaming.workspace.cwd, projectId: this.context.projectIdOf(session) },
          resources: streaming.mcpInput.resources, prompts: streaming.mcpInput.prompts,
          hostRoot: this.context.hostRoot, sessionId: session.summary.id,
          supportsImages: pi.model?.input.includes('image') === true, signal: controller.signal
        })
      } catch (error) {
        // 只把本次取消造成的拒绝判作停止；同一窗口发生的磁盘/服务故障仍保留真实 error。
        const cancelled = controller.signal.aborted && (error === controller.signal.reason || (error instanceof Error && error.name === 'AbortError'))
        if (cancelled && this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
        throw error
      }
      if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
      streaming.images = [...(streaming.images ?? []), ...prepared.images]
      assertNewImageMessage(streaming.images.length + (streaming.referenceImages?.size ?? 0), pi.model)
      prompt += prepared.text
    }
    // 赶在首次模型请求前送达的宿主消息（失联说明、挂起与交还的通知、用户停止后台作业提醒）：直接进转录，
    // 不另起回合——紧接着的这次请求本来就要发生，这就是最早的送达时机。
    // 先写前缀并逐条确认，成功后再解除暂缓态，避免前缀写入抛错时误解除暂缓或吞掉未写入提醒。
    this.prependHostMessages(session.summary.id, pi, streaming, this.context.takeHostPrefix(session.summary.id, streaming.desktopOrigin === true))
    if (streaming.origin === undefined) {
      this.context.onUserSubmit?.(session.summary.id)
      if (streaming.desktopOrigin === true) this.context.onShellUserSubmit?.(session.summary.id)
    }
    await this.promptRun(session, pi, streaming, prompt)
    await this.settleRun(session, pi, streaming)
  }

  /**
   * 宿主消息先于本回合的输入落进转录（带隐藏前缀，不绑定回合来源、不成泡），并让内核上下文看到它们。
   * 每条都先登记：内核因此不把它们当成本回合的首条输入；带来源的（交还、挂起的结算通知）落盘时写来源条目，
   * 历史投影据它还原本回合的子会话用量。每条 Shell 提醒仅在实际写入转录后才确认，写入失败则保留待下次送达。
   */
  private prependHostMessages(
    sessionId: string,
    pi: AgentSession,
    streaming: StreamingState,
    messages: Array<{
      text: string
      origin?: HostPrefixMessage['origin']
      shellOrigin?: import('../../../protocol').ShellTurnOrigin
      shellConfirm?: { jobIds: string[]; kind: 'user_stopped' | 'event' }
    }>
  ): void {
    if (messages.length === 0) return
    let originMerged = false
    let appendedCount = 0
    for (const message of messages) {
      noteHostOrigin(streaming, message.text, message.shellOrigin ?? message.origin ?? null)
      let appended = false
      try {
        pi.sessionManager.appendMessage({ role: 'user', content: message.text, timestamp: Date.now() })
        appended = true
      } catch (error) {
        if (!appended) unnoteHostOrigin(streaming, message.text)
        if (appendedCount > 0) {
          pi.refreshContext()
          if (originMerged && streaming.origin?.kind === 'subagent') {
            this.context.notify('subagents.originUpdated', { sessionId, turnId: streaming.turnId, origin: streaming.origin })
          }
        }
        throw error
      }
      appendedCount++
      if (streaming.origin?.kind === 'subagent' && message.origin !== undefined) {
        streaming.origin = mergeSubagentTurnOrigin(streaming.origin, message.origin)
        originMerged = true
      }
      if (message.shellConfirm !== undefined) {
        this.context.confirmShellPrefix?.(sessionId, message.shellConfirm.jobIds, message.shellConfirm.kind)
      }
    }
    pi.refreshContext()
    if (originMerged && streaming.origin?.kind === 'subagent') {
      this.context.notify('subagents.originUpdated', { sessionId, turnId: streaming.turnId, origin: streaming.origin })
    }
  }


  /** 本次准备链只认捕获的对象；删除/退出或旧终态之后不得继续起跑。 */
  ownsRun(session: Session, streaming: StreamingState): boolean {
    return this.context.sessions.get(session.summary.id) === session && this.streaming.get(session.summary.id) === streaming
  }


  saveUnstartedInput(pi: AgentSession, streaming: StreamingState): void {
    if (streaming.input === null || streaming.inputDelivered || streaming.fileContext !== undefined) return
    streaming.referenceImages?.clear()
    const text = streaming.referenceInput === undefined ? streaming.input.text
      : markReferenceInput(streaming.turnId!, formatReferenceText(streaming.input.text, streaming.referenceInput) + formatReferenceDetails(streaming.referenceInput))
    const userEntryId = pi.sessionManager.appendMessage({ role: 'user', content: text, timestamp: streaming.input.timestamp })
    if (streaming.turnId !== undefined && hasRequestedReferencePictures(streaming.referenceInput)) {
      pi.sessionManager.appendCustomEntry(REFERENCE_MEDIA_ENTRY, { version: 1, userEntryId })
      streaming.referencePicturesOmitted = true
      this.context.notify('message.referencePicturesOmitted', { sessionId: pi.sessionId, turnId: streaming.turnId })
    }
    pi.refreshContext()
    streaming.inputDelivered = true
  }


  /** 产物保存与模型结果分开记错；预约直到文件终态落定才释放。所有收口共用此门。 */
  finishRun(session: Session, streaming: StreamingState, outcome: OutputOutcome, complete: () => void): Promise<void> {
    streaming.workspaceObservation?.close()
    if (outcome === 'aborted' && this.context.titleTasks.get(session.summary.id)?.owner === streaming) this.context.cancelTitle(session.summary.id, '首轮已停止')
    if (streaming.finalization !== undefined) return streaming.finalization
    if (streaming.compactionGuard?.tripped !== undefined && this.ownsRun(session, streaming)) {
      this.context.onGuardrailTripped?.(session.summary.id)
    }
    // 合成回合结算：未等到回答就交还；后台 Shell 合成回合已产生回答或正常完成则确认 done。
    if (streaming.origin?.kind === 'shell' && streaming.shellDeliveryIds !== undefined && streaming.shellDeliveryIds.length > 0 && this.ownsRun(session, streaming)) {
      if (streaming.segments.length === 0 && (outcome === 'error' || !streaming.inputDelivered)) {
        try { this.context.requeueShellMessage?.(session.summary.id, streaming.shellDeliveryIds) }
        catch (requeueError) { process.stderr.write(`[host] 宿主消息交还失败（${session.summary.id}）: ${String(requeueError)}\n`) }
      } else {
        this.context.confirmShellDelivered?.(session.summary.id, streaming.shellDeliveryIds)
      }
    } else if (
      streaming.origin?.kind === 'subagent' &&
      streaming.input !== null &&
      streaming.segments.length === 0 &&
      (outcome === 'error' || !streaming.inputDelivered) &&
      this.ownsRun(session, streaming)
    ) {
      try { this.context.requeueHostMessage(session.summary.id, streaming.input.text, streaming.origin.names, streaming.originUsage) }
      catch (requeueError) { process.stderr.write(`[host] 宿主消息交还失败（${session.summary.id}）: ${String(requeueError)}\n`) }
    }
    // 仍未写入转录确认的后台 Shell 读取/停止终态回执：退回 pending 防吞通知
    if (streaming.pendingShellCalls !== undefined && streaming.pendingShellCalls.size > 0) {
      const pendingIds = [...streaming.pendingShellCalls.values()].flat()
      streaming.pendingShellCalls.clear()
      this.context.releaseShellDelivery?.(session.summary.id, pendingIds)
    }
    if (!this.ownsRun(session, streaming)) return Promise.resolve()
    // 收口前排空 pi 残余 steering 队列：未消费的宿主通知交还队列（prefixOnly），防止泄漏到下次用户提交时丢失来源映射
    if (session.pi !== undefined && typeof session.pi.clearQueue === 'function' &&
      (session.pi.pendingMessageCount > 0 || session.pi.agent.peekQueuedMessages().length > 0)) {
      const { steering } = session.pi.clearQueue()
      for (const text of steering) {
        const consumed = consumeHostOrigin(streaming, text)
        if (!consumed.found || consumed.origin === undefined || !('names' in consumed.origin)) continue
        try { this.context.requeueHostMessage(session.summary.id, text, consumed.origin.names, consumed.origin.usage) }
        catch (requeueError) { process.stderr.write(`[host] 队列残留宿主消息交还失败（${session.summary.id}）: ${String(requeueError)}\n`) }
      }
    }
    const outputsEmpty = streaming.turnId === undefined || this.context.outputs.finishEmpty(session.summary.id, streaming.turnId, streaming)
    const changesEmpty = streaming.turnId === undefined || this.context.changes.finishEmpty(session.summary.id, streaming.turnId, streaming)
    if (outputsEmpty && changesEmpty && !this.context.officeCandidates?.hasRun(session.summary.id, streaming)) {
      this.streaming.delete(session.summary.id)
      void this.context.artifacts.collect()
      complete()
      return Promise.resolve()
    }
    streaming.finalization = (async () => {
      if (streaming.turnId !== undefined && !outputsEmpty) {
        try { await this.context.outputs.finalize(session.summary.id, streaming.turnId, streaming, outcome) }
        catch (error) {
          if (this.ownsRun(session, streaming)) {
            try {
              const saved = await this.context.outputs.lastConfirmed(session.summary.id, streaming.turnId)
              if (saved !== undefined && this.ownsRun(session, streaming)) this.context.notify('outputs.updated', saved)
            } catch (readError) { process.stderr.write(`[outputs] 结算失败后回读确认版失败: ${readError instanceof Error ? readError.message : String(readError)}\n`) }
            if (this.ownsRun(session, streaming)) this.context.notify('outputs.error', { sessionId: session.summary.id, turnId: streaming.turnId, message: error instanceof Error ? error.message : String(error) })
          }
        }
      }
      if (streaming.turnId !== undefined && !changesEmpty) {
        try { await this.context.changes.finalize(session.summary.id, streaming.turnId, streaming, outcome) }
        catch (error) {
          if (this.ownsRun(session, streaming)) {
            this.context.notify('changes.error', { sessionId: session.summary.id, turnId: streaming.turnId, message: error instanceof Error ? error.message : String(error) })
          }
        }
      }
      try { await this.context.officeCandidates?.releaseRun(session.summary.id, streaming) }
      catch (error) { process.stderr.write(`[office] 候选回收失败: ${String(error)}\n`) }
      if (!this.ownsRun(session, streaming)) return
      this.streaming.delete(session.summary.id)
      void this.context.artifacts.collect()
      complete()
    })()
    return streaming.finalization
  }


  finishPreparingRun(session: Session, pi: AgentSession, streaming: StreamingState): boolean {
    if (!this.ownsRun(session, streaming)) return true
    if (!streaming.stopRequested) return false
    this.saveUnstartedInput(pi, streaming)
    session.inspector?.runFailed('已停止')
    streaming.finalization = this.finishRun(session, streaming, 'aborted', () => this.context.notify('run.failed', {
      runId: streaming.runId, turnId: streaming.turnId, sessionId: session.summary.id, reason: 'aborted', message: '已停止',
      messages: displaySegments(streaming)
    }))
    return true
  }


  /** RPC分派回调横跨input/auth与core启动，不在started里抛错破坏pi的finally。 */
  async promptRun(session: Session, pi: AgentSession, streaming: StreamingState, text: string): Promise<void> {
    streaming.disposition = undefined
    // dispose会断开AgentSession自己的core监听，但它不能杀掉已进入的input异步准备。
    // 直接订阅公开Agent，仅守住本次第一次启动；先退订再取消，不能误伤settled后的新run。
    const unsubscribe = pi.agent.subscribe((event) => {
      if (event.type !== 'agent_start') return
      unsubscribe()
      if (!this.ownsRun(session, streaming) || streaming.stopRequested) void pi.abort()
    })
    let disposition: StreamingState['disposition']
    try {
      disposition = await pi.prompt(text, {
        images: streaming.inputDelivered ? undefined : streaming.images,
        ...(streaming.referenceInput !== undefined && { expandPromptTemplates: false }),
        preflightResult: (disposition) => {
          if (!this.ownsRun(session, streaming)) return
          streaming.disposition = disposition
          if (disposition === 'started' && streaming.stopRequested) void pi.abort()
        }
      }).then(() => streaming.disposition)
    } finally {
      unsubscribe()
    }
    if (!this.ownsRun(session, streaming)) return
    if (disposition === 'handled') {
      // handled没有agent_settled；调用已收敛后才允许补输入/释放本次预约。
      this.saveUnstartedInput(pi, streaming)
      if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
      session.inspector?.runCompleted({ text: '', thinking: '' })
      await this.finishRun(session, streaming, 'completed', () => this.context.notify('run.completed', { runId: streaming.runId, turnId: streaming.turnId, sessionId: session.summary.id, messages: displaySegments(streaming) }))
    }
  }


  /**
   * 末条是否为可续写的 length 截断(R6③):纯文本/思考被截且续写预算未尽。
   * **正文非空才续**:正文为空 = 输出预算被
   * 夹到趋零(room 耗尽),续写只会立即再截 —— 实测 20K 窗空回复连烧 11 次
   * 请求毫无产出。此时截断是「真没地方写」,正确出路是压缩腾地(动作条
   * 「立即压缩」),不是续写。agent_settled(抑制终态)与 settleRun(注入
   * 续写)两处同读,消费方扣减。
   */
  lengthContinuable(agent: Agent, sessionId: string): boolean {
    if ((this.continuationBudget.get(sessionId) ?? 0) <= 0) return false
    const last = agent.state.messages.at(-1)
    return (
      last !== undefined &&
      last.role === 'assistant' &&
      last.stopReason === 'length' &&
      !last.content.some((block) => block.type === 'toolCall') &&
      last.content.some((block) => block.type === 'text' && block.text.trim() !== '')
    )
  }


  /**
   * prompt 落定后的续写链(R6③):pi.prompt resolve = 该轮生命周期全部结束
   * （provider 重试/溢出恢复已在内部消化）；此处只剩 AUTO_CONTINUE —— 可续写
   * 截断 → 注入显式 continue 消息再跑（新 prompt 生命周期），直到 run 以终态
   * （成功 / 失败 / 预算尽后的截断）落定。agent_settled 只在链不再续跑的
   * 那一轮发射终态（见其分支）。
   */
  async settleRun(session: Session, pi: AgentSession, streaming: StreamingState): Promise<void> {
    const sessionId = session.summary.id
    for (;;) {
      const finalization = streaming.finalization
      if (finalization !== undefined) { await finalization; return }
      // run 级中止不一定改写末条 length 或 errorMessage；终态释放的是本次账本。
      // 捕获实例而非只查 has，避免旧 prompt 收尾时误认随后开始的新 run。
      if (this.streaming.get(sessionId) !== streaming) return
      if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
      if (streaming.disposition === 'queued') return
      if (!this.lengthContinuable(pi.agent, sessionId)) return
      this.continuationBudget.set(sessionId, (this.continuationBudget.get(sessionId) ?? 0) - 1)
      await this.promptContinuation(session, pi, streaming)
    }
  }

  /** 以结构化 continue 来源标记触发一次自动/手动续写，未写入转录前异常时回滚登记。 */
  private async promptContinuation(session: Session, pi: AgentSession, streaming: StreamingState): Promise<void> {
    noteHostOrigin(streaming, AUTO_CONTINUE_MESSAGE, { kind: 'continue' })
    const beforeCount = streaming.hostOrigins?.get(AUTO_CONTINUE_MESSAGE)?.length ?? 0
    try {
      await this.promptRun(session, pi, streaming, AUTO_CONTINUE_MESSAGE)
    } finally {
      const afterCount = streaming.hostOrigins?.get(AUTO_CONTINUE_MESSAGE)?.length ?? 0
      if (afterCount >= beforeCount) unnoteHostOrigin(streaming, AUTO_CONTINUE_MESSAGE)
    }
  }


  /**
   * 手动续写入口(session.continue,截断动作条「继续生成」):对末条 length
   * 截断注入显式 continue 消息再跑。与自动路同消息同链,预算重新给满
   * (用户点按钮 = 明确要继续);自动路的单 run 已收尾,这里是 UI 眼里的
   * 新一段(run.started + 新 streaming),完成后 run.completed 的 stopReason
   * 非 length 会自然熄掉宿主的截断提示。
   */
  async continueSession(
    sessionId: string,
    desktopOrigin = false,
    webCallerKind: import('../web/types').WebCallerKind = 'restricted'
  ): Promise<{ ok: true; runId?: string; turnId?: string }> {
    const session = this.context.requireSession(sessionId)
    this.context.assertWorkspaceAvailable(session)
    if (this.busy(sessionId)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回复、压缩或回退中，无法续写')
    }
    // 历史可能存在迁移冲突；读取失败须发生在预约之前，不能留下没有终态的运行。
    const previousUser = this.context.messages(sessionId).findLast(message => message.role === 'user')
    const workspace = this.context.captureWorkspace(session)
    const previousContext = previousUser?.fileContext
    if (previousContext !== undefined && (previousContext.cwd !== workspace.cwd || JSON.stringify(previousContext.roots) !== JSON.stringify(workspace.roots)))
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '项目目录已变化，请发送新消息开始新的回合')
    const turnId = previousUser?.turnId
    const selection = this.context.selections.resolve(session)
    this.context.selections.accept(session, selection)
    this.continuationBudget.set(sessionId, AUTO_CONTINUE_LIMIT)
    session.summary.updatedAt = Date.now()
    this.context.persist(sessionId)

    const streaming: StreamingState = {
      workspace,
      runId: crypto.randomUUID(),
      selection,
      turnId,
      fileReferences: new Map(),
      messageId: `m-${crypto.randomUUID()}`,
      stopRequested: false,
      baseSegments: [],
      input: null,
      inputDelivered: false,
      disposition: undefined,
      segments: [],
      text: '',
      thinking: '',
      tools: [],
      // 只有受信桌面发起的续写，且上一轮本身也是受信桌面回合时，才延续后台 Shell 能力。
      desktopOrigin: desktopOrigin && session.lastTurnFromDesktop === true,
      // 续写只能继承不高于当前入口且上一轮已具备的联网调用主体，不能凭上一轮桌面身份越权。
      webCallerKind: webCallerKind === 'desktop' && session.lastWebCallerKind === 'desktop'
        ? 'desktop'
        : webCallerKind === 'headless-stdio' && session.lastWebCallerKind === 'headless-stdio'
          ? 'headless-stdio'
          : 'restricted'
    }
    this.context.ensureInspector(session).runStarted(AUTO_CONTINUE_MESSAGE, this.context.ensureSystemPrompt(session), selection.thinkingLevel)
    this.context.artifacts.invalidate()
    this.streaming.set(sessionId, streaming)
    this.context.notify('run.started', { sessionId, runId: streaming.runId, turnId: streaming.turnId })
    try {
      await this.context.artifacts.beforeWrite()
      const pi = await this.context.ensurePiSession(session, selection)
      if (!this.ownsRun(session, streaming)) return { ok: true, runId: streaming.runId, turnId: streaming.turnId }
      // 显示转录保留压缩影子区，不能只用模型上下文裁剪后的旧回答做替换。
      const source = readPiTranscript(this.context.transcriptCwd(session), this.context.hostRoot, sessionId) ?? pi.agent.state.messages
      const projected = toChatMessages(source)
      const userAt = projected.findLastIndex((message) => message.role === 'user')
      streaming.turnId = projected[userAt]?.turnId
      streaming.fileContext = projected[userAt]?.fileContext
      if (streaming.turnId !== undefined) {
        if (streaming.fileContext !== undefined) this.context.outputs.begin(sessionId, streaming.turnId, streaming, true)
        this.context.changes.begin(sessionId, streaming.turnId, streaming, workspace.roots, true)
      }
      streaming.baseSegments = projected.slice(userAt + 1).filter((message) => message.role === 'assistant')
      if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return { ok: true, runId: streaming.runId, turnId: streaming.turnId } }
      const last = pi.agent.state.messages.at(-1)
      if (last === undefined || last.role !== 'assistant' || last.stopReason !== 'length') {
        throw new ProtocolError(RpcErrorCode.InvalidRequest, '末条回复不是输出截断，无需续写')
      }
      if (!last.content.some((block) => block.type === 'text' && block.text.trim() !== '')) {
        throw new ProtocolError(RpcErrorCode.InvalidRequest, '回复为空截断（输出预算已耗尽），续写无意义 —— 请先压缩上下文腾出空间')
      }
      await this.context.selections.apply(session, pi, selection, () => this.ownsRun(session, streaming) && !streaming.stopRequested, streaming.runId)
      if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return { ok: true, runId: streaming.runId, turnId: streaming.turnId } }
      this.context.syncDelegationTools?.(sessionId, pi)
      this.context.syncShellTools?.(sessionId, streaming.desktopOrigin === true, pi)
      this.context.syncWebTools?.(sessionId, streaming.webCallerKind ?? 'restricted', pi)
      this.context.ensureInspector(session).runConfigured(pi.thinkingLevel)
      await this.promptContinuation(session, pi, streaming)
      await this.settleRun(session, pi, streaming)
    } catch (error) {
      // pi.prompt 前置拒绝（鉴权/压缩窗口竞态等）：run.started 已发，宿主等
      // 终态 —— 清 streaming 补发 run.failed 后把错误照常交给 dispatch 转错
      // 误响应帧（手动动作要双通道显式反馈）
      if (this.streaming.get(sessionId) === streaming) {
        await this.finishRun(session, streaming, 'error', () => this.context.notify('run.failed', {
          runId: streaming.runId, turnId: streaming.turnId,
          sessionId,
          reason: 'error',
          message: error instanceof Error ? error.message : String(error),
          ...(streaming.baseSegments.length > 0 && { messages: displaySegments(streaming) })
        }))
      }
      throw error
    }
    return { ok: true, runId: streaming.runId, turnId: streaming.turnId }
  }


  /**
   * 手动压缩入口（session.compact）→ pi AgentSession.compact()。
   * 无可压缩/刚压过以协议错误显式反馈（手动动作要明确结果；pi 的抛错文案
   * "Already compacted" / "Nothing to compact" 映射于此），失败原样上抛。
 * 压缩进度经 compaction_start/end 事件（转译层 → compaction.started/
 * completed）。
   */
  async compactSession(sessionId: string, instructions?: string): Promise<{ tokensBefore: number; tokensAfter: number }> {
    const session = this.context.requireSession(sessionId)
    this.context.assertWorkspaceAvailable(session)
    if (this.busy(sessionId)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回复、压缩或回退中，请等待完成后再压缩')
    }
    const selection = this.context.selections.resolve(session)
    this.context.selections.accept(session, selection)
    const operation = { operationId: crypto.randomUUID(), stopRequested: false }
    this.compacting.set(sessionId, operation)
    try {
      const pi = await this.context.ensurePiSession(session, selection)
      if (this.context.sessions.get(sessionId) !== session || this.compacting.get(sessionId) !== operation) {
        throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话已结束，压缩未启动')
      }
      if (operation.stopRequested) throw new ProtocolError(RpcErrorCode.InvalidRequest, '压缩已中止')
      const owns = () => this.context.sessions.get(sessionId) === session && this.compacting.get(sessionId) === operation && !operation.stopRequested
      await this.context.selections.apply(session, pi, selection, owns)
      if (!owns()) throw new ProtocolError(RpcErrorCode.InvalidRequest, '压缩已中止或会话已结束')
      const result = await pi.compact(instructions)
      return {
        tokensBefore: result.tokensBefore,
        // pi 的后置估算缺省（极端：无 usage 锚点）时诚实回落 before 值 ——
        // 协议 tokensAfter 必填，宿主指示器按"未降"呈现
        tokensAfter: result.estimatedTokensAfter ?? result.tokensBefore
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/Already compacted|Nothing to compact/.test(message)) {
        // 映射前的原文留诊断（统一文案对宿主友好，排障要看 pi 的具体守卫）
        process.stderr.write(`[host] 手动压缩被拒（pi 原文）: ${message}\n`)
        throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话无可压缩内容（刚压缩过或近期内容不足保留窗口）')
      }
      throw error
    } finally {
      if (this.compacting.get(sessionId) === operation) {
        this.compacting.delete(sessionId)
        if (!operation.stopRequested) this.context.onCompactEnded?.(sessionId)
      }
    }
  }


  abort(sessionId: string): boolean {
    const session = this.context.sessions.get(sessionId)
    const streaming = this.streaming.get(sessionId)
    const compacting = this.compacting.get(sessionId)
    if (session === undefined || (streaming === undefined && compacting === undefined)) return false
    if (this.context.titleTasks.get(sessionId)?.owner === streaming) this.context.cancelTitle(sessionId, '用户停止首轮')
    if (streaming !== undefined) {
      streaming.stopRequested = true
      streaming.workspaceObservation?.close()
      streaming.attachmentPreparation?.abort()
    }
    if (compacting !== undefined) compacting.stopRequested = true
    this.context.onRetryStopped?.(sessionId)
    this.context.onShellDeferred?.(sessionId)
    // pi.abort 是 async（等 run 收尾）；受理即返回（同步合同）。挂起审批经
    // signal listener 收尾（见 decideApproval），run 必然落地终态
    if (session.pi !== undefined) void session.pi.abort()
    return true
  }
}
