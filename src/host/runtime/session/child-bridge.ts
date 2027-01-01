/**
 * 子会话装配适配器（docs/模块/子会话座.md）：子会话座里唯一碰 pi 的文件。
 * 把一份 ChildRunSpec 装配成一个真实的子 AgentSession——工具面、系统提示词、设置与
 * 工作区指令都与主会话同口径按当前绑定根及创建时刻快照装配——并把 pi 事件折叠成不含 pi 类型的 ChildEvent。
 * subagents/ 经 types.ts 的类型调用它，自己不 import pi。
 *
 * 边界：
 * - 工具面是父工具面的子集：恒定禁用集、深度闸门与 MCP 收窄在 policy.ts 求交。MCP 只认
 *   父会话当前可见的工具，创建时定格；白名单没点到 MCP 时整体剔除 mcp__*，否则 pi 会把
 *   MCP 工具留在注册表里经 tool_search 可达（agent-session.ts _isActivatable，2026-12 实读）；
 * - 审批与提问上浮父会话面板，带来源与本次裁决的生效档位（收紧即时：每次裁决现算）；
 * - 运行落定即释放 pi 实例：持久的是转录，续聊走 SessionManager.open，不占着内存等下一条消息。
 */
import { join } from 'node:path'
import type { Agent, AgentMessage, ThinkingLevel } from '@earendil-works/pi-agent-core'
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type AssistantMessage, type Model, type Models } from '@earendil-works/pi-ai'
import {
  defineTool,
  type AgentSession,
  type AgentSessionEvent,
  type ModelRuntime,
  type ExtensionAPI,
  type SessionEntry,
  type ToolDefinition
} from '@earendil-works/pi-coding-agent'
import { HTML_RENDER_TOOL_NAME, htmlRenderOf, type GuardrailReason, type HtmlRenderReference, type MessageUsage, type SubagentOrigin } from '../../../protocol'
import { SessionRetryController } from '../resilience/retry-state'
import { CompactionCircuitBreaker, extractToolObservation, LoopSoftReminderGuard, type ToolTurnCallObservation } from './guardrails'
import type { FileContext, FileReference } from '../../../shared/files'
import type { HtmlRenderService } from '../html-render/service'
import { createHtmlRenderTools } from '../html-render/tools'
import { buildMcpCatalog } from '../../kernel/cogent-mcp-extension'
import { shutdownPiSession } from '../../kernel/pi-lifecycle'
import { createPiSession, type PiChildOptions } from '../../kernel/pi-session-factory'
import { PI_AGENT_DIR_NAME, piSubagentsDir } from '../../kernel/transcript'
import { createAskTool, createRequestSecretTool, type AskAnswers, type AskQuestion, type NormalizedSecretRequest, type SecretRequestOutcome } from '../interact-tools'
import {
  accumulateUsage,
  extractMcpResult,
  extractResultDiff,
  extractSubagentDetails,
  projectUsage,
  summarizeToolResult,
  tailToolResult,
  userMessageText
} from '../message-projection'
import type { McpRuntimeManager, McpRuntimeScope, McpRuntimeTool } from '../mcp/runtime'
import { buildChildSections, buildChildSystemPrompt } from '../prompts/subagent'
import { webSearchSectionText } from '../prompts/sections'
import { buildWorkspaceEnvironmentSection, buildWorkspaceInstructionsSection } from '../prompts/system'
import { filterIm3GuideSkills, formatSkillsSection } from '../skills/prompt'
import { SkillStore, type DiscoveredSkill, type LoadedSkillResult } from '../skills/store'
import { createSkillTool, type SkillForkRequest, type SkillForkResult } from '../skills/tool'
import { canDelegate, resolveChildPermission, resolveChildToolSurface } from '../subagents/policy'
import {
  SEND_MESSAGE_TOOL,
  SUBAGENT_TOOL,
  type AgentDefinition,
  type ChildApprovalSource,
  type ChildEvent,
  type ChildRun,
  type ChildRunSpec,
  type ChildTool,
  type DelegationCaller
} from '../subagents/types'
import {
  summarizeArgs,
  toolKindOf,
  toolMeta
} from '../tool-meta'
import { extractWebResult } from '../web/redact'
import type { WebCallerKind } from '../web/types'
import { Session, WorkspaceSnapshot } from './state'
import { createOfficeTools, officeInputResolver } from '../office/tools'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import type { OfficeCandidates, CandidateRun } from '../office/candidates/service'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import { OfficeSkillGuard, officeStaticToolsEnabled } from '../office/skills/guard'
import type { OfficeHtmlPrintBridge } from '../office/print/host-bridge'

export interface ChildBridgeContext {
  readonly sessions: Map<string, Session>
  readonly ensurePiSession: (session: Session) => Promise<AgentSession>
  readonly captureWorkspace: (session: Session) => WorkspaceSnapshot
  readonly workspaceRoots: (session: Session) => string[]
  readonly projectIdOf: (session: Session) => string | undefined
  readonly modelRuntime: ModelRuntime
  /** 模型目录（与 RunCoordinator 解析 submit 的 model 同一份）：定义指定的 model 按它解析 */
  readonly models: Models
  readonly mcpRuntime: McpRuntimeManager
  readonly hostRoot: string
  /** 托管工具链摘要段；与父会话同值，null = 不设段 */
  readonly runtimeSection: string | null
  readonly isIm3GuideEnabled?: () => boolean
  readonly skillStore: SkillStore
  readonly officeServices?: { office: OfficeRuntimeOwner; candidates: OfficeCandidates; leaseBridge: FileLeaseBridge; htmlPrinter?: OfficeHtmlPrintBridge }
  /** 对话内 HTML 可视化 owner：子会话用自己的工具实例，快照归父会话的树；缺省或无桌面执行器时不注册 */
  readonly htmlRenders?: HtmlRenderService
  /**
   * 子会话的工具调用上浮父会话裁决。child 给定时 approval.request 带 source，
   * 档位与计划开关取 child 的生效值（不读父会话的）。onPending 由 broker 在裁决真正
   * 挂到用户面板时调一次——只读工具、auto 档与规则命中都自动放行，不调；bridge 据此
   * 起止 interaction 事件（等待期间不算子会话停滞，也不该显示成挂起）
   */
  readonly decideApproval: (
    session: Session,
    toolName: string,
    callId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    child: ChildApprovalSource | undefined,
    onPending: () => void
  ) => Promise<import('../../kernel/approval-bridge').ApprovalDecision>
  /** 子会话的 ask_user 上浮父会话的提问面板，question.asked 带 source */
  readonly askUser: (
    session: Session,
    questions: AskQuestion[],
    signal: AbortSignal | undefined,
    source: SubagentOrigin
  ) => Promise<{ answers: AskAnswers; cancelled?: boolean }>
  /** 子会话的 request_secret 上浮父会话的凭据面板，secret.requested 带 source */
  readonly requestSecret: (
    session: Session,
    params: NormalizedSecretRequest,
    signal: AbortSignal | undefined,
    source: SubagentOrigin
  ) => Promise<SecretRequestOutcome>
  /** 子会话的模型请求钩进父会话的观测时间线（来源标在条目键值位）；链式包裹，不拆 pi 自己的接线 */
  readonly observeChild: (agent: Agent, parent: Session, origin: SubagentOrigin) => void
  /** 子会话一轮的终态：观测时间线上记本轮的模型与用量（与请求体形成同一条来源下的两相对照） */
  readonly noteChildTurn: (parent: Session, origin: SubagentOrigin, message: AssistantMessage) => void
  /**
   * 子会话里 skill 工具对 `context: fork` 技能的执行入口（子会话座提供；座未装配时缺省，技能只能在子会话内加载）。
   * 调用方身份由 bridge 按本次激活给出：子会话自己的名字、深度与类型快照
   */
  readonly forkSkill?: (caller: DelegationCaller, request: SkillForkRequest, signal: AbortSignal | undefined, callId: string) => Promise<SkillForkResult>
  /** 原生联网工具端口：子会话激活时从父运行快照调用主体，按生效配置与子模型独立决定 web_fetch / web_search */
  readonly webToolSupport?: {
    canFetch: (callerKind: WebCallerKind) => boolean
    canSearch: (callerKind: WebCallerKind, model: { provider: string; id: string; baseUrl?: string }) => boolean
    parentCallerKind: (parentSessionId: string) => WebCallerKind
    fetchTool: (sessionId: string, callerKind: WebCallerKind, canReadSpill: boolean, isAlive: () => boolean) => ToolDefinition
    searchTool: (
      parentSessionId: string,
      childId: string,
      origin: SubagentOrigin,
      callerKind: WebCallerKind,
      model: { provider: string; id: string; baseUrl?: string },
      getSession: () => AgentSession | undefined,
      isAlive: () => boolean
    ) => ToolDefinition
  }
}

/** 模型可见的 MCP 工具（与 cogent-mcp-extension 的注册过滤同口径） */
function modelVisible(tool: McpRuntimeTool): boolean {
  return tool.ui?.visibility.includes('model') !== false && tool.effectiveExposure !== 'hidden'
}

/**
 * 定义指定的模型：`id` 或 `provider/id`（model: inherit 在解析时已归一为缺省）。
 * 供应商 id 与模型 id 都可能自带斜杠（custom/<名>、openrouter 下的 meta-llama/…），
 * 所以按已知供应商的前缀从短到长试切，取第一个查得到的组合。
 * 解析失败直接报错、不回落父模型（zcode a4b4445141eb core/runtime/helpers/subagent-selection.ts:15-28 同则）。
 */
export function resolveChildModel(models: Models, reference: string): Model<Api> {
  for (let cut = reference.indexOf('/'); cut > 0; cut = reference.indexOf('/', cut + 1)) {
    const model = models.getModel(reference.slice(0, cut), reference.slice(cut + 1))
    if (model !== undefined) return model
  }
  const matches = models.getModels().filter((model) => model.id === reference)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    throw new Error(
      `模型 "${reference}" 在多家供应商的目录里重名，请写成 provider/id：${matches.map((model) => `${model.provider}/${model.id}`).join('、')}`
    )
  }
  throw new Error(`子智能体定义指定的模型不存在：${reference}`)
}

function resolveChildThinkingLevel(model: Model<Api>, requested: string | undefined, inherited: ThinkingLevel): ThinkingLevel {
  if (requested === undefined) return clampThinkingLevel(model, inherited)
  const supported = getSupportedThinkingLevels(model)
  if (!(supported as string[]).includes(requested)) {
    throw new Error(`模型 ${model.id} 不支持思考档 ${requested}；可用档位：${supported.join('、')}`)
  }
  return requested as ThinkingLevel
}

/** 宿主侧的委派工具 → pi 工具定义：参数 schema 原样交给 pi 校验，结果只带文本与结构化明细。父会话（kernel-bridge）与子会话共用 */
export function toPiTool(tool: ChildTool): ToolDefinition {
  return defineTool({
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
    async execute(callId, args, signal) {
      const result = await tool.execute(args as Record<string, unknown>, signal, callId)
      return {
        content: [{ type: 'text', text: result.text }],
        details: result.details,
        ...(result.isError === true && { isError: true })
      }
    }
  })
}

function assistantText(message: AgentMessage): string {
  if (message.role !== 'assistant') return ''
  return message.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
}

function toolCallCount(message: AgentMessage): number {
  return message.role === 'assistant' ? message.content.filter((block) => block.type === 'toolCall').length : 0
}

function queuedText(message: AgentMessage): string[] {
  if (message.role !== 'user' || typeof message.content === 'string') return []
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
}

/**
 * fork 的切点：父转录最后一个完整回合的末条目。
 * 完整 = 助手消息不带工具调用，或它声明的工具调用都已各有结果（pi 逐个 toolResult 一条消息）。
 * 在途回合（流式中、工具只跑了一部分）与其后的条目留在文件里，但 branch 把叶子指针移回这里，
 * 子会话的上下文只含完整回合（pi session-manager.ts branch：既有条目不改不删，2026-12 实读）。
 * 一个完整回合都没有时返回 undefined，调用方按全新上下文建子会话。
 */
export function lastCompleteTurnEntryId(branch: readonly SessionEntry[]): string | undefined {
  const messages = branch.filter((entry) => entry.type === 'message')
  let index = messages.length - 1
  while (index >= 0) {
    const entry = messages[index]
    const message = entry.message
    if (message.role === 'assistant') {
      if (toolCallCount(message) === 0) return entry.id
      index--
      continue
    }
    if (message.role === 'toolResult') {
      const end = index
      while (index >= 0 && messages[index].message.role === 'toolResult') index--
      const launcher = (index >= 0 ? messages[index] : undefined)?.message
      if (launcher?.role === 'assistant' && toolCallCount(launcher) === end - index) return messages[end].id
      continue
    }
    index--
  }
  return undefined
}

export class SessionChildBridge {
  constructor(private readonly context: ChildBridgeContext) {}

  /**
   * 装配并启动一次激活。同步段先捕获父会话的权限策略（首个 await 之前），再装配 pi 内核、
   * 订阅事件、发出首条消息；返回句柄时运行已在进行，done 在落定并释放 pi 实例后 resolve。
   */
  async start(spec: ChildRunSpec, sink: (event: ChildEvent) => void): Promise<ChildRun> {
    const parent = this.context.sessions.get(spec.parentSessionId)
    if (parent === undefined) throw new Error(`父会话不存在，子会话 ${spec.childId} 无法启动`)
    const permissionStart = { mode: parent.summary.permissionMode ?? 'ask', plan: parent.summary.planEnabled === true }
    const parentPi = await this.context.ensurePiSession(parent)
    if (this.context.sessions.get(spec.parentSessionId) !== parent) throw new Error('父会话已结束，子会话未启动')
    const workspace = this.context.captureWorkspace(parent)
    const roots = workspace.roots
    const scope: McpRuntimeScope = { cwd: workspace.cwd, projectId: this.context.projectIdOf(parent) }
    const mcpTools = this.context.mcpRuntime.getTools(scope).filter(modelVisible)

    const surface = resolveChildToolSurface({
      parentTools: [...new Set([...parentPi.getActiveToolNames(), ...mcpTools.map((tool) => tool.qualifiedName)])],
      mcpServers: [...new Set(mcpTools.map((tool) => tool.serverName))],
      definition: spec.definition,
      includeSubagent: canDelegate(spec.depth, spec.maxDepth)
    })
    if (surface.unknown.length > 0) {
      throw new Error(`定义 "${spec.definition.name}" 点名的工具或 MCP 服务在父会话里不可用：${surface.unknown.join('、')}`)
    }

    // pi 的 model 是宽类型 Model<any>（与 title-coordinator 同一收窄写法）
    const model =
      spec.definition.model === undefined ? (parentPi.model as Model<Api> | undefined) : resolveChildModel(this.context.models, spec.definition.model)
    if (model === undefined) throw new Error('父会话尚未选定模型，子会话无法启动')
    const thinkingLevel = resolveChildThinkingLevel(model, spec.definition.thoughtLevel, parentPi.thinkingLevel)

    const allowedSkills = this.resolveAllowedSkills(spec.definition, roots)
    const parentTranscript = parentPi.sessionManager.getSessionFile()
    const forkFromEntryId = spec.fork && parentTranscript !== undefined ? lastCompleteTurnEntryId(parentPi.sessionManager.getBranch()) : undefined
    const forked = forkFromEntryId !== undefined

    /** 每次裁决现算：父会话调严即时生效，调宽不追溯（policy.ts 的 resolveChildPermission） */
    const permission = () =>
      resolveChildPermission({
        parentAtStart: permissionStart.mode,
        planAtStart: permissionStart.plan,
        parentNow: parent.summary.permissionMode ?? 'ask',
        planNow: parent.summary.planEnabled === true,
        declared: spec.definition.permissionMode,
        declaredPlan: spec.definition.planOnly
      })

    /**
     * MCP 目录只列子会话够得着的延迟工具（surface.tools 已扣掉被收窄的服务）；
     * 没有 tool_search 就撤段——把 MCP 扩展写入的全量目录一并撤下
     */
    const mcpCatalog = (): string | null => {
      if (!surface.tools.includes('tool_search')) return null
      const deferred = mcpTools.filter(
        (tool) => (tool.effectiveExposure === 'deferred' || tool.effectiveExposure === 'codemode') && surface.tools.includes(tool.qualifiedName)
      )
      return buildMcpCatalog(deferred, (server) => this.context.mcpRuntime.getStatuses(scope).find((status) => status.name === server)?.instructions)
    }

    interface RunState {
      /** 本次激活累计到当前轮的用量（pi 的 MessageUsage 口径） */
      usage: MessageUsage | undefined
      aborted: boolean
      /** 经句柄发起过中止（看门狗、interrupt_agent、归档、退出）：之后的失败一律归中止 */
      abortRequested: boolean
      delivered: boolean
      finished: boolean
      /** 本次激活已落过文件上下文：与主会话同一规则，一次激活只有首条用户条目带它 */
      fileContext: boolean
    }
    const state: RunState = { usage: undefined, aborted: false, abortRequested: false, delivered: false, finished: false, fileContext: false }
    /** 跨 await 读 finished 要走函数：直接读 let 变量会被流分析收窄成恒假 */
    const isFinished = (): boolean => state.finished
    /** 已受理、尚未完成 session.steer 入队的投递：done 落闸后须等它们全进队列再 peek，避免和 failedSteers 双重入箱 */
    const inFlightSteers = new Set<Promise<void>>()
    const forkSkill = this.context.forkSkill
    /** 工具调用产出的文件引用（factory 经 onFileReferences 交来）：工具结束时随直播事件带走，键可以是 callId 或 callId/子路径 */
    const fileReferences = new Map<string, FileReference[]>()
    const lifetime = new AbortController()
    const activationSignal = AbortSignal.any([lifetime.signal, ...(spec.signal === undefined ? [] : [spec.signal])])
    const childRun: CandidateRun = spec.changeTurn
    const services = this.context.officeServices
    const htmlRenders = this.context.htmlRenders?.available === true ? this.context.htmlRenders : undefined
    /** html_render 已完成、还在等子转录提交的完成投影（一次激活一份，落定即散） */
    const heldHtmlRenders = new Map<string, { summary: string; htmlRender: HtmlRenderReference }>()
    const generation: { pi?: ExtensionAPI } = {}
    const skillGuard = new OfficeSkillGuard(this.context.skillStore, () => this.context.workspaceRoots(parent), () => generation.pi)
    const alive = () => !activationSignal.aborted && !state.finished && !state.abortRequested && parent.summary.archivedAt === undefined && this.context.sessions.get(spec.parentSessionId) === parent && JSON.stringify(this.context.workspaceRoots(parent)) === JSON.stringify(roots)
    let transferredInputs: Array<{ delegationHandle: string; name: string }> = []
    if (services !== undefined) {
      const parentResolver = officeInputResolver({ sessionId: spec.parentSessionId, owner: services.office, candidates: services.candidates,
        roots: () => this.context.workspaceRoots(parent), cwd: () => workspace.cwd, leaseBridge: services.leaseBridge,
        modelSupportsImage: () => model.input.includes('image'), officeSkillsActive: () => true, resolveGrant: () => undefined })
      transferredInputs = await services.candidates.registerChild(spec.parentSessionId, spec.childId, childRun, (spec.officeInputs ?? []).map(path => parentResolver(path)), alive, activationSignal)
    }
    const childOfficeTools = services === undefined ? [] : createOfficeTools({
      sessionId: spec.childId, roots: () => this.context.workspaceRoots(parent), cwd: () => workspace.cwd,
      owner: services.office, candidates: services.candidates, candidateRun: () => childRun, leaseBridge: services.leaseBridge,
      htmlPrinter: services.htmlPrinter,
      canPrepareCandidate: () => alive() && !permission().planOnly,
      modelSupportsImage: () => model.input.includes('image'), modelImageLimits: () => model.inputLimits?.images,
      officeSkillsActive: () => alive() && skillGuard.active(), resolveGrant: () => undefined,
      resolveDelegationInput: handle => services.candidates.transferredInput(spec.childId, childRun, handle)
    }).filter(tool => surface.tools.includes(tool.name))
    let officeRegistered = false
    const registerOffice = () => {
      if (officeRegistered || generation.pi === undefined) return
      for (const tool of childOfficeTools) generation.pi.registerTool(tool)
      officeRegistered = true
    }

    let activeSession: AgentSession | undefined
    const loopGuard = new LoopSoftReminderGuard()
    const compactionGuard = new CompactionCircuitBreaker()
    const turnToolObservations = new Map<string, {
      name: string
      arguments: unknown
      isError?: boolean
      resultText?: string
      uncertain?: boolean
      userRejectedOrAborted?: boolean
    }>()
    const retryController = new SessionRetryController({
      sessionId: spec.childId,
      dialogueScope: 'subagent',
      emit: (next) => sink({ type: 'retryChanged', state: next }),
      recordTelemetry: (snapshot) => parent.inspector?.retryTelemetry(snapshot, spec.origin)
    })
    const fold = (event: AgentSessionEvent): void => {
      switch (event.type) {
        case 'turn_start':
          turnToolObservations.clear()
          fileReferences.clear()
          retryController.onTurnStart(spec.changeTurn.turnId)
          sink({ type: 'turnStart' })
          return
        case 'message_update': {
          const delta = event.assistantMessageEvent
          retryController.onMessageUpdate(delta, spec.changeTurn.turnId)
          if (delta.type === 'text_delta') sink({ type: 'textDelta', delta: delta.delta })
          else if (delta.type === 'thinking_delta') sink({ type: 'thinkingDelta', delta: delta.delta })
          return
        }
        case 'turn_end': {
          if (event.message.role !== 'assistant') return
          state.usage = accumulateUsage(state.usage, projectUsage(event.message.usage))
          // 观测：本轮的模型与用量记进父会话时间线（来源 = 这次激活），并冲刷该子会话的 SSE 分片档
          this.context.noteChildTurn(parent, spec.origin, event.message)
          if (event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted') {
            const calls: ToolTurnCallObservation[] = []
            for (const block of event.message.content) {
              if (block.type !== 'toolCall') continue
              const obs = turnToolObservations.get(block.id)
              if (obs === undefined || obs.isError === undefined || obs.resultText === undefined) continue
              calls.push({
                name: obs.name,
                arguments: obs.arguments,
                isError: obs.isError,
                resultText: obs.resultText,
                ...(obs.uncertain === true && { uncertain: true }),
                ...(obs.userRejectedOrAborted === true && { userRejectedOrAborted: true })
              })
            }
            if (calls.length > 0) {
              loopGuard.recordTurn({ calls })
              compactionGuard.recordToolTurn()
            }
          }
          turnToolObservations.clear()
          retryController.onTurnEnd(event.message, spec.changeTurn.turnId, state.abortRequested)
          sink({
            type: 'turnEnd',
            text: assistantText(event.message),
            toolCalls: toolCallCount(event.message),
            stopReason: event.message.stopReason,
            usage: state.usage
          })
          return
        }
        case 'tool_execution_start': {
          const meta = toolMeta(event.toolName)
          // 种类与摘要跟主会话的事件转译同一求值（event-projector 的 tool_execution_start）
          const mcp = event.toolName.startsWith('mcp__') ? this.context.mcpRuntime.getToolMeta(scope, event.toolName) : undefined
          turnToolObservations.set(event.toolCallId, { name: event.toolName, arguments: event.args })
          for (const key of [...fileReferences.keys()]) {
            if (key === event.toolCallId || key.startsWith(event.toolCallId + '/')) fileReferences.delete(key)
          }
          sink({
            type: 'toolStart',
            callId: event.toolCallId,
            name: event.toolName,
            kind: toolKindOf(event.toolName, mcp),
            summary: meta !== undefined ? meta.summarize(event.args) : summarizeArgs(event.toolName, event.args)
          })
          return
        }
        case 'tool_execution_update':
          sink({ type: 'toolProgress', callId: event.toolCallId, text: tailToolResult(event.partialResult) })
          return
        case 'tool_execution_end': {
          // 直播字段与主会话的 tool.completed 同一组；嵌套的子会话调用（subagent、技能 fork）同样带绑定记录，
          // 过程页里孙代的行据此跟随它自己的状态
          const obs = turnToolObservations.get(event.toolCallId)
          if (obs !== undefined) {
            Object.assign(obs, extractToolObservation(event.result, event.isError, state.abortRequested))
          }
          const summary = summarizeToolResult(event.result, event.toolName)
          const htmlRender = event.isError ? undefined : htmlRenderOf(event.toolName, (event.result as { details?: unknown }).details)
          // 引用要等子转录真正写入（onMessageCommitted）才发布：这次完成先暂存
          if (htmlRender !== undefined && htmlRenders !== undefined) {
            heldHtmlRenders.set(event.toolCallId, { summary, htmlRender })
            return
          }
          const fileRefs: FileReference[] = []
          for (const [id, refs] of [...fileReferences]) {
            if (id === event.toolCallId || id.startsWith(event.toolCallId + '/')) {
              fileRefs.push(...refs)
              fileReferences.delete(id)
            }
          }
          const nested = event.toolName === SUBAGENT_TOOL || event.toolName === 'skill' ? extractSubagentDetails(event.result) : undefined
          const webResult = event.toolName === 'web_fetch' || event.toolName === 'web_search' ? extractWebResult(event.result) : undefined
          sink({
            type: 'toolEnd',
            callId: event.toolCallId,
            name: event.toolName,
            isError: event.isError,
            summary,
            diff: extractResultDiff(event.result),
            fileRefs,
            mcpResult: extractMcpResult(event.result, event.toolName),
            ...(webResult !== undefined && { webResult }),
            subagent: nested === undefined ? undefined : { childSessionId: nested.childSessionId, name: nested.name, type: nested.type },
            ...(htmlRender !== undefined && { htmlRender })
          })
          return
        }
        case 'message_end':
          if (event.message.role === 'user') {
            state.delivered = true
            sink({ type: 'inputDelivered', text: userMessageText(event.message.content), timestamp: event.message.timestamp })
          } else if (event.message.role === 'assistant') {
            retryController.onMessageEnd(event.message, spec.changeTurn.turnId, state.abortRequested)
          }
          return
        case 'compaction_start':
          retryController.onCompactionStart(event.reason, undefined, state.abortRequested)
          return
        case 'compaction_end': {
          const tripped = compactionGuard.recordCompactionEnd({
            reason: event.reason,
            succeeded: event.result !== undefined && event.errorMessage === undefined && !event.aborted,
            aborted: event.aborted,
            errorMessage: event.errorMessage
          }, state.abortRequested)
          if (tripped !== undefined && event.reason !== 'manual') {
            void activeSession?.abort().catch(() => {})
          }
          retryController.onCompactionEnd(event, state.abortRequested)
          return
        }
        case 'auto_retry_start':
          retryController.onAutoRetryStart(spec.changeTurn.turnId, event, state.abortRequested)
          return
        case 'auto_retry_end':
          retryController.onAutoRetryEnd(spec.changeTurn.turnId, event, state.abortRequested)
          return
        case 'summarization_retry_scheduled':
          retryController.onSummarizationScheduled(event, undefined, state.abortRequested)
          return
        case 'summarization_retry_attempt_start':
          retryController.onSummarizationAttemptStart(event.source === 'compaction' ? event.reason : 'manual')
          return
        case 'summarization_retry_finished':
          return
        case 'agent_settled': {
          const tripped = compactionGuard.tripped
          state.aborted = tripped === undefined ? event.aborted : false
          turnToolObservations.clear()
          retryController.onSettled(spec.changeTurn.turnId, {
            aborted: tripped === undefined ? event.aborted : false,
            stopRequested: tripped === undefined ? state.abortRequested : false,
            errorMessage: tripped?.message ?? (event.aborted ? undefined : activeSession?.agent.state.errorMessage)
          })
          return
        }
        default:
      }
    }

    /** 暂存的 HTML 完成投影收口：子转录提交确认后带引用放出，否则按未发布收口（不带引用）。 */
    const releaseHeldHtmlRender = (callId: string, name: string, summary: string, htmlRender?: HtmlRenderReference): void => {
      heldHtmlRenders.delete(callId)
      sink({
        type: 'toolEnd',
        callId,
        name,
        isError: htmlRender === undefined,
        summary,
        diff: undefined,
        fileRefs: [],
        mcpResult: undefined,
        subagent: undefined,
        ...(htmlRender !== undefined && { htmlRender })
      })
    }

    const webToolSupport = this.context.webToolSupport
    const childWebCallerKind: WebCallerKind = webToolSupport?.parentCallerKind(spec.parentSessionId) ?? 'restricted'
    const childModelRef = {
      provider: model.provider,
      id: model.id,
      ...(typeof model.baseUrl === 'string' && { baseUrl: model.baseUrl })
    }
    const childSearchEnabled = webToolSupport !== undefined &&
      surface.tools.includes('web_search') &&
      webToolSupport.canSearch(childWebCallerKind, childModelRef)
    const childWebTools: ToolDefinition[] = [
      ...(webToolSupport !== undefined &&
        surface.tools.includes('web_fetch') &&
        webToolSupport.canFetch(childWebCallerKind)
        ? [webToolSupport.fetchTool(spec.childId, childWebCallerKind, surface.tools.includes('read'), alive)]
        : []),
      ...(childSearchEnabled
        ? [webToolSupport.searchTool(spec.parentSessionId, spec.childId, spec.origin, childWebCallerKind, childModelRef, () => activeSession, alive)]
        : [])
    ]
    const customTools: ToolDefinition[] = [
      ...childWebTools,
      ...(surface.tools.includes('ask_user')
        ? [createAskTool({
            ask: async (questions, signal) => {
              sink({ type: 'interactionStart', kind: 'question' })
              try {
                return await this.context.askUser(parent, questions, signal, spec.origin)
              } finally {
                sink({ type: 'interactionEnd' })
              }
            }
          })]
        : []),
      ...(surface.tools.includes('request_secret')
        ? [createRequestSecretTool({
            requestSecret: async (params, signal) => {
              sink({ type: 'interactionStart', kind: 'question' })
              try {
                return await this.context.requestSecret(parent, params, signal, spec.origin)
              } finally {
                sink({ type: 'interactionEnd' })
              }
            }
          })]
        : []),
      ...(surface.tools.includes('skill')
        ? [createSkillTool({
            load: (name, args) => {
              const loaded = this.loadSkill(spec, name, args, roots, allowedSkills)
              skillGuard.record(loaded); registerOffice()
              return loaded
            },
            ...(forkSkill !== undefined && {
              fork: (request: SkillForkRequest, signal: AbortSignal | undefined, callId: string) =>
                forkSkill(
                  { parentSessionId: spec.parentSessionId, selfName: spec.origin.name, depth: spec.depth, childId: spec.childId, definitions: spec.definitions },
                  request,
                  signal,
                  callId
                )
            })
          })]
        : []),
      ...spec.tools.filter((tool) => surface.tools.includes(tool.name)).map(toPiTool),
      // 对话内 HTML 可视化：子会话有自己的工具实例（不依赖自动继承），快照归父会话的树；
      // 文件来源按父会话加本次激活的改动回合，不借根会话 owner 放大读取能力
      ...(htmlRenders === undefined ? [] : createHtmlRenderTools({
        service: htmlRenders,
        caller: (cwd) => ({ sessionId: spec.childId, rootSessionId: spec.parentSessionId, files: { sessionId: spec.parentSessionId, turnId: spec.changeTurn.turnId }, cwd, seesImages: model.input.includes('image') })
      }, htmlRenders.libraries).filter((tool) => surface.tools.includes(tool.name)))
    ]

    const mcpByName = new Map(mcpTools.map((tool) => [tool.qualifiedName, tool]))
    const hasWriteOrExecTools = surface.tools.some((name) => toolKindOf(name, mcpByName.get(name)) !== 'read')
    let session: AgentSession
    try {
      activationSignal.throwIfAborted()
      ; ({ session } = await createPiSession({
      cwd: workspace.cwd,
      transcriptCwd: spec.transcriptCwd,
      hostRoot: this.context.hostRoot,
      sessionId: spec.childId,
      mcpRuntime: this.context.mcpRuntime,
      projectId: scope.projectId,
      modelRuntime: this.context.modelRuntime,
      systemPrompt: buildChildSystemPrompt({
        persona: spec.definition.systemPrompt,
        launchedBy: spec.launchedBy,
        fallbackRoot: workspace.cwd,
        workspaceSection: buildWorkspaceEnvironmentSection(roots),
        instructionsSection: spec.definition.injectAgentsMd ? buildWorkspaceInstructionsSection(roots) : null,
        canMessage: surface.tools.includes(SEND_MESSAGE_TOOL),
        canAsk: surface.tools.includes('ask_user'),
        forked,
        toolGuidance: { availableTools: surface.tools, hasWriteOrExec: hasWriteOrExecTools }
      }),
      sections: () => {
        const effective = permission()
        return buildChildSections({
          runtimeSection: this.context.runtimeSection,
          agentsSection: spec.agentsSection,
          webSearchSection: childSearchEnabled ? webSearchSectionText() : null,
          skillsSection: surface.tools.includes('skill') ? this.skillsSection(roots, allowedSkills) : null,
          mode: effective.mode,
          planOnly: effective.planOnly,
          mcpCatalog: mcpCatalog()
        })
      },
      permissionState: () => {
        const effective = permission()
        return {
          role: 'child',
          permissionMode: effective.mode,
          planEnabled: effective.planOnly
        }
      },
      customTools,
      onExtensionApi: pi => { generation.pi = pi; if (officeStaticToolsEnabled()) registerOffice() },
      settleOfficeTool: (callId, _name, successful, content, normalization) => services?.candidates.settle(spec.childId, callId, successful, content, normalization) ?? Promise.resolve(),
      ...(htmlRenders !== undefined && { settleHtmlRender: (callId: string, successful: boolean, signal: AbortSignal | undefined) => htmlRenders.settle(spec.childId, callId, successful, signal) }),
      // 子转录真正写入工具结果后才发布可视化引用（主会话同一规则，不靠主会话代等）
      onMessageCommitted: (message) => {
        if (message.role !== 'toolResult') return
        const held = heldHtmlRenders.get(message.toolCallId)
        if (held === undefined) return
        const committed = htmlRenders?.committed(spec.childId, message.toolCallId, htmlRenderOf(message.toolName, message.details)) === true
        releaseHeldHtmlRender(message.toolCallId, message.toolName, committed ? held.summary : '可视化未发布：转录里的结果与发布内容不一致', committed ? held.htmlRender : undefined)
      },
      requestMedia: {
        receipts: () => services?.candidates.undeliveredReceipts(spec.childId) ?? [],
        confirm: (ids, assistantEntryId) => services?.candidates.confirmModelDelivered(spec.childId, ids, assistantEntryId) ?? [],
        projected: metrics => parent.inspector?.mediaProjected({ ...metrics, childSessionId: spec.childId })
      },
      approval: {
        decide: async (toolName, toolCallId, args, signal) => {
          let pending = false
          // 跨回调读 pending 要走函数：直接读 let 变量会被流分析收窄成恒假
          const isPending = (): boolean => pending
          try {
            return await this.context.decideApproval(
              parent,
              toolName,
              toolCallId,
              args,
              signal,
              { origin: spec.origin, ...permission(), changeTurn: spec.changeTurn },
              () => {
                pending = true
                sink({ type: 'interactionStart', kind: 'approval' })
              }
            )
          } finally {
            if (isPending()) sink({ type: 'interactionEnd' })
          }
        }
      },
      onEvent: fold,
      /**
       * 子会话的用户条目同样落文件上下文（cogent.file-context.v1），回合身份取本次激活的改动回合
       * （sub-<子会话 id>-<序号>；一次激活就是一个改动回合）。工厂的 tool_result 钩子只在转录里有它时才记录
       * read / write / edit 的目标（cogent.file-refs.v1），直播的 toolEnd.fileRefs 与历史投影的 fileRefs 同出这里
       * ——过程页里回答提到的文件才是可点的链接，文件服务也按这个回合 id 回到子转录取来源。
       * 与主会话同一规则：一次激活只有首条用户条目带它（steer 进来的输入不带，它起的那一组回合没有回合身份，
       * 与主页里 steer 之后的消息一致）；改动清单整个激活只有一份，落在这个回合上。
       */
      onUserEntry: (entryId, cwd): { fileContext: FileContext } | undefined => {
        if (state.fileContext) return undefined
        state.fileContext = true
        return { fileContext: { version: 1, turnId: spec.changeTurn.turnId, userEntryId: entryId, cwd, roots: [...roots], platform: process.platform } }
      },
      onFileReferences: (callId, refs) => { fileReferences.set(callId, refs) },
      // 观测：子会话的模型请求/响应/分片挂到父会话的时间线上，来源标在条目键值位（链式包裹 pi 的钩子）
      observe: (agent) => this.context.observeChild(agent, parent, spec.origin),
      loopReminder: () => loopGuard.consumePendingReminder(),
      compactionGuardrail: {
        beforeAutoCompaction: () => {
          if (compactionGuard.tripped !== undefined) return compactionGuard.tripped
          if (state.abortRequested) return undefined
          return compactionGuard.checkBeforeAutoCompaction()
        },
        tripped: () => compactionGuard.tripped
      },
      onCompactionRetry: (retryEvent) => {
        retryController.onCompactionRetry(retryEvent, undefined, state.abortRequested)
      },
      child: {
        sessionDir: join(piSubagentsDir(join(this.context.hostRoot, PI_AGENT_DIR_NAME)), spec.parentSessionId),
        parentSessionId: spec.parentSessionId,
        ...(parentTranscript !== undefined && { parentTranscript }),
        ...(forkFromEntryId !== undefined && { forkFromEntryId }),
        settings: parentPi.settingsManager.getSettings(),
        toolNames: surface.tools,
        excludeTools: surface.excludeTools,
        model,
        thinkingLevel
      } satisfies PiChildOptions
      }))
      activeSession = session
    } catch (error) {
      lifetime.abort(); skillGuard.clear()
      await services?.candidates.releaseChild(spec.childId, childRun, false)
      throw error
    }

    const done = (async (): Promise<{ aborted: boolean; error?: string; guardrailReason?: GuardrailReason; delivered: boolean; undelivered: string[]; officeCandidates?: string[] }> => {
      let outcome: { aborted: boolean; error?: string; guardrailReason?: GuardrailReason }
      try {
        // 过程直播从这里开始：先于首条消息的任何 pi 事件，服务据此先发 run.started
        sink({ type: 'runStart' })
        await session.prompt(spec.prompt + (transferredInputs.length === 0 ? '' : `\n\nHost 已转授只读办公输入（输入参数用{delegationHandle}，不预读父表数据）：${JSON.stringify(transferredInputs)}`), { expandPromptTemplates: false })
        const tripped = compactionGuard.tripped
        if (tripped !== undefined) {
          outcome = { aborted: false, error: tripped.message, guardrailReason: tripped.reason }
        } else {
          // 中止不是失败：pi 中止后 errorMessage 是 "Request aborted"，发起过中止就不把它当错误
          const error = state.abortRequested ? undefined : session.agent.state.errorMessage
          outcome = { aborted: state.aborted || state.abortRequested, ...(error !== undefined && { error }) }
        }
      } catch (error) {
        const tripped = compactionGuard.tripped
        if (tripped !== undefined) {
          outcome = { aborted: false, error: tripped.message, guardrailReason: tripped.reason }
        } else {
          // 准备期被中止时 prompt 直接抛（还没进运行循环），同样归中止
          outcome = state.abortRequested
            ? { aborted: true }
            : { aborted: false, error: error instanceof Error ? error.message : String(error) }
        }
      }
      // 先落闸拒收新的 steer，等已经在途的 session.steer 完成入队后再读未消费队列——两边合起来不丢不重
      let accepted: string[] = []
      try { accepted = await services?.candidates.releaseChild(spec.childId, childRun, !outcome.aborted && outcome.error === undefined) ?? [] }
      catch (error) { outcome = { ...outcome, error: `办公子候选验收失败：${String(error)}` } }
      state.finished = true
      lifetime.abort(); skillGuard.clear()
      if (accepted.length > 0) sink({ type: 'textDelta', delta: `\nHost 已验收候选，交付归父会话申报：${accepted.join('；')}\n` })
      while (inFlightSteers.size > 0) await Promise.allSettled([...inFlightSteers])
      // pi 在 message_start 才从 AgentSession._steeringMessages 移除；若熔断发生在底层队列已 drain 但尚未送达模型之间，
      // peekQueuedMessages() 已为空，须通过 clearQueue() 回收未消费消息（与主会话 RunCoordinator 同口径）。
      const fromAgent = session.agent.peekQueuedMessages().flatMap(queuedText)
      const fromSession = typeof session.clearQueue === 'function' ? session.clearQueue().steering : []
      const undelivered = fromSession.length > 0 ? fromSession : fromAgent
      // 还在等子转录提交的 HTML 引用没有被持久化：按未发布收口后再报落定
      htmlRenders?.finishRun(spec.childId)
      for (const [callId] of heldHtmlRenders) releaseHeldHtmlRender(callId, HTML_RENDER_TOOL_NAME, '可视化未发布：转录没有保存这次结果')
      sink({
        type: 'settled',
        aborted: outcome.aborted,
        ...(outcome.error !== undefined && { error: outcome.error }),
        ...(outcome.guardrailReason !== undefined && { guardrailReason: outcome.guardrailReason })
      })
      // 清理超时不改运行结论：settled 已发出，实例在 pi-lifecycle 的 finally 里总会 dispose
      await shutdownPiSession(session).catch((error: unknown) => {
        process.stderr.write(`[host] 子会话 ${spec.childId} 内核清理未正常完成：${error instanceof Error ? error.message : String(error)}\n`)
      })
      return { ...outcome, delivered: state.delivered, undelivered, ...(accepted.length > 0 && { officeCandidates: accepted }) }
    })()

    return {
      childId: spec.childId,
      transcriptFile: session.sessionManager.getSessionFile(),
      steer: async (text: string) => {
        if (isFinished()) return false
        let accepted = false
        const op = (async () => {
          accepted = (await session.steer(text)) === 'queued'
        })()
        inFlightSteers.add(op)
        try {
          await op
          return accepted
        } finally {
          inFlightSteers.delete(op)
        }
      },
      abort: async () => {
        if (isFinished()) return
        state.abortRequested = true
        retryController.markStopped()
        lifetime.abort()
        await session.abort()
      },
      done
    }
  }

  /**
   * 定义用 skills 限定范围时的名单（按稳定技能名）。名单里的技能必须都在父会话的可用集里
   * ——拼错即拒绝，不静默少一个。未限定返回 undefined = 继承父会话的技能面。
   */
  private resolveAllowedSkills(definition: AgentDefinition, roots: readonly string[]): readonly string[] | undefined {
    if (definition.skills === undefined) return undefined
    const known = new Set(this.childSkills(roots, definition.skills).map((skill) => skill.name))
    const missing = definition.skills.filter((name) => !known.has(name))
    if (missing.length > 0) throw new Error(`定义 "${definition.name}" 的 skills 里有父会话不可用的技能：${missing.join('、')}`)
    return definition.skills
  }

  /** 子会话可用技能（每回合活算，与父会话同源的热刷新）；allowed 给定时按名单过滤 */
  private childSkills(roots: readonly string[], allowed: readonly string[] | undefined): DiscoveredSkill[] {
    const skills = filterIm3GuideSkills(this.context.skillStore.snapshotMany(roots).skills, this.context.isIm3GuideEnabled?.() ?? false)
    return allowed === undefined ? skills : skills.filter((skill) => allowed.includes(skill.name))
  }

  /** 技能清单段；子会话没有「用户显式携带」这回事，仅手动调用的技能进不了清单（formatter 同则） */
  private skillsSection(roots: readonly string[], allowed: readonly string[] | undefined): string | null {
    return formatSkillsSection(this.childSkills(roots, allowed))
  }

  /**
   * 子会话的 skill 工具。清单只是可见面，调用时再核一次名单——范围外的技能不可加载。
   * 模型一律按「自主调用」对待（requireModelInvocable）：子会话里没有用户显式点名的技能可豁免。
   */
  private loadSkill(spec: ChildRunSpec, name: string, args: string | undefined, roots: readonly string[], allowed: readonly string[] | undefined): LoadedSkillResult {
    if (allowed !== undefined) {
      const found = this.context.skillStore.findSkillByRef({ skills: this.childSkills(roots, allowed) }, name)
      if (found === undefined) {
        throw new Error(`技能 "${name}" 不在子智能体 ${spec.origin.name} 允许的范围内`)
      }
    }
    return this.context.skillStore.loadForExecution(name, {
      cwdOrRoots: roots,
      projectDir: roots[0],
      sessionId: spec.childId,
      args,
      requireModelInvocable: true
    })
  }
}
