/** RunCoordinator拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { Agent, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model, MutableModels } from '@earendil-works/pi-ai'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import type {
  AgentSession
} from '@earendil-works/pi-coding-agent'
import { formatDimensionNote, resizeImage } from '@earendil-works/pi-coding-agent'
import { existsSync, readFileSync } from 'node:fs'
import type { ChatMessage, McpPromptRef, McpResourceRef, SubagentTurnOrigin, SubagentUsageSummary, SubmittedSkillRef } from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import type { DirectoryRef } from '../../../shared/attachments'
import type { OutputOutcome } from '../../../shared/outputs'
import type { KernelNotifier } from '../../kernel/contract'
import {
  readPiTranscript
} from '../../kernel/pi-session-factory'
import { SessionArtifactRetention } from '../artifact-retention'
import { DirectoryGrants } from '../attachments/directory-grants'
import { assertNewImageMessage } from '../attachments/request-limits'
import { AttachmentService } from '../attachments/service'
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
import { AUTO_CONTINUE_LIMIT, DEFAULT_PROVIDER, INIT_COMMAND_PROMPT, noteHostOrigin, Session, StreamingState, TITLE_MAX_CHARS, WorkspaceSnapshot } from './state'
import { SessionTitleConfig } from './title-config'
interface RunCoordinatorContext {
  readonly requireSession: (sessionId: string) => Session
  readonly assertWorkspaceAvailable: (session: Session) => void
  readonly captureWorkspace: (session: Session) => WorkspaceSnapshot
  readonly workspaceRoots: (session: Session) => string[]
  readonly skillStore: SkillStore
  readonly models: MutableModels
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
  readonly ensurePiSession: (session: Session) => Promise<AgentSession>
  readonly activateExplicitOfficeSkills: (session: Session, refs: readonly string[]) => void
  readonly mcpRuntime: McpRuntimeManager
  readonly projectIdOf: (session: Session) => string | undefined
  readonly sessions: Map<string, Session>
  readonly titleTasks: Map<string, { controller: AbortController; trace: TitleTrace; inspector: SessionInspector; owner: StreamingState; response?: AssistantMessage }>
  readonly cancelTitle: (sessionId: string, reason: string) => void
  readonly messages: (sessionId: string) => ChatMessage[]
  /** 会话所属项目正在切换目录（宿主消息投递期间的并发护栏，与 submit 的同步拒绝同源） */
  readonly projectBusy: (session: Session) => boolean
  /** 合成回合在没有任何一段回答时失败：宿主消息交还子会话座，由它在下一回合首次模型请求前再送 */
  readonly requeueHostMessage: (sessionId: string, text: string, names: readonly string[], usage: SubagentUsageSummary | undefined) => void
  /** 父会话下一次运行在首次模型请求前代送的宿主消息（失联说明、挂起与交还的通知）；没有就为空 */
  readonly takeHostPrefix: (sessionId: string) => HostPrefixMessage[]
  /** 键入式点名（/agent:<类型> <任务>）的受理解析：与 subagent 工具同一套类型解析；解析不出即同步拒绝 */
  readonly resolveNamedAgent: (session: Session, requested: string) => AgentTypeResolution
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
  compacting = new Map<string, { stopRequested: boolean }>()

  /**
   * length 续写剩余次数(按会话):submit/手动续写时重置为 3。
   * agent_settled(抑制终态)与 settleRun(注入续写)两处同读 —— 前者据此抑制
   * 终态(续写还会接着跑),后者据此决定是否注入续写消息并扣减
   */
  continuationBudget = new Map<string, number>()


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
   * busy 判定（单一账本 = streaming map + 手动压缩集）：streaming 窗口覆盖
   * "受理→agent_settled 终态"全程，比 pi 的 isStreaming 更宽（后者在 pi 内聚
   * 恢复/续写链的 run 间隙会瞬时为 false，查它会放双 prompt 进同一个链）。
   */
  submit(
    sessionId: string,
    text: string,
    model?: string,
    thinkingLevel?: string,
    provider?: string,
    attachmentIds: string[] = [],
    inputId: string = crypto.randomUUID(),
    directories: DirectoryRef[] = [],
    skills: SubmittedSkillRef[] = [],
    command?: { name: 'init' },
    mcpResources: McpResourceRef[] = [],
    mcpPrompts: McpPromptRef[] = [],
    draftId?: string
  ): { runId: string; turnId: string } {
    const session = this.context.requireSession(sessionId)
    this.context.assertWorkspaceAvailable(session)
    const workspace = this.context.captureWorkspace(session)
    // 工作区复查（多根）：任一根目录被删/移动 → 显式报错（外部世界会变，
    // 静默继续 = 模型对不存在的目录输出幻觉操作）。同步 throw → dispatch 错误帧
    for (const root of this.context.workspaceRoots(session)) {
      if (!existsSync(root)) {
        throw new ProtocolError(RpcErrorCode.InvalidRequest, `工作区目录不存在或已被移动: ${root}`)
      }
    }
    if (this.streaming.has(sessionId) || this.compacting.has(sessionId)) {
      // 文案不带 sessionId（渲染层 lastError 直出给用户看；定位信息走日志）
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回复中，请先停止或等待完成')
    }
    if (command?.name === 'init' && workspace.roots.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '/init 需要先绑定项目或工作区目录')
    }
    this.context.skillStore.assertSkillsAvailable(skills, workspace.roots)
    // 键入式点名 /agent:<类型> <任务>：类型在受理段解析、解析不出同步驳回（用户消息尚未落盘）。
    // 带结构化技能/命令实体时正文是它们的任务文本，不按点名解释
    const namedAgent = skills.length === 0 && command === undefined ? this.namedAgent(session, text) : undefined
    let target: Model<Api> | undefined
    if (model) {
      // provider 双键限定优先：同名模型会被多家目录收录（azure 目录也有
      // deepseek-v4-pro），id 单键全局查找按注册序撞 azure 那份 → "Provider
      // is not configured: azure"。UI 选择时的 provider 原样下发即可消歧；
      // 未带 provider 的老宿主保持旧解析序（默认 provider 优先 → 全局 id）
      target = provider !== undefined
        ? this.context.models.getModel(provider, model)
        : this.context.models.getModel(DEFAULT_PROVIDER, model) ?? this.context.models.getModels().find((m) => m.id === model)
      if (!target) throw new Error(`未知模型: ${model}`)
    }
    if (target !== undefined && thinkingLevel !== undefined && !getSupportedThinkingLevels(target).includes(thinkingLevel as ThinkingLevel)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `模型 ${target.id} 不支持思考档 ${thinkingLevel}；可用档位：${getSupportedThinkingLevels(target).join(', ')}`)
    }

    if (directories.length > 0) {
      if (draftId === undefined) throw new Error('目录提交需要草稿身份')
      directories = this.context.directoryGrants.prepare(draftId, directories)
      directories.forEach(ref => this.context.directoryGrants.resolve(ref.id!, ref.owner!))
    }
    const attachments = this.context.attachments.claim(attachmentIds, sessionId)
    const firstInput = session.autoTitle === 'ready'
    // 恢复的 ready 若已落过真实 user，则只消费资格，不能把下一条错当首条。
    const previousInput = firstInput && (session.legacyTranscript ?? readPiTranscript(
      this.context.transcriptCwd(session), this.context.hostRoot, sessionId
    ) ?? []).some((message) => message.role === 'user')
    if (firstInput) session.autoTitle = 'attempted'
    if (firstInput && !previousInput && session.summary.titleManual !== true) {
      const entityFallback = [
        ...(command !== undefined ? [`/${command.name}`] : []),
        ...skills.map((ref) => `$${SkillStore.refLabel(ref)}`),
        ...[...attachments, ...directories].map((a) => a.name)
      ].join('、')
      session.summary.title = (text.trim() || entityFallback).slice(0, TITLE_MAX_CHARS) || session.summary.title
    }
    session.summary.updatedAt = Date.now()
    let titleSaved = false
    // 辅助任务要求消费资格真实落盘；失败只影响标题，不能挡住主对话。
    if (firstInput) {
      try { this.context.writeSession(session); titleSaved = true }
      catch (error) { process.stderr.write(`[host] 自动标题资格保存失败（${sessionId}）: ${String(error)}\n`) }
    } else this.context.persist(sessionId)
    if (firstInput && !previousInput) this.context.notify('session.summaryChanged', { summary: { ...session.summary } })

    const runId = crypto.randomUUID()
    this.context.ensureInspector(session).runStarted(text, this.context.ensureSystemPrompt(session), thinkingLevel)
    const streaming: StreamingState = {
      workspace,
      runId,
      turnId: inputId,
      fileReferences: new Map(),
      messageId: `m-${crypto.randomUUID()}`,
      stopRequested: false,
      baseSegments: [],
      input: { text, timestamp: Date.now() },
      inputDelivered: false,
      disposition: undefined,
      segments: [],
      text: '',
      thinking: '',
      tools: [],
      ...(namedAgent !== undefined && { namedAgent }),
    }
    const titlePolicy = this.context.titleSettings.get()
    if (mcpResources.length > 0 || mcpPrompts.length > 0) streaming.mcpInput = { text, resources: mcpResources, prompts: mcpPrompts, bound: false }
    if (firstInput && !previousInput && titleSaved && titlePolicy.enabled && session.summary.titleManual !== true) {
      streaming.titleInput = {
        text: Array.from([
          text,
          ...(command !== undefined ? [`/${command.name}`] : []),
          ...skills.map((ref) => `$${SkillStore.refLabel(ref)}`),
          ...attachments.map((item) => item.name),
          ...directories.map((item) => item.name)
        ].join('\n')).slice(0, 4_000).join('')
      }
    }
    if (skills.length > 0 || command !== undefined) {
      streaming.skillInput = {
        text,
        ...(skills.length > 0 && { skills }),
        ...(command !== undefined && { command }),
        bound: false
      }
      if (skills.length > 0) streaming.explicitSkills = this.context.skillStore.resolveSkillIdentities(skills, workspace.roots)
    }
    // 能力转授排在同步业务校验之后；失败提交不能把其他草稿的路径带入会话。
    if (directories.length > 0) directories = this.context.directoryGrants.claim(draftId!, directories, sessionId, inputId)
    if (attachments.length > 0 || directories.length > 0) streaming.attachmentInput = {
      inputId, text, attachments,
      ...(directories.length > 0 && { directories }), bound: false
    }
    this.context.artifacts.invalidate()
    this.streaming.set(sessionId, streaming)
    this.context.notify('run.started', { sessionId, runId, turnId: inputId, input: streaming.input! })
    this.context.outputs.begin(sessionId, inputId, streaming)
    this.context.changes.begin(sessionId, inputId, streaming, workspace.roots)
    this.continuationBudget.set(sessionId, AUTO_CONTINUE_LIMIT)
    void this.driveRun(session, text, target, thinkingLevel, streaming).catch((error: unknown) => this.failRun(session, streaming, error))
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
      if (streaming.attachmentInput !== undefined && session.pi !== undefined) this.saveUnstartedInput(session.pi, streaming)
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
  deliver(sessionId: string, text: string, origin: SubagentTurnOrigin, usage: SubagentUsageSummary | undefined): Delivery {
    const session = this.context.sessions.get(sessionId)
    if (session === undefined) return 'dropped'
    if (session.summary.archivedAt !== undefined) return 'held'
    if (this.streaming.has(sessionId) || this.compacting.has(sessionId) || this.context.projectBusy(session)) return 'busy'
    const workspace = this.context.captureWorkspace(session)
    // 工作区根被删/移（多根复查，同 submit）：合成回合没有用户在场修正，挂起等调用方稍后重试
    const missingRoot = this.context.workspaceRoots(session).find((root) => !existsSync(root))
    if (missingRoot !== undefined) {
      process.stderr.write(`[host] 宿主消息未投递（${sessionId}）：工作区目录不存在或已被移动: ${missingRoot}\n`)
      return 'held'
    }
    const runId = crypto.randomUUID()
    const turnId = crypto.randomUUID()
    this.context.ensureInspector(session).runStarted(text, this.context.ensureSystemPrompt(session))
    const streaming: StreamingState = {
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
      ...(usage !== undefined && { originUsage: usage, subagentUsage: usage, turnHostUsage: usage })
    }
    this.context.artifacts.invalidate()
    this.streaming.set(sessionId, streaming)
    this.context.notify('run.started', { sessionId, runId, turnId, origin })
    this.context.outputs.begin(sessionId, turnId, streaming)
    this.context.changes.begin(sessionId, turnId, streaming, workspace.roots)
    this.continuationBudget.set(sessionId, AUTO_CONTINUE_LIMIT)
    void this.driveRun(session, text, undefined, undefined, streaming).catch((error: unknown) => this.failRun(session, streaming, error))
    return 'started'
  }


  /** submit 异步段：装配 pi 内核 → 应用模型/思考档 → prompt → 续写链收尾 */
  async driveRun(
    session: Session,
    text: string,
    model: Model<Api> | undefined,
    thinkingLevel: string | undefined,
    streaming: StreamingState
  ): Promise<void> {
    await this.context.artifacts.beforeWrite()
    const pi = await this.context.ensurePiSession(session)
    if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
    if (model !== undefined) {
      // setModel 判等：pi 为每次调用落 model_change 条目（空消息），重复 set
      // 同一模型会在树里堆空条目 —— 压缩切点的「空条目回退」（findProjected-
      // CutPoint 末段把切点从 user 边界挪过空条目）会让 startsTurn 误判为
      // false → 本应整回合摘要的压缩被拆成 split-turn（实测：每回合 setModel
      // → 全部压缩走 turn-prefix 路径）。只在模型真变时调用
      // pi.model 是 getter（首回合前可能 undefined —— factory 的默认模型在
      // 目录查不到时 createAgentSession 不带 model）；显式收窄后判等
      const current = pi.model
      if (current === undefined || current.id !== model.id || current.provider !== model.provider) {
        await pi.setModel(model)
        if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
      } else {
        // 同名模型的本地能力/端点定义也可更新；只刷新公开 Agent 状态，不追加虚假的模型切换条目。
        pi.agent.state.model = model
      }
      // 思考预算跟随模型：预算是模型属性，切模型换预算。
      // pi 的预算消费在请求选项层（Agent.thinkingBudgets 逐 prompt 带进
      // streamFn 选项），setModel 不动它，此处直赋（字段公开，官方同款手法）
      pi.agent.thinkingBudgets = model.thinkingBudgets
    }
    if (thinkingLevel !== undefined && pi.model !== undefined && !getSupportedThinkingLevels(pi.model).includes(thinkingLevel as ThinkingLevel)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `模型 ${pi.model.id} 不支持思考档 ${thinkingLevel}；可用档位：${getSupportedThinkingLevels(pi.model).join(', ')}`)
    }
    if (thinkingLevel !== undefined && pi.thinkingLevel !== thinkingLevel) {
      // 已按当前模型能力拒绝不支持的档位，不能让 pi 静默钳制后仍展示请求值。
      pi.setThinkingLevel(thinkingLevel as ThinkingLevel)
    }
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
        const parsed = this.context.skillStore.parseSkillCommand(text, roots)
        if (parsed !== undefined) {
          streaming.explicitSkills = this.context.skillStore.resolveSkillIdentities([parsed.ref], roots)
          this.context.activateExplicitOfficeSkills(session, [parsed.ref])
          prompt = buildManualSkillPrompt([parsed.ref], parsed.args)
        } else {
          prompt = text
        }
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
      const lines: string[] = []
      const nativeCount = pi.model?.input.includes('image') === true ? refs.filter((ref) => ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref.mime)).length : 0
      assertNewImageMessage(nativeCount, pi.model)
      for (const [index, ref] of refs.entries()) {
        const nativeImage = pi.model?.input.includes('image') === true && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref.mime)
        if (nativeImage) {
          // pi 的 prompt 归一化会把解码失败降成 omitted 文本；先显式预检，不能让 UI 显示已发送而静默丢图。
          const processed = await resizeImage(readFileSync(prepared[index].locator), ref.mime, pi.model.inputLimits?.images?.resize)
          if (this.finishPreparingRun(session, pi, streaming)) { await streaming.finalization; return }
          if (processed === null) throw new Error(`图片无法解码或缩放：${ref.name}。可重新附加或检查图片文件。`)
          images.push({ type: 'image', data: processed.data, mimeType: processed.mimeType })
          const note = formatDimensionNote(processed)
          if (note !== undefined) lines.push(note)
        }
        lines.push(JSON.stringify({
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
      assertNewImageMessage(streaming.images.length, pi.model)
      prompt += prepared.text
    }
    // 子会话座赶在首次模型请求前送达的宿主消息（重启对账的失联说明、挂起与交还的通知）：直接进转录，
    // 不另起回合——紧接着的这次请求本来就要发生，这就是最早的送达时机
    this.prependHostMessages(session.summary.id, pi, streaming, this.context.takeHostPrefix(session.summary.id))
    await this.promptRun(session, pi, streaming, prompt)
    await this.settleRun(session, pi, streaming)
  }

  /**
   * 宿主消息先于本回合的输入落进转录（带隐藏前缀，不绑定回合来源、不成泡），并让内核上下文看到它们。
   * 每条都先登记：内核因此不把它们当成本回合的首条输入；带来源的（交还、挂起的结算通知）落盘时写来源条目，
   * 历史投影据它还原本回合的子会话用量
   */
  private prependHostMessages(sessionId: string, pi: AgentSession, streaming: StreamingState, messages: HostPrefixMessage[]): void {
    if (messages.length === 0) return
    let originMerged = false
    for (const message of messages) {
      noteHostOrigin(streaming, message.text, message.origin ?? null)
      if (streaming.origin !== undefined && message.origin !== undefined) {
        streaming.origin = mergeSubagentTurnOrigin(streaming.origin, message.origin)
        originMerged = true
      }
      pi.sessionManager.appendMessage({ role: 'user', content: message.text, timestamp: Date.now() })
    }
    pi.refreshContext()
    if (originMerged && streaming.origin !== undefined) {
      this.context.notify('subagents.originUpdated', { sessionId, turnId: streaming.turnId, origin: streaming.origin })
    }
  }


  /** 本次准备链只认捕获的对象；删除/退出或旧终态之后不得继续起跑。 */
  ownsRun(session: Session, streaming: StreamingState): boolean {
    return this.context.sessions.get(session.summary.id) === session && this.streaming.get(session.summary.id) === streaming
  }


  saveUnstartedInput(pi: AgentSession, streaming: StreamingState): void {
    if (streaming.input === null || streaming.inputDelivered) return
    pi.sessionManager.appendMessage({ role: 'user', content: streaming.input.text, timestamp: streaming.input.timestamp })
    pi.refreshContext()
    streaming.inputDelivered = true
  }


  /** 产物保存与模型结果分开记错；预约直到文件终态落定才释放。所有收口共用此门。 */
  finishRun(session: Session, streaming: StreamingState, outcome: OutputOutcome, complete: () => void): Promise<void> {
    if (outcome === 'aborted' && this.context.titleTasks.get(session.summary.id)?.owner === streaming) this.context.cancelTitle(session.summary.id, '首轮已停止')
    if (streaming.finalization !== undefined) return streaming.finalization
    // 合成回合没等到任何一段回答就收场（装配或请求失败、准备期被停）：宿主消息没进模型，交还子会话座，
    // 由它在下一回合首次模型请求前再送——结算通知没有用户来重试。用户主动停止、或已有完整段
    // （模型处理过这条消息）的不重送
    if (
      streaming.origin !== undefined &&
      streaming.input !== null &&
      streaming.segments.length === 0 &&
      (outcome === 'error' || !streaming.inputDelivered) &&
      this.ownsRun(session, streaming)
    ) {
      try { this.context.requeueHostMessage(session.summary.id, streaming.input.text, streaming.origin.names, streaming.originUsage) }
      catch (requeueError) { process.stderr.write(`[host] 宿主消息交还失败（${session.summary.id}）: ${String(requeueError)}\n`) }
    }
    if (!this.ownsRun(session, streaming)) return Promise.resolve()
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
        images: streaming.inputDelivered ? undefined : streaming.images, preflightResult: (disposition) => {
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
      await this.promptRun(session, pi, streaming, AUTO_CONTINUE_MESSAGE)
    }
  }


  /**
   * 手动续写入口(session.continue,截断动作条「继续生成」):对末条 length
   * 截断注入显式 continue 消息再跑。与自动路同消息同链,预算重新给满
   * (用户点按钮 = 明确要继续);自动路的单 run 已收尾,这里是 UI 眼里的
   * 新一段(run.started + 新 streaming),完成后 run.completed 的 stopReason
   * 非 length 会自然熄掉宿主的截断提示。
   */
  async continueSession(sessionId: string): Promise<{ ok: true; runId?: string; turnId?: string }> {
    const session = this.context.requireSession(sessionId)
    this.context.assertWorkspaceAvailable(session)
    if (this.streaming.has(sessionId) || this.compacting.has(sessionId)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回复中，无法续写')
    }
    // 历史可能存在迁移冲突；读取失败须发生在预约之前，不能留下没有终态的运行。
    const previousUser = this.context.messages(sessionId).findLast(message => message.role === 'user')
    const workspace = this.context.captureWorkspace(session)
    const previousContext = previousUser?.fileContext
    if (previousContext !== undefined && (previousContext.cwd !== workspace.cwd || JSON.stringify(previousContext.roots) !== JSON.stringify(workspace.roots)))
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '项目目录已变化，请发送新消息开始新的回合')
    const turnId = previousUser?.turnId
    this.continuationBudget.set(sessionId, AUTO_CONTINUE_LIMIT)
    session.summary.updatedAt = Date.now()
    this.context.persist(sessionId)

    const streaming: StreamingState = {
      workspace,
      runId: crypto.randomUUID(),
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
    }
    this.context.artifacts.invalidate()
    this.streaming.set(sessionId, streaming)
    this.context.notify('run.started', { sessionId, runId: streaming.runId, turnId: streaming.turnId })
    try {
      await this.context.artifacts.beforeWrite()
      const pi = await this.context.ensurePiSession(session)
      if (!this.ownsRun(session, streaming)) return { ok: true, runId: streaming.runId, turnId: streaming.turnId }
      // 显示转录保留压缩影子区，不能只用模型上下文裁剪后的旧回答做替换。
      const source = readPiTranscript(this.context.transcriptCwd(session), this.context.hostRoot, sessionId) ?? pi.agent.state.messages
      const projected = toChatMessages(source)
      const userAt = projected.findLastIndex((message) => message.role === 'user')
      streaming.turnId = projected[userAt]?.turnId
      streaming.fileContext = projected[userAt]?.fileContext
      if (streaming.turnId !== undefined) {
        this.context.outputs.begin(sessionId, streaming.turnId, streaming, true)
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
      await this.promptRun(session, pi, streaming, AUTO_CONTINUE_MESSAGE)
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
    if (this.streaming.has(sessionId) || this.compacting.has(sessionId)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回复中，请等待完成后再压缩')
    }
    const operation = { stopRequested: false }
    this.compacting.set(sessionId, operation)
    try {
      const pi = await this.context.ensurePiSession(session)
      if (this.context.sessions.get(sessionId) !== session || this.compacting.get(sessionId) !== operation) {
        throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话已结束，压缩未启动')
      }
      if (operation.stopRequested) throw new ProtocolError(RpcErrorCode.InvalidRequest, '压缩已中止')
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
      if (this.compacting.get(sessionId) === operation) this.compacting.delete(sessionId)
    }
  }


  abort(sessionId: string): boolean {
    const session = this.context.sessions.get(sessionId)
    const streaming = this.streaming.get(sessionId)
    const compacting = this.compacting.get(sessionId)
    if (session === undefined || (streaming === undefined && compacting === undefined)) return false
    if (this.context.titleTasks.get(sessionId)?.owner === streaming) this.context.cancelTitle(sessionId, '用户停止首轮')
    if (streaming !== undefined) { streaming.stopRequested = true; streaming.attachmentPreparation?.abort() }
    if (compacting !== undefined) compacting.stopRequested = true
    // pi.abort 是 async（等 run 收尾）；受理即返回（同步合同）。挂起审批经
    // signal listener 收尾（见 decideApproval），run 必然落地终态
    if (session.pi !== undefined) void session.pi.abort()
    return true
  }
}
