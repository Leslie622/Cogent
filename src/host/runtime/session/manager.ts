import { shutdownPiSession } from '../../kernel/pi-lifecycle'
import { BusinessConfig } from '../business-config'
import { SessionEventProjector } from './event-projector'
import { SessionExtensionBridge } from './extension-bridge'
import { InteractionBroker } from './interaction-broker'
import { SessionKernelBridge } from './kernel-bridge'
import { ModelCatalogService } from './model-catalog'
import { RunCoordinator } from './run-coordinator'
import { SessionSelectionService } from './selection/service'
import type { SessionSelection } from '../../../protocol'
import { displaySegments } from './segments'
import { Notify, noteHostOrigin, RecordedHostOrigin, Session, StreamingState, unnoteHostOrigin, WorkspaceSnapshot } from './state'
import { SessionStore } from './store'
import { SessionTitleCoordinator } from './title-coordinator'
export { toChatMessages } from '../message-projection'
export type { Notify } from './state'
/**
 * 会话运行时 —— pi AgentSession 的托管层。
 *
 * 职责：
 * - 每会话一个 pi AgentSession（经 kernel/pi-session-factory 装配，南缝唯一
 *   实现）；转录真源 = pi JSONL（message_end 逐条追加落盘），本层只管会话域
 *   summary（置顶/归档/项目绑定是 Cogent 的私域）。准备期中止且输入尚未交付时，
 *   本层经公开appendMessage/refreshContext补存原始user，不启动模型；
 * - 用户文本（agent.submit）→ pi.prompt()，pi 事件流转译为协议事件（notify
 *   回调注入，本文件不直接碰 stdout）；
 * - pi AgentSession 全托管运行期恢复：provider 自动重试、溢出压缩重试、阈值
 *   压缩都发生在 prompt() Promise 生命周期内；Cogent 侧的运行期逻辑只剩
 *   AUTO_CONTINUE 续写（贴线 maxTokens 截断时注入显式 user 续写指令，上限
 *   3 次）与审批挂起（链式 beforeToolCall，见 factory）。
 *
 * 终态纪律：进入pi生命周期后的 run.completed/run.failed 发射点在 **agent_settled**（pi
 * 在 _startRun 的 finally 里每轮 prompt 恰发一次）—— 它晚于全部内聚恢复/
 * 重试，天然的单一权威终态（单一发射点消解溢出/续写窗口的终态竞态）。
 * run 级中止读取该事件的 aborted；末条 assistant 已成功也不代表整个 run 正常结束。
 * 未启动pi、handled与准备拒绝由Host收口，只有拥有本次账本的链能发终态。
 *
 * 惰性纪律：恢复的会话启动只读 summary（v2 盘上文档），pi 内核与观测记录器
 * 都在首次使用（submit/compact/inspect 读取）时才建。
 *
 * 边界纪律：
 * - 本类实现 kernel/contract.ts 的 CogentKernel（南缝合同，决定 24），
 *   经 kernel/pi-session-factory 装配 pi AgentSession；
 * - 只依赖 pi-* 与 protocol 与 ../storage，零 Electron import（目录即边界）；
 * - handler 内信任协议类型，不做二次防御（约定.md §1.3，边界校验在 dispatch 入口）。
 */
import type { SearchPage, SearchQuery } from '../../../shared/session-search'
import { findChildTranscriptFile, findPiTranscriptFile, PI_AGENT_DIR_NAME, piSubagentsDir, readChildTranscript, type AttachmentMessage } from '../../kernel/transcript'
import { SessionArtifactRetention } from '../artifact-retention'
import { addSubagentUsageSummary, mergeSubagentTurnOrigin, toChatMessages } from '../message-projection'
import { SessionSearchService } from '../search/service'
import { SubagentPersistence } from '../subagents/persistence'
import { childOfChangeTurn } from '../subagents/policy'
import type { AgentRegistry } from '../subagents/registry'
import { SubagentService } from '../subagents/service'
import { BackgroundShellService, createShellTools, formatBackgroundStartResult, isBackgroundShellEnabled, ShellStorage } from '../shells'
import type { ChildApprovalSource, ChildChangeTurn, SubagentUsageSource } from '../subagents/types'
import { SessionChildBridge } from './child-bridge'

import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core'
import type { MutableModels } from '@earendil-works/pi-ai'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionAPI,
  ModelRuntime
} from '@earendil-works/pi-coding-agent'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  ChatMessage,
  CustomProviderDef,
  InspectEntryDetail,
  InspectEntrySummary, McpPromptRef, McpResourceRef, ModelSummary,
  PermissionMode,
  ProviderOverrideDef,
  SessionCreateParams,
  SessionPrepareDraftParams, SessionPrepareDraftResult,
  SecretRespondParams, SessionSummary, SubagentOrigin, SubagentState, SubagentUsageSummary, SubmittedSkillRef, TodoItem, ToolKind
} from '../../../protocol'
import { htmlRenderOf, ProtocolError, RpcErrorCode, referenceTextSegments } from '../../../protocol'
import { recoverReferenceInputs } from '../../kernel/reference-recovery'
import { AttachmentConfig } from '../attachments/config'
import type { DirectoryRef } from '../../../shared/attachments'
import type { FileReference } from '../../../shared/files'
import type { OutputOutcome } from '../../../shared/outputs'
import type { CogentKernel } from '../../kernel/contract'
import { transcriptAuthority } from '../../kernel/transcript-authority'
import type { InspectStore, StorageDriver } from '../../storage'
import type { ApprovalRegistry } from '../approvals'
import { DirectoryGrants } from '../attachments/directory-grants'
import { AttachmentService } from '../attachments/service'
import { WorkspaceChangesService } from '../changes/service'
import type { CredentialRegistry } from '../credentials'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import { FileRootRegistry } from '../files/roots'
import { messageFileTargets, type FileSource } from '../files/sources'
import { SessionInspector } from '../inspector'
import {
  planSectionText,
  todosSectionText,
  type AskAnswers,
  type AskQuestion,
  type NormalizedSecretRequest,
  type SecretRequestOutcome
} from '../interact-tools'
import type { McpAppsOwner } from '../mcp/apps-owner'
import { McpConfigStore } from '../mcp/config'
import type { McpElicitationService } from '../mcp/elicitation'
import { McpRuntimeManager } from '../mcp/runtime'
import { CustomProviderRegistry } from '../models/custom-providers'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import { OutputsService } from '../outputs/service'
import { OfficeCandidates } from '../office/candidates/service'
import type { OfficeHtmlPrintBridge } from '../office/print/host-bridge'
import type { HtmlRenderService } from '../html-render/service'
import type { HtmlRenderMetadata } from '../html-render/storage'
import { SecretRequestError, SecretRequests } from '../secrets/service'
import { htmlRenderToolDeclarations } from '../html-render/tools'
import { hasDeepSeekSearchAdapter } from '../../../shared/models/hosted-search'
import { hasRemoteInternalEndpointSnapshot } from '../../../node/endpoint-policy'
import {
  createWebFetchTool,
  createWebSearchTool,
  DEEPSEEK_SEARCH_DEFAULT_MODEL,
  hasVerifiedSearchCost,
  type WebCallContext,
  isNativeWebEnvDisabled,
  SUBAGENT_WEB_SEARCH_QUERY_BUDGET,
  webFetchToolDeclaration,
  WebRuntime,
  webSearchToolDeclaration,
  type WebCallerKind,
  type WebReadinessContext,
  type WebSearchUsageRecord
} from '../web'
import type { ProjectRegistry } from '../project'
import {
  buildDynamicSections,
  isHostInternalMessage,
  renderPromptWithSections,
  webSearchSectionText
} from '../prompts'
import { filterIm3GuideSkills, formatSkillsSection } from '../skills/prompt'
import { SkillStore } from '../skills/store'
import { buildContextView, CONTEXT_TEXT_STEP, toWirePiece } from '../context/view'
import { loadContextSnapshot } from '../context/snapshot'
import { UsageService } from '../usage/service'
import { DraftWorkspaceService } from '../workspace/draft-workspace'
import { sameFilePath } from '../files/authority'
import { buildSystemPrompt } from './prompt'
import { toolDeclarations } from '../tool-meta'
import { asStoredSession, SESSION_COLLECTION } from './storage'
import { SessionTitleConfig } from './title-config'
import { RewindCoordinator, type RewindOutcome } from './rewind-coordinator'

/** 父会话和每个子会话各有独立的转录；删除父会话时按键的前缀一并清理。 */
const transcriptHistoryKey = (sessionId: string, child?: string): string => child === undefined ? sessionId : `${sessionId}\n${child}`

export class SessionManager implements CogentKernel {
  private readonly repository: SessionStore

  private readonly events: SessionEventProjector

  private readonly kernel: SessionKernelBridge

  private readonly catalog: ModelCatalogService

  private readonly runs: RunCoordinator
  private readonly selections: SessionSelectionService

  private readonly interactions: InteractionBroker
  private readonly secrets: SecretRequests

  private readonly extensions: SessionExtensionBridge

  private readonly titles: SessionTitleCoordinator

  private changingProjects = new Set<string>()
  private shuttingDown = false
  /** 回退预约：与 streaming/compacting 同一忙账本；submit/continue/compact/换根/删除都查它 */
  private readonly rewinding = new Set<string>()
  private readonly rewinds: RewindCoordinator
  readonly searchService: SessionSearchService
  readonly usage: UsageService
  private get messageSources() { return this.events.messageSources }

  /** 文件来源和可视化查看复用同一转录投影。文件修订后失效，最多八条。 */
  private readonly transcriptHistories = new Map<string, { revision: string; legacy?: AgentMessage[]; messages: AttachmentMessage[]; sources: Map<string, FileSource> }>()
  readonly titleSettings: SessionTitleConfig
  private get titleTasks() { return this.titles.titleTasks }

  readonly outputs: OutputsService
  officeCandidates?: OfficeCandidates
  readonly changes: WorkspaceChangesService
  private get sessions() { return this.repository.sessions }

  private get deletionTasks() { return this.repository.deletionTasks }

  private readonly artifacts: SessionArtifactRetention
  /** 受管默认会话工作目录（无项目、无显式 cwd 的新会话的 cwd 与唯一根；docs/模块/工作区与项目.md） */
  private readonly drafts: DraftWorkspaceService
  private attachmentDraftConfig: AttachmentConfig | undefined
  private get streaming() { return this.runs.streaming }

  private get compacting() { return this.runs.compacting }

  private get pendingPlans() { return this.interactions.pendingPlans }

  /** 子会话座（docs/模块/子会话座.md）：宿主给了子智能体注册表才装配；服务经端口回借本管理器的能力 */
  private readonly subagentService: SubagentService | undefined
  /** 后台 Shell 作业服务（M1 受控试用开关 COGENT_BACKGROUND_SHELL=1 开启时才装配）。 */
  readonly shellService: BackgroundShellService | undefined
  private models: MutableModels
  private customProviders: CustomProviderRegistry
  /** 项目注册表（构造注入；submit/buildPiSession 时解析 projectId → 项目多根目录） */
  private projects: ProjectRegistry
  /** 审批规则表（构造注入；审批 ask 判定前查「始终允许此工作区」） */
  private approvals: ApprovalRegistry
  /** MCP 客户端配置 store（构造注入；pi 会话装配时取快照，阶段 4a） */
  private mcpConfig: McpConfigStore
  /** pi 运行时（目录 + 鉴权 + 请求路由；构造注入，index.ts 建于启动期） */
  private modelRuntime: ModelRuntime
  /** Cogent Host 根（pi 域 <root>/pi 的父目录，装配 pi 会话树用） */
  private hostRoot: string
  readonly businessConfig: BusinessConfig
  readonly attachments: AttachmentService
  readonly directoryGrants: DirectoryGrants
  readonly fileRoots: FileRootRegistry
  /** 托管工具链摘要段（host-main 装配工具链后赋值；null = 不设段） */
  runtimeSection: string | null = null
  /** IM3 业务页操作开关读取器（host-main 接线至 WorkspaceStatusBridge；默认关 = im3-guide 0 token） */
  isIm3GuideEnabled: () => boolean = () => false
  readonly webRuntime: WebRuntime = new WebRuntime()
  private readonly desktopMode: boolean

  constructor(
    private credentials: CredentialRegistry,
    private storage: StorageDriver,
    private notify: Notify,
    projects: ProjectRegistry,
    approvals: ApprovalRegistry,
    mcpConfig: McpConfigStore,
    private readonly skillStore: SkillStore,
    private inspectStore: InspectStore,
    modelRuntime: ModelRuntime,
    hostRoot: string,
    readonly mcpRuntime: McpRuntimeManager = new McpRuntimeManager({ config: mcpConfig, hostRoot }),
    private readonly mcpElicitation?: McpElicitationService,
    /** MCP Apps 宿主 / 办公运行时 / 文件租约桥（插件座 M2/M3；缺省 = 未装配，相关工具不注册）；对话内 HTML 可视化 owner 同批装配 */
    private apps?: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge; htmlPrinter?: OfficeHtmlPrintBridge; htmlRenders?: HtmlRenderService },
    /** 子智能体注册表（子会话座；缺省 = 不装配该座，委派工具不注册） */
    agentRegistry?: AgentRegistry,
    /** M1 后台 Shell 受控试用开关；缺省读 COGENT_BACKGROUND_SHELL === '1'。 */
    backgroundShellEnabled: boolean = isBackgroundShellEnabled(),
    /** 是否由桌面 Electron Main 拉起（决定桌面抓取是否须等待 Main 内部端口快照）。 */
    desktopMode = false
  ) {
    this.desktopMode = desktopMode
    this.projects = projects
    this.approvals = approvals
    this.mcpConfig = mcpConfig
    this.modelRuntime = modelRuntime
    this.hostRoot = hostRoot
    this.artifacts = new SessionArtifactRetention(hostRoot, () => this.streaming.size > 0 || this.shuttingDown)
    this.drafts = new DraftWorkspaceService(storage, hostRoot)
    this.searchService = new SessionSearchService(hostRoot)
    this.usage = new UsageService(hostRoot)
    this.titleSettings = new SessionTitleConfig(hostRoot)
    this.attachments = new AttachmentService(hostRoot)
    this.directoryGrants = new DirectoryGrants(hostRoot, id => this.sessions.has(id),
      (id, turn) => this.attachments.submissions.get(id, turn)?.directoryIds)
    this.directoryGrants.pruneUncommitted()
    this.fileRoots = new FileRootRegistry(storage)
    this.shellService = backgroundShellEnabled
      ? new BackgroundShellService({
          parentState: (sessionId) => this.subagentParentState(sessionId),
          parentBusy: (sessionId) => this.streaming.has(sessionId) || this.compacting.has(sessionId) || this.rewinding.has(sessionId),
          hasPendingSubagent: (sessionId) => this.subagentService?.hasPending(sessionId) === true,
          canAutoWake: (sessionId) => this.sessions.get(sessionId)?.lastTurnFromDesktop === true,
          deliver: (sessionId, text, origin, jobIds) => {
            const outcome = this.runs.deliver(sessionId, text, origin, undefined, {
              shellJobIds: jobIds,
              desktopOrigin: this.sessions.get(sessionId)?.lastTurnFromDesktop === true
            })
            return outcome === 'steered' ? 'started' : outcome
          },
          onJobUpdated: (job) => this.notify('shell.updated', { sessionId: job.sessionId, job }),
          hostRoot
        })
      : undefined
    if (apps !== undefined) this.initializeOfficeCandidates(apps.office)
    this.outputs = new OutputsService(hostRoot, (doc) => this.notify('outputs.updated', doc), {
      resolveOfficeCandidate: (sessionId, turnId, owner, path, signal) => this.officeCandidates?.resolve(sessionId, turnId, owner, path, signal) ?? Promise.resolve(undefined)
    })
    this.changes = new WorkspaceChangesService(hostRoot, (summary) => this.notify('changes.updated', summary), undefined,
      (sessionId, path) => this.sessions.get(sessionId)?.summary.managedWorkspace === true
        ? this.resolveManagedWorkspaceRoot(sessionId, path) : undefined)
    // 子会话座（docs/模块/子会话座.md）：装配器（子会话座里唯一碰 pi 的适配器）与服务。服务经端口回借
    // 本管理器的能力，端口全部以 sessionId 为键——服务不依赖 session/ 的类型。目录与模型目录都是取值时再读：
    // 它们在本构造器里更晚才建好，或由 host-main 稍后赋值
    if (agentRegistry !== undefined) {
      const owner = () => this
      const bridge = new SessionChildBridge({
        get sessions() { return owner().sessions },
        ensurePiSession: (session) => owner().ensurePiSession(session),
        captureWorkspace: (session) => owner().captureWorkspace(session),
        workspaceRoots: (session) => owner().workspaceRoots(session),
        projectIdOf: (session) => owner().projectIdOf(session),
        get modelRuntime() { return owner().modelRuntime },
        get models() { return owner().models },
        get mcpRuntime() { return owner().mcpRuntime },
        get hostRoot() { return owner().hostRoot },
        get runtimeSection() { return owner().runtimeSection },
        get isIm3GuideEnabled() { return owner().isIm3GuideEnabled },
        get skillStore() { return owner().skillStore },
        get officeServices() { const apps = owner().apps, candidates = owner().officeCandidates; return apps === undefined || candidates === undefined ? undefined : { office: apps.office, leaseBridge: apps.leaseBridge, candidates, htmlPrinter: apps.htmlPrinter } },
        get htmlRenders() { return owner().apps?.htmlRenders },
        decideApproval: (session, toolName, callId, args, signal, child, onPending) => owner().decideApproval(session, toolName, callId, args, signal, child, onPending),
        askUser: (session, questions, signal, source) => owner().askUser(session, questions, signal, source),
        requestSecret: (session, params, signal, source) => owner().requestSecret(session, params, signal, source),
        // 观测：子会话的请求/响应/分片与轮次记进父会话的时间线（来源标在条目键值位）
        observeChild: (agent, parent, origin) => owner().events.attachSubagentInspector(agent, parent, origin),
        noteChildTurn: (parent, origin, message) => owner().events.noteSubagentTurn(parent, origin, message),
        // 子会话里 skill 工具的 fork 入口：调用方身份（子会话自己的名字、深度与类型快照）由 bridge 给出
        forkSkill: (caller, request, signal, callId) =>
          owner().subagentService?.runSkill(caller, request, signal, callId)
            ?? Promise.resolve({ kind: 'unavailable', reason: '当前 Host 未装配子会话座' }),
        webToolSupport: {
          canFetch: (callerKind) => owner().webRuntime.canFetch(owner().webReadiness(callerKind)),
          canSearch: (callerKind, model) => owner().webRuntime.canSearch(owner().webReadiness(callerKind, owner().effectiveWebModelOf(model.provider, model.id, model.baseUrl))),
          parentCallerKind: (parentSessionId) => owner().streaming.get(parentSessionId)?.webCallerKind ?? 'restricted',
          fetchTool: (childSessionId, callerKind, canReadSpill, isAlive) => createWebFetchTool({
            runtime: owner().webRuntime,
            readiness: () => owner().webReadiness(callerKind),
            callContext: () => ({
              sessionId: childSessionId,
              callerKind,
              allowSpill: true,
              canReadSpill,
              hostRoot: owner().hostRoot,
              isAuthorized: () => isAlive() && owner().webRuntime.canFetch(owner().webReadiness(callerKind))
            })
          }),
          searchTool: (parentSessionId, childId, origin, callerKind, model, getChildSession, isAlive) => {
            const grant = owner().credentials.hostedSearchGrant(model.provider)
            const modelOf = () => owner().effectiveWebModelOf(model.provider, model.id, model.baseUrl)
            return createWebSearchTool({
              runtime: owner().webRuntime,
              readiness: () => owner().webReadiness(callerKind, modelOf()),
              callContext: () => owner().searchCallContext(childId, callerKind, modelOf, grant, isAlive,
                (record) => owner().recordWebSearchUsage(parentSessionId, getChildSession(), record, origin), {
                  reserve: (requested) => owner().subagentService?.reserveWebSearchQueries(parentSessionId, childId, requested, SUBAGENT_WEB_SEARCH_QUERY_BUDGET) ?? 0,
                  releaseUndispatched: (count) => owner().subagentService?.releaseWebSearchQueries(parentSessionId, childId, count)
                })
            })
          }
        }
      })
      this.subagentService = new SubagentService({
        registry: agentRegistry,
        persistence: new SubagentPersistence(piSubagentsDir(join(hostRoot, PI_AGENT_DIR_NAME))),
        ports: {
          notify: (method, params) => owner().notify(method, params),
          notifyActivity: (params) => owner().notify('subagents.activity', params),
          // 过程直播（过程页逐字直播）：与实时镜像同一出口，只发给订阅者
          notifyStream: (params) => owner().notify('subagents.stream', params),
          parentState: (sessionId) => owner().subagentParentState(sessionId),
          parentBusy: (sessionId) => owner().streaming.has(sessionId) || owner().compacting.has(sessionId) || owner().rewinding.has(sessionId),
          isParentRewinding: (sessionId) => owner().rewinding.has(sessionId),
          parentRun: (sessionId) => owner().streaming.get(sessionId),
          steerParent: (sessionId, text, origin) => owner().steerParent(sessionId, text, origin),
          pendingInput: (sessionId) => owner().pendingHostInput(sessionId),
          deliver: (sessionId, text, origin, usage) => owner().runs.deliver(sessionId, text, origin, usage),
          noteUsage: (sessionId, usage, source) => owner().noteSubagentUsage(sessionId, usage, source),
          startChild: (spec, sink) => bridge.start(spec, sink),
          get changes() { return owner().changes },
          workspaceOf: (sessionId) => owner().subagentWorkspaceOf(sessionId),
          readChildMessages: (parentId, childId, transcriptCwd) => owner().readChildMessages(parentId, childId, transcriptCwd),
          noteStarted: (sessionId, origin, info) => owner().noteSubagentStarted(sessionId, origin, info),
          noteSettled: (sessionId, origin, info) => owner().noteSubagentSettled(sessionId, origin, info)
        }
      })
    }
    {
      const owner = () => this
      const subagents = this.subagentService
      this.rewinds = new RewindCoordinator({
        get sessions() { return owner().sessions },
        requireSession: owner().requireSession.bind(owner()),
        get streaming() { return owner().streaming },
        get compacting() { return owner().compacting },
        rewinding: this.rewinding,
        projectBusy: (session) => session.summary.projectId !== undefined && owner().changingProjects.has(session.summary.projectId),
        shuttingDown: () => owner().shuttingDown,
        transcriptCwd: owner().transcriptCwd.bind(owner()),
        get hostRoot() { return owner().hostRoot },
        directoryGrants: this.directoryGrants,
        releaseExtensionApi: owner().releaseExtensionApi.bind(owner()),
        writeSession: owner().writeSession.bind(owner()),
        get notify() { return owner().notify },
        ...(subagents !== undefined && {
          subagents: {
            discardedChildren: (sessionId, removedCallIds) => subagents.discardedChildren(sessionId, removedCallIds),
            onParentRewound: (sessionId, removedCallIds) => subagents.onParentRewound(sessionId, removedCallIds),
            onRewindEnded: (sessionId) => subagents.onParentRunEnded(sessionId)
          }
        }),
        shells: {
          hasActive: (sessionId) => owner().shellService?.hasActive(sessionId) === true,
          prepareRewind: (sessionId, target) => owner().shellService !== undefined
            ? owner().shellService!.prepareRewind(sessionId, target)
            : new ShellStorage(owner().hostRoot).prepareRewind(sessionId, target),
          onParentRewound: (sessionId, target) => {
            if (owner().shellService !== undefined) owner().shellService!.onParentRewound(sessionId, target)
            else new ShellStorage(owner().hostRoot).rewindSession(sessionId, target)
          },
          onRewindEnded: (sessionId) => owner().shellService?.routeIdle(sessionId)
        }
      })
    }
    // pi 内置全部 provider 的模型目录（UI 下拉 + submit 模型解析仍走它）；
    // pi 内核的请求路由走 modelRuntime —— custom provider 经 registerNativeProvider
    // 双注册（见 custom-providers.ts），内置 provider 的 key 经凭据 sink 进 runtime
    this.models = builtinModels()
    this.customProviders = new CustomProviderRegistry(this.models, modelRuntime)
    this.customProviders.snapshotBuiltin()
    this.businessConfig = new BusinessConfig(hostRoot)
    this.customProviders.sync(this.businessConfig.providers.providers, this.businessConfig.providers.overrides)
    {
      const owner = () => this
      this.selections = new SessionSelectionService({
        get models() { return owner().models },
        get modelRuntime() { return owner().modelRuntime },
        get credentials() { return owner().credentials },
        transcriptCwd: session => owner().transcriptCwd(session),
        hostRoot, writeSession: session => owner().writeSession(session), notify
      })
    }
    {
      const owner = () => this; this.titles = new SessionTitleCoordinator({
        ensureInspector: owner().ensureInspector.bind(owner()),
        get modelRuntime() { return owner().modelRuntime },
        get sessions() { return owner().sessions },
        writeSession: owner().writeSession.bind(owner()),
        get notify() { return owner().notify }
      })
    }
    {
      const owner = () => this; this.extensions = new SessionExtensionBridge({
        get apps() { return owner().apps },
        get officeCandidates() { return owner().officeCandidates },
        get streaming() { return owner().streaming },
        modelSupportsImage: owner().modelSupportsImage.bind(owner()),
        get sessions() { return owner().sessions },
        workspaceRoots: owner().workspaceRoots.bind(owner()),
        get skillStore() { return owner().skillStore },
        ensureInspector: owner().ensureInspector.bind(owner()),
        delegationTools: (sessionId) => owner().subagentService?.createTools(sessionId) ?? [],
        shellToolSupport: this.shellService === undefined ? undefined : {
            cwdOf: (session) => owner().captureWorkspace(session).cwd,
            bashPort: (sessionId) => ({
              isAllowed: () => owner().streaming.get(sessionId)?.desktopOrigin === true,
              start: async ({ callId, command, cwd, timeoutSec, signal }) => {
                const service = owner().shellService
                if (service === undefined) throw new Error('后台 Shell 试用开关未启用')
                const run = owner().streaming.get(sessionId)
                const started = await service.start({
                  sessionId,
                  ...(run?.turnId !== undefined && { turnId: run.turnId }),
                  callId,
                  command,
                  cwd,
                  ...(timeoutSec !== undefined && { timeoutSec }),
                  ...(signal !== undefined && { signal }),
                  isAllowed: () => owner().streaming.get(sessionId)?.desktopOrigin === true
                })
                if (started.deliveredJobIds.length > 0 && run !== undefined) {
                  run.pendingShellCalls ??= new Map()
                  run.pendingShellCalls.set(callId, started.deliveredJobIds)
                }
                return {
                  text: formatBackgroundStartResult(started.summary, started.outputTail),
                  details: { backgroundJob: started.summary }
                }
              }
            }),
            tools: (sessionId) => {
              const service = owner().shellService
              if (service === undefined) return []
              return createShellTools({
                service,
                sessionId,
                isAllowed: () => owner().streaming.get(sessionId)?.desktopOrigin === true,
                onDelivered: (callId, jobIds) => {
                  const run = owner().streaming.get(sessionId)
                  if (run === undefined) return
                  run.pendingShellCalls ??= new Map()
                  run.pendingShellCalls.set(callId, jobIds)
                }
              })
            }
          },
        webToolSupport: {
          canFetch: (callerKind) => owner().webRuntime.canFetch(owner().webReadiness(callerKind)),
          canSearch: (targetSessionId, callerKind, pi) => owner().webRuntime.canSearch(owner().webReadiness(callerKind, owner().activeWebModelOf(targetSessionId, pi))),
          fetchTool: (sessionId) => createWebFetchTool({
            runtime: owner().webRuntime,
            readiness: () => owner().webReadiness(owner().streaming.get(sessionId)?.webCallerKind ?? 'restricted'),
            callContext: () => {
              const run = owner().streaming.get(sessionId)
              const callerKind = run?.webCallerKind ?? 'restricted'
              const session = owner().sessions.get(sessionId)
              const canReadSpill = session?.pi?.getActiveToolNames().includes('read') === true
              return {
                sessionId,
                callerKind,
                allowSpill: true,
                canReadSpill,
                hostRoot: owner().hostRoot,
                isAuthorized: () =>
                  run !== undefined &&
                  owner().streaming.get(sessionId) === run &&
                  !run.stopRequested &&
                  owner().webRuntime.canFetch(owner().webReadiness(callerKind))
              }
            }
          }),
          searchTool: (sessionId) => createWebSearchTool({
            runtime: owner().webRuntime,
            readiness: () => {
              const run = owner().streaming.get(sessionId)
              const callerKind = run?.webCallerKind ?? 'restricted'
              return owner().webReadiness(callerKind, owner().activeWebModelOf(sessionId))
            },
            callContext: () => {
              const run = owner().streaming.get(sessionId)
              const callerKind = run?.webCallerKind ?? 'restricted'
              const session = owner().sessions.get(sessionId)
              return owner().searchCallContext(sessionId, callerKind, () => owner().activeWebModelOf(sessionId),
                run?.webSearchGrant,
                () => run !== undefined && owner().streaming.get(sessionId) === run && !run.stopRequested,
                (record) => owner().recordWebSearchUsage(sessionId, session?.pi, record))
            }
          })
        }
      })
    }
    this.secrets = new SecretRequests({ hostRoot })
    {
      const owner = () => this; this.interactions = new InteractionBroker({
        get mcpElicitation() { return owner().mcpElicitation },
        requireSession: owner().requireSession.bind(owner()),
        get approvals() { return owner().approvals },
        workspaceRoots: owner().workspaceRoots.bind(owner()),
        setPermission: owner().setPermission.bind(owner()),
        get notify() { return owner().notify },
        projectIdOf: owner().projectIdOf.bind(owner()),
        get projects() { return owner().projects },
        ensureInspector: owner().ensureInspector.bind(owner()),
        get mcpRuntime() { return owner().mcpRuntime },
        captureWorkspace: owner().captureWorkspace.bind(owner()),
        get apps() { return owner().apps },
        mcpScopeOf: owner().mcpScopeOf.bind(owner()),
        prepareToolChanges: owner().prepareToolChanges.bind(owner()),
        get sessions() { return owner().sessions },
        writeSession: owner().writeSession.bind(owner()),
        get secrets() { return owner().secrets },
        shellCommandSummary: (sessionId, jobId) =>
          owner().shellService?.list(sessionId).find((item) => item.jobId === jobId)?.commandSummary
      })
    }
    {
      const owner = () => this; this.runs = new RunCoordinator({
        get selections() { return owner().selections },
        get officeCandidates() { return owner().officeCandidates },
        requireSession: owner().requireSession.bind(owner()),
        rewinding: this.rewinding,
        assertWorkspaceAvailable: owner().assertWorkspaceAvailable.bind(owner()),
        captureWorkspace: owner().captureWorkspace.bind(owner()),
        workspaceRoots: owner().workspaceRoots.bind(owner()),
        get skillStore() { return owner().skillStore },
        get directoryGrants() { return owner().directoryGrants },
        get attachments() { return owner().attachments },
        transcriptCwd: owner().transcriptCwd.bind(owner()),
        get hostRoot() { return owner().hostRoot },
        writeSession: owner().writeSession.bind(owner()),
        persist: owner().persist.bind(owner()),
        get notify() { return owner().notify },
        ensureInspector: owner().ensureInspector.bind(owner()),
        ensureSystemPrompt: owner().ensureSystemPrompt.bind(owner()),
        get titleSettings() { return owner().titleSettings },
        get artifacts() { return owner().artifacts },
        get outputs() { return owner().outputs },
        get changes() { return owner().changes },
        ensurePiSession: owner().ensurePiSession.bind(owner()),
        activateExplicitOfficeSkills: owner().activateExplicitOfficeSkills.bind(owner()),
        get mcpRuntime() { return owner().mcpRuntime },
        projectIdOf: owner().projectIdOf.bind(owner()),
        get sessions() { return owner().sessions },
        get titleTasks() { return owner().titleTasks },
        cancelTitle: owner().cancelTitle.bind(owner()),
        messages: sessionId => owner().messages(sessionId),
        projectBusy: (session) => session.summary.projectId !== undefined && owner().changingProjects.has(session.summary.projectId),
        requeueHostMessage: (sessionId, text, names, usage) => owner().subagentService?.requeueHostMessage(sessionId, text, names, usage),
        requeueShellMessage: (sessionId, jobIds) => owner().shellService?.requeueDelivery(sessionId, jobIds),
        confirmShellDelivered: (sessionId, jobIds) => owner().shellService?.confirmDelivered(sessionId, jobIds),
        releaseShellDelivery: (sessionId, jobIds) => owner().shellService?.releaseDelivery(sessionId, jobIds),
        onShellDeferred: (sessionId) => owner().shellService?.deferDelivery(sessionId),
        onShellUserSubmit: (sessionId) => owner().shellService?.onUserSubmit(sessionId),
        confirmShellPrefix: (sessionId, jobIds, kind) => owner().shellService?.confirmHostPrefix(sessionId, jobIds, kind),
        onCompactEnded: (sessionId) => {
          if (owner().shuttingDown) return
          try { owner().subagentService?.onParentRunEnded(sessionId) }
          catch (error) { process.stderr.write(`[host] 压缩结束后的子会话通知路由失败（${sessionId}）: ${String(error)}\n`) }
          try { owner().shellService?.routeIdle(sessionId) }
          catch (error) { process.stderr.write(`[host] 压缩结束后的后台作业通知路由失败（${sessionId}）: ${String(error)}\n`) }
        },
        takeHostPrefix: (sessionId, desktopOrigin) => [
          ...(owner().subagentService?.takeHostPrefix(sessionId) ?? []),
          ...(desktopOrigin
            ? (owner().shellService?.peekHostPrefix(sessionId) ?? []).map((item) => ({
                text: item.text,
                ...(item.origin !== undefined && { shellOrigin: item.origin }),
                shellConfirm: { jobIds: item.jobIds, kind: item.kind }
              }))
            : [])
        ],
        // 没装配子会话座的 Host（嵌入与测试）没有 subagent 工具：点名只能拒绝，不能把原文当普通输入发给模型
        resolveNamedAgent: (session, requested) => owner().subagentService?.resolveNamedAgent(session.summary.id, requested)
          ?? { ok: false, error: '子智能体委派不可用：当前 Host 未装配子会话座' },
        syncDelegationTools: (sessionId, pi) => owner().extensions.syncDelegationTools(sessionId, pi),
        syncShellTools: (sessionId, desktopOrigin, pi) => owner().extensions.syncShellTools(sessionId, desktopOrigin, pi),
        syncWebTools: (sessionId, callerKind, pi) => {
          const run = owner().streaming.get(sessionId)
          const model = owner().activeWebModelOf(sessionId, pi)
          if (run) run.webSearchGrant = model && owner().credentials.hostedSearchGrant(model.provider)
          owner().extensions.syncWebTools(sessionId, callerKind, pi)
        },
        onRetryStopped: (sessionId) => owner().events.markRetryStopped(sessionId),
        onGuardrailTripped: (sessionId) => {
          owner().subagentService?.deferParentDelivery(sessionId)
          owner().shellService?.deferDelivery(sessionId)
        },
        onUserSubmit: (sessionId) => owner().subagentService?.resumeParentDelivery(sessionId)
      })
    }
    {
      const owner = () => this; this.catalog = new ModelCatalogService({
        get businessConfig() { return owner().businessConfig },
        get customProviders() { return owner().customProviders },
        get models() { return owner().models },
        get modelRuntime() { return owner().modelRuntime },
        get credentials() { return owner().credentials }
      })
    }
    {
      const owner = () => this; this.kernel = new SessionKernelBridge({
        get officeCandidates() { return owner().officeCandidates },
        get sessions() { return owner().sessions },
        captureWorkspace: owner().captureWorkspace.bind(owner()),
        get mcpConfig() { return owner().mcpConfig },
        projectIdOf: owner().projectIdOf.bind(owner()),
        get skillStore() { return owner().skillStore },
        transcriptCwd: owner().transcriptCwd.bind(owner()),
        get hostRoot() { return owner().hostRoot },
        writeSession: owner().writeSession.bind(owner()),
        get mcpRuntime() { return owner().mcpRuntime },
        get apps() { return owner().apps },
        attachExtensionApi: owner().attachExtensionApi.bind(owner()),
        get streaming() { return owner().streaming },
        persist: owner().persist.bind(owner()),
        startTitle: owner().startTitle.bind(owner()),
        get modelRuntime() { return owner().modelRuntime },
        ensureSystemPrompt: owner().ensureSystemPrompt.bind(owner()),
        get runtimeSection() { return owner().runtimeSection },
        get isIm3GuideEnabled() { return owner().isIm3GuideEnabled },
        get attachments() { return owner().attachments },
        workspaceRoots: owner().workspaceRoots.bind(owner()),
        noteSkillLoaded: owner().noteSkillLoaded.bind(owner()),
        get outputs() { return owner().outputs },
        get htmlRenders() { return owner().apps?.htmlRenders },
        get notify() { return owner().notify },
        askUser: owner().askUser.bind(owner()),
        requestSecret: owner().requestSecret.bind(owner()),
        setPlanMode: owner().setPlanMode.bind(owner()),
        get pendingPlans() { return owner().pendingPlans },
        decideApproval: owner().decideApproval.bind(owner()),
        // 子会话座：本回合的类型清单段与委派工具（座未装配时撤段、不注册工具）
        agentsSection: (sessionId) => owner().subagentService?.agentsSection(sessionId) ?? null,
        delegationTools: (sessionId) => owner().subagentService?.createTools(sessionId) ?? [],
        hasSubagents: this.subagentService !== undefined,
        hasWebTools: true,
        webSearchSection: (sessionId) => owner().webSearchSectionOf(sessionId),
        // 主会话里 skill 工具的 fork 入口：根会话身份（名字 main、深度 0、本回合的类型快照）
        forkSkill: (session, request, signal, callId) =>
          owner().subagentService?.forkFromRoot(session.summary.id, request, signal, callId)
            ?? Promise.resolve({ kind: 'unavailable', reason: '当前 Host 未装配子会话座' }),
        get messageSources() { return owner().messageSources },
        translateEvent: owner().translateEvent.bind(owner()),
        onToolResultCommitted: (sessionId, message) => owner().events.committed(sessionId, message),
        attachInspector: owner().attachInspector.bind(owner()),
        onCompactionRetry: (session, event) => owner().events.handleCompactionRetry(session, event),
        onContinuingTurnEnd: (sessionId) => owner().onToolBatchEnd(sessionId),
        shells: owner().shellService
      })
    }
    {
      const owner = () => this; this.events = new SessionEventProjector({
        ensureInspector: owner().ensureInspector.bind(owner()),
        get sessions() { return owner().sessions },
        get streaming() { return owner().streaming },
        get notify() { return owner().notify },
        get mcpRuntime() { return owner().mcpRuntime },
        projectIdOf: owner().projectIdOf.bind(owner()),
        get outputs() { return owner().outputs },
        get htmlRenders() { return owner().apps?.htmlRenders },
        get compacting() { return owner().compacting },
        finishRun: owner().finishRun.bind(owner()),
        lengthContinuable: owner().lengthContinuable.bind(owner()),
        ensureSystemPrompt: owner().ensureSystemPrompt.bind(owner()),
        recordFirstToken: (sessionId, startedAt, arrivedAt) => {
          if (arrivedAt > startedAt) owner().recordUsageTiming(sessionId, startedAt, arrivedAt - startedAt)
        }
      })
    }
    {
      const owner = () => this; this.repository = new SessionStore({
        get officeCandidates() { return owner().officeCandidates },
        assertProjectAvailable: owner().assertProjectAvailable.bind(owner()),
        projectByIdOrCwd: owner().projectByIdOrCwd.bind(owner()),
        get businessConfig() { return owner().businessConfig },
        transcriptCwd: owner().transcriptCwd.bind(owner()),
        cancelTitle: owner().cancelTitle.bind(owner()),
        get notify() { return owner().notify },
        get artifacts() { return owner().artifacts },
        get streaming() { return owner().streaming },
        settleApprovals: owner().settleApprovals.bind(owner()),
        settleInteractions: owner().settleInteractions.bind(owner()),
        releaseSecrets: owner().deleteSessionSecrets.bind(owner()),
        forgetFileSources: owner().forgetFileSources.bind(owner()),
        onParentDeleted: (sessionId) => Promise.all([
          owner().subagentService?.stopParentForDelete(sessionId) ?? Promise.resolve(),
          owner().shellService !== undefined
            ? owner().shellService!.stopParentForDelete(sessionId)
            : Promise.resolve().then(() => new ShellStorage(owner().hostRoot).removeSessionDir(sessionId))
        ]).then(() => undefined),
        get approvals() { return owner().approvals },
        get apps() { return owner().apps },
        releaseExtensionApi: owner().releaseExtensionApi.bind(owner()),
        get officeSkillsLoaded() { return owner().officeSkillsLoaded },
        get compacting() { return owner().compacting },
        get hostRoot() { return owner().hostRoot },
        get inspectStore() { return owner().inspectStore },
        get directoryGrants() { return owner().directoryGrants },
        get attachments() { return owner().attachments },
        get outputs() { return owner().outputs },
        get htmlRenders() { return owner().apps?.htmlRenders },
        get changes() { return owner().changes },
        get storage() { return owner().storage },
        get drafts() { return owner().drafts },
        rememberFileRoots: (roots) => owner().fileRoots.remember(roots),
        validateSelection: selection => { owner().selections.validate(selection) }
      })
    }
    // 启动恢复：只拉摘要（惰性装配，见 Session.pi / Session.inspector 注释）。
    // 损坏（截断/手改/旧版本形状）逐文件隔离：报错 + 改名 .corrupt 旁置 + 继续
    // 恢复其余会话 —— 单文件损坏若任其炸构造器，引擎进程拒启 = 全部会话陪葬，
    // 这超出了约定.md §1.1「报错而非静默重建」的立法本意（可见性保留：stderr
    // 诊断 + 旁置文件可查，且该会话确实不加载 = 不静默重建）
    for (const id of this.storage.ids(SESSION_COLLECTION)) {
      try {
        const stored = this.storage.get(SESSION_COLLECTION, id)
        const doc = asStoredSession(stored, id)
        if (stored?.deleted === true) {
          // 上次没删完的会话：子会话与后台 Shell 目录一并级联清理（与 delete 同一路，独立于试用开关）。
          this.subagentService?.onParentDeleted(id)
          const shellCleanup = this.shellService !== undefined
            ? this.shellService.stopParentForDelete(id)
            : Promise.resolve().then(() => new ShellStorage(hostRoot).removeSessionDir(id))
          this.trackDeletion(id, shellCleanup.then(() => this.cleanupDeleted(id, doc.piCwd ?? this.projectByIdOrCwd(doc.summary.cwd, doc.summary.projectId)?.cwds[0] ?? doc.summary.cwd ?? homedir())))
          continue
        }
        this.sessions.set(doc.summary.id, {
          summary: doc.summary,
          autoTitle: doc.autoTitle,
          piCwd: doc.piCwd,
          creationDraftId: doc.creationDraftId,
          todos: doc.todos ?? [],
          ...(doc.plan !== undefined && { plan: doc.plan }),
          ...(doc.legacyTranscript !== undefined && { legacyTranscript: doc.legacyTranscript })
        })
      } catch (error) {
        this.storage.quarantine(SESSION_COLLECTION, id)
        process.stderr.write(
          `[host] 会话文档损坏已隔离（sessions/${id}.json → .corrupt）: ${(error as Error).message}\n`
        )
      }
    }
    for (const session of this.sessions.values()) {
      try { recoverReferenceInputs(this.attachments.submissions, this.transcriptCwd(session), hostRoot, session.summary.id,
        { legacy: session.legacyTranscript }) }
      catch (error) { process.stderr.write(`[host] 引用输入恢复待确认（${session.summary.id}）：${error instanceof Error ? error.message : String(error)}\n`) }
    }
    void this.artifacts.collect()
  }

  /**
   * 记录器惰性建（首用 = submit 或 inspect 读取）：落盘尾部做 seed（重启回看 +
   * seq/run 接续），append 钩子接 InspectStore —— 记录常开，与控制台开不开无关
   */
  attachAppServices(services: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge; htmlPrinter?: OfficeHtmlPrintBridge; htmlRenders?: HtmlRenderService }): void {
    if (this.apps !== undefined) throw new Error('会话应用服务已装配')
    this.apps = services
    this.initializeOfficeCandidates(services.office)
    // 启动对账：没有持久转录引用的可视化快照在空闲时回收
    void services.htmlRenders?.collect()
  }

  private initializeOfficeCandidates(office: OfficeRuntimeOwner): void {
    this.officeCandidates ??= new OfficeCandidates(this.hostRoot, office, (sessionId, run) => {
      const current = this.streaming.get(sessionId)
      return current === run.owner && current.turnId === run.turnId && !current.stopRequested && this.sessions.has(sessionId)
    })
  }

  private ensureInspector(session: Session): SessionInspector {
    if (session.inspector === undefined) {
      const sessionId = session.summary.id
      session.inspector = new SessionInspector(
        (entry) => this.notify('inspect.event', { sessionId, entry }),
        this.inspectStore.load(sessionId),
        (record) => this.inspectStore.append(sessionId, record)
      )
    }
    return session.inspector
  }

  /**
   * 会话的工作区根列表：自有 cwd + 归属项目的全部 cwds（主根在前）。
   * 多根化（2026-11-09）：跨仓库项目 = 一个项目多目录，模型要在声明里看见全部。
   * 顺序去重（同目录只声明一次）。
   */
  private workspaceRoots(session: Session): string[] {
    if (session.summary.managedWorkspace === true && session.summary.cwd !== undefined) this.drafts.assertManagedPath(session.summary.cwd)
    if (session.workspace !== undefined) return session.workspace.roots
    const roots: string[] = []
    if (session.summary.cwd !== undefined) roots.push(session.summary.cwd)
    if (session.summary.projectId !== undefined) {
      for (const cwd of this.projects.get(session.summary.projectId)?.cwds ?? []) {
        if (!roots.includes(cwd)) roots.push(cwd)
      }
    }
    return roots
  }

  private captureWorkspace(session: Session): WorkspaceSnapshot {
    const roots = this.workspaceRoots(session)
    if (session.workspace === undefined) {
      session.workspace = { cwd: roots[0] ?? homedir(), roots: [...roots] }
    }
    return session.workspace
  }

  assertProjectAvailable(projectId: string): void {
    if (this.changingProjects.has(projectId)) throw new ProtocolError(RpcErrorCode.InvalidRequest, '项目目录正在切换，请稍后重试')
  }

  private assertWorkspaceAvailable(session: Session): void {
    if (session.summary.projectId !== undefined) this.assertProjectAvailable(session.summary.projectId)
  }

  async updateProject(projectId: string, name: string, cwds: string[]): Promise<import('../../../protocol').ProjectSummary> {
    this.assertProjectAvailable(projectId)
    const current = this.projects.get(projectId)
    if (current !== undefined && current.cwds.length === cwds.length && current.cwds.every((root, index) => root === cwds[index]))
      return this.projects.update(projectId, name, cwds)
    return this.replaceProjectRoots(projectId, () => this.projects.update(projectId, name, cwds))
  }

  async deleteProject(projectId: string): Promise<boolean> {
    this.assertProjectAvailable(projectId)
    if (this.projects.get(projectId) === undefined) return false
    return this.replaceProjectRoots(projectId, () => this.projects.delete(projectId))
  }

  /** 先预约所有归属会话，再等旧资源退出；失败不发布新根，释放后的实例可按旧根重建。 */
  private async replaceProjectRoots<T>(projectId: string, commit: () => T): Promise<T> {
    this.assertProjectAvailable(projectId)
    const affected = [...this.sessions.values()].filter(session => session.summary.projectId === projectId)
    if (affected.some(session => this.streaming.has(session.summary.id) || this.compacting.has(session.summary.id) || this.rewinding.has(session.summary.id) || session.piBuilding !== undefined))
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '项目中的会话正在工作，请先停止或等待完成后再修改目录')
    if (affected.some(session => this.subagentService?.hasActive(session.summary.id) === true))
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '项目中的会话仍有运行中的子智能体，请先停止或等待完成后再修改目录')
    if (affected.some(session => this.shellService?.hasActive(session.summary.id) === true))
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '项目中的会话仍有运行中或待清理的后台 Shell 作业，请先停止后再修改目录')
    this.changingProjects.add(projectId)
    try {
      for (const session of affected) {
        if (session.piCwd === undefined) {
          const candidate = { ...session, piCwd: this.transcriptCwd(session) }
          this.writeSession(candidate)
          session.piCwd = candidate.piCwd
        }
        this.cancelTitle(session.summary.id, '项目目录变更')
      }
      const results = await Promise.allSettled(affected.map(async session => {
        try { if (session.pi !== undefined) await shutdownPiSession(session.pi) }
        finally {
          session.pi = undefined; session.systemPrompt = undefined; session.workspace = undefined
          // 旧 pi 实例随之消亡：页面工具/办公工具的幂等键必须一并释放，否则新实例挂接时会因"已注册"而跳过。
          this.releaseExtensionApi(session.summary.id)
        }
      }))
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
      if (this.shuttingDown) throw new ProtocolError(RpcErrorCode.InvalidRequest, '引擎正在退出，项目目录未切换')
      const preparedShellRetires: Array<{ rollback: () => void }> = []
      try {
        for (const session of affected) {
          const prepared = this.shellService !== undefined
            ? this.shellService.prepareRetire(session.summary.id)
            : new ShellStorage(this.hostRoot).prepareRetire(session.summary.id)
          if (prepared !== undefined) preparedShellRetires.push(prepared)
        }
      } catch (error) {
        for (const item of preparedShellRetires.reverse()) item.rollback()
        if (error instanceof ProtocolError) throw error
        throw new ProtocolError(RpcErrorCode.InvalidRequest, `后台 Shell 待清理状态无法落盘，项目目录未切换：${error instanceof Error ? error.message : String(error)}`)
      }
      let committed: T
      try {
        committed = commit()
      } catch (error) {
        for (const item of preparedShellRetires.reverse()) item.rollback()
        throw error
      }
      // 换根或移除项目提交成功后，独立于试用开关退场旧工作区的后台作业历史与待送通知（保留转录与聊天历史）。
      for (const session of affected) {
        try {
          if (this.shellService !== undefined) this.shellService.retireSession(session.summary.id)
          else new ShellStorage(this.hostRoot).retireSession(session.summary.id)
        } catch (error) {
          process.stderr.write(`[host] 项目换根后的后台作业退场失败（${session.summary.id}）: ${String(error)}\n`)
        }
      }
      return committed
    } finally {
      this.changingProjects.delete(projectId)
      // 换根窗口期间到达的通知此时再路由一次（换根提交成功后旧 Shell 通知已退场，不会泄漏到新工作区）。
      if (!this.shuttingDown) {
        for (const session of affected) {
          try { this.subagentService?.onParentRunEnded(session.summary.id) }
          catch (error) { process.stderr.write(`[host] 项目目录变更后的子会话通知路由失败（${session.summary.id}）: ${String(error)}\n`) }
          try { this.shellService?.routeIdle(session.summary.id) }
          catch (error) { process.stderr.write(`[host] 项目目录变更后的后台作业通知路由失败（${session.summary.id}）: ${String(error)}\n`) }
        }
      }
    }
  }

  private transcriptCwd(session: Session): string {
    return session.piCwd ?? this.workspaceRoots(session).at(0) ?? homedir()
  }

  /**
   * 会话的项目归属（「允许，并切换为」的项目默认落位用）。无归属返回
   * undefined（只切当前会话，不落项目默认）。
   */
  private projectIdOf(session: Session): string | undefined {
    if (session.summary.managedWorkspace === true) return undefined
    return this.projectByIdOrCwd(session.summary.cwd, session.summary.projectId)?.id
  }

  /**
   * 项目解析（projectId 优先，否则 cwd 前缀落进某项目 cwds = 同项目；与
   * renderer 新会话的项目默认链同口径）：resolve 归一 + 小写 + 补分隔符，
   * 只防 `work` 误配 `work-x`，跨盘符/大小写差异按命中处理（Windows 不敏感）。
   */
  private projectByIdOrCwd(cwd: string | undefined, projectId: string | undefined) {
    if (projectId !== undefined) {
      const project = this.projects.get(projectId)
      if (project !== undefined) return project
    }
    if (cwd === undefined) return undefined
    const normalized = resolve(cwd).toLowerCase()
    for (const project of this.projects.list()) {
      for (const root of project.cwds) {
        const r = resolve(root).toLowerCase()
        if (normalized === r || normalized.startsWith(r + sep)) return project
      }
    }
    return undefined
  }

  /**
   * 工具的基根：绑定根，无绑定时兜底用户主目录 —— 桌面应用语境下
   * "launch cwd" 的等价物。保证**任何会话都有只读工具**（主流共识：读几乎
   * 不设限，Claude Code 的 Read/Glob/Grep 默认全盘允许；无绑定会话零工具
   * 比所有主流产品都严，2026-11-10 用户驳回）。写类工具的**限界根**沿用
   * 同一列表（无根写主目录也要过审批）。
   */
  private toolRoots(session: Session): string[] {
    const roots = this.workspaceRoots(session)
    return roots.length > 0 ? roots : [homedir()]
  }

  /** 系统提示词惰性算 + 缓存（submit 的观测快照与 pi 装配共用同一份） */
  private ensureSystemPrompt(session: Session): string {
    this.captureWorkspace(session)
    session.systemPrompt ??= buildSystemPrompt(this.workspaceRoots(session), this.toolRoots(session))
    return session.systemPrompt
  }

  /** 自定义 provider / 内置 baseUrl 覆盖的全量同步（providers.custom.sync 委托） */
  syncCustomProviders(defs: CustomProviderDef[], overrides: ProviderOverrideDef[]): number {
    const count = this.catalog.syncCustomProviders(defs, overrides)
    this.retryPendingSelections()
    return count
  }

  /** 配置修复后重试已挂起的宿主通知；不重发失败的用户输入，也不改选择。 */
  retryPendingSelections(providerId?: string): void {
    if (this.shuttingDown || this.subagentService === undefined) return
    for (const session of this.sessions.values()) {
      if (providerId !== undefined && session.summary.selection?.model.provider !== providerId) continue
      try { this.subagentService.onParentRunEnded(session.summary.id) }
      catch (error) { process.stderr.write(`[host] 模型配置已保存，宿主消息重试失败：${String(error)}\n`) }
    }
  }

  // ———— 会话 CRUD ————

  create(params: SessionCreateParams = {}): SessionSummary { return this.repository.create(params) }

  setSelection(sessionId: string, selection: SessionSelection, expectedRevision?: number, fromDesktop = true): SessionSummary {
    const session = this.requireSession(sessionId)
    const summary = this.selections.set(session, selection, expectedRevision)
    // 非受信通道改写了会话模型后，禁止后续自动把桌面后台作业通知发给新模型。
    if (!fromDesktop) {
      session.lastTurnFromDesktop = false
      session.lastWebCallerKind = 'restricted'
    }
    try { this.subagentService?.onParentRunEnded(sessionId) }
    catch (error) { process.stderr.write(`[host] 模型选择已保存，宿主消息重试失败：${String(error)}\n`) }
    return summary
  }

  selectionSnapshot(sessionId: string) {
    const session = this.requireSession(sessionId)
    return { summary: this.selections.ensure(session), appliedSelection: this.selections.applied(session) }
  }

  /**
   * 准备 / 复核草稿的受管工作目录（session.prepareDraft；打开草稿文件导航时由主进程调用，不创建会话）。
   * 同一 draftId 幂等；reuse=true 只核对不创建，目录缺失或被移走明确报错。
   */
  prepareDraft(params: SessionPrepareDraftParams): SessionPrepareDraftResult { return this.drafts.prepare(params.draftId, { reuse: params.reuse }) }

  /** 文件来源仅豁免当前 owner 的受管目录；路径由 Host 身份推出，每次访问重查链接与真实位置。 */
  resolveManagedWorkspaceRoot(scopeId: string, path: string): string | undefined {
    if (scopeId.startsWith('draft:')) {
      if (!sameFilePath(this.drafts.pathFor(scopeId.slice(6)), path)) return undefined
    } else {
      const session = this.sessions.get(scopeId)
      if (session === undefined) return undefined
      const current = session.summary.managedWorkspace === true && session.summary.cwd !== undefined && sameFilePath(session.summary.cwd, path)
      const original = session.creationDraftId !== undefined && sameFilePath(this.drafts.pathFor(session.creationDraftId), path)
      if (!current && !original) return undefined
    }
    return this.drafts.assertManagedPath(path)
  }

  /** 草稿改选项目后仍可打开原默认目录；只查询，不物化未准备过的目录。 */
  preparedDraftWorkspaceRoot(scopeId: string): { path: string; realPath: string } | undefined {
    const draftId = scopeId.startsWith('draft:') ? scopeId.slice(6) : this.sessions.get(scopeId)?.creationDraftId
    return draftId === undefined ? undefined : this.drafts.preparedPath(draftId)
  }

  /**
   * 会话列表（session.list 响应）。默认滤掉已归档（archivedAt 有值）—— 归档是
   * 回收站语义，主列表 = 活跃会话；归档视图走 listArchived（设置页）。
   */
  list(): SessionSummary[] { return this.repository.list() }

  /** 网络资源授权读取当前会话状态；不装配 pi，不以调用方给出的档位判权限。 */
  getSummary(sessionId: string): SessionSummary | undefined { return this.repository.getSummary(sessionId) }

  /** 已归档会话（设置页「归档」数据源），按归档时间倒序（新归档在上） */
  listArchived(): SessionSummary[] { return this.repository.listArchived() }

  /** 重命名不改变最近活动顺序，也不装配 pi；先落盘再发布，保存失败不能假报成功。 */
  rename(sessionId: string, title: string): SessionSummary { return this.repository.rename(sessionId, title) }

  setPinned(sessionId: string, pinned: boolean): SessionSummary { return this.repository.setPinned(sessionId, pinned) }

  /** 归档/恢复（回收站语义：archived=false = 恢复回活跃列表）。归档不中止进行中
      回复 —— 转录由 pi 照常落盘，只是会话从主列表消失（agent_settled 不受影响）。
      子会话座随之关闭准入：归档中断其在跑的子会话，恢复后把挂起的通知送出去 */
  archive(sessionId: string, archived: boolean): SessionSummary {
    const summary = this.repository.archive(sessionId, archived)
    this.subagentService?.onParentArchived(sessionId, archived)
    if (archived) void this.shellService?.stopAllForSession(sessionId, 'lifecycle')
    return summary
  }

  /** 后台 Shell 独立列表（仅桌面主窗 stdio；未开启试用开关时返回空）。 */
  listShellJobs(sessionId: string): import('../../../protocol').ShellJobSummary[] {
    this.requireSession(sessionId)
    return this.shellService?.list(sessionId) ?? []
  }

  /** 后台 Shell 只读输出（仅桌面主窗 stdio；不消费模型通知）。 */
  async readShellOutput(
    sessionId: string,
    jobId: string,
    options?: { offset?: number; maxBytes?: number }
  ): Promise<import('../../../protocol').ShellOutputResult> {
    this.requireSession(sessionId)
    if (this.shellService === undefined) throw new ProtocolError(RpcErrorCode.InvalidRequest, '后台 Shell 试用开关未启用')
    try {
      return (await this.shellService.readOutput({
        sessionId,
        jobId,
        ...(options?.offset !== undefined && { offset: options.offset }),
        ...(options?.maxBytes !== undefined && { maxBytes: options.maxBytes }),
        forModel: false
      })).result
    } catch (error) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, error instanceof Error ? error.message : String(error))
    }
  }

  /** 后台 Shell 独立停止（用户主动停止，不触发自动唤醒；未开启试用开关时拒绝）。 */
  async stopShellJob(sessionId: string, jobId: string): Promise<import('../../../protocol').ShellJobSummary> {
    this.requireSession(sessionId)
    if (this.shellService === undefined) throw new ProtocolError(RpcErrorCode.InvalidRequest, '后台 Shell 试用开关未启用')
    try {
      return (await this.shellService.stop(sessionId, jobId, 'user')).summary
    } catch (error) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
    }
  }

  /** 彻底删除：子会话目录与待送达的通知一并级联清理（由 store.onParentDeleted 等待子会话收尾后再删盘）。回退在途拒绝删除（清理会删转录） */
  delete(sessionId: string): boolean {
    if (this.streaming.get(sessionId)?.workspaceObservation?.browser) throw new ProtocolError(RpcErrorCode.InvalidRequest, '请停止网页操作后再删除会话')
    if (this.rewinding.has(sessionId)) throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回退对话，请稍后再删除')
    const observation = this.streaming.get(sessionId)?.workspaceObservation
    const deleted = this.repository.delete(sessionId)
    if (deleted) observation?.close()
    return deleted
  }

  private trackDeletion(id: string, work: Promise<void>): void { return this.repository.trackDeletion(id, work) }
  async deletionSettled(id: string): Promise<string | undefined> { return this.repository.deletionSettled(id) }

  private async cleanupDeleted(sessionId: string, cwd: string): Promise<void> { return this.repository.cleanupDeleted(sessionId, cwd) }

  /**
   * 会话消息转录（session.messages 响应）：pi 消息[] → ChatMessage[]。
   * 呈现口径恒走 pi JSONL 全量回查（factory readPiTranscript：影子区/多代
   * 压缩条全保留，采用保留式；pi 的 agent.state.messages 是**上下文口径**的
   * 裁剪投影，压缩后影子区消失，不能作历史呈现源）。pi JSONL 不存在时回落
 * v1 旧转录（未导入的历史会话）。运行中的半截流式消息不在 JSONL
 * （message_end 才落盘）—— 流式期宿主以事件流增量呈现为主，不受影响。
   */
  async search(query: SearchQuery, allowedSessionIds?: string[], source?: string): Promise<SearchPage> {
    const descriptors = Array.from(this.sessions.values(), (session) => ({
      summary: { ...session.summary }, cwd: this.transcriptCwd(session)
    }))
    const result = await this.searchService.search(query, descriptors, allowedSessionIds, source)
    // 读取期间的删除与归档不可由迟到 worker 响应复活。
    result.items = result.items.filter((item) => {
      const current = this.sessions.get(item.session.id)
      if (current === undefined || (!query.includeArchived && current.summary.archivedAt !== undefined)) return false
      item.session = { ...current.summary }
      return true
    })
    return result
  }

  interactionSnapshot(sessionId: string) { return this.interactions.interactionSnapshot(sessionId) }

  snapshotMessages(sessionId: string): ChatMessage[] {
    const history = this.messages(sessionId), run = this.streaming.get(sessionId)
    if (!run) return history
    const userAt = history.findLastIndex(message => message.role === 'user' && message.turnId === run.turnId)
    let prefix = userAt >= 0 ? history.slice(0, userAt + 1) : [...history]
    // 宿主内部消息（合成回合带的隐藏前缀正文、失联说明）不成用户气泡
    if (userAt < 0 && run.input !== null && !isHostInternalMessage(run.input.text)) prefix.push({
      id: run.turnId!, turnId: run.turnId, role: 'user', content: run.input.text, timestamp: run.input.timestamp,
      attachments: run.attachmentInput?.attachments, directories: run.attachmentInput?.directories, references: run.referenceInput
    })
    // 合成回合进行中（run.origin，子会话座）：转录投影与上面的补位都不含宿主消息，渲染层就没有这一回合的边界——
    // 历史水合赶上它在跑时补一条隐藏的边界条目。与用户回合同则：转录里本回合开始之后的部分换成下面的实时分段
    //（否则已落盘的那几段出现两次），终态替换与回合分组也才不会把上一回合的回答算进来
    const startedAt = run.input?.timestamp
    if (run.origin !== undefined && startedAt !== undefined) {
      const firstOfRun = prefix.findIndex(message => message.timestamp >= startedAt)
      if (firstOfRun >= 0) prefix = prefix.slice(0, firstOfRun)
      prefix.push({ id: run.turnId!, turnId: run.turnId, role: 'user', content: '', timestamp: startedAt, hidden: true, origin: run.origin })
    }
    const segments = displaySegments(run)
    if (run.text !== '' || run.thinking !== '' || run.tools.length > 0) segments.push({
      id: run.messageId, role: 'assistant', turnId: run.turnId, content: run.text, thinking: run.thinking || undefined,
      toolCalls: run.tools.map(tool => ({ ...tool })), timestamp: Date.now()
    })
    return [...prefix, ...segments]
  }

  runtimeSnapshot(sessionId: string): { running: boolean; compacting: boolean; runId?: string; turnId?: string; activeMessageId?: string; contextPending: boolean; retries?: import('../../../protocol').RetryState[] } {
    const session = this.requireSession(sessionId)
    const run = this.streaming.get(sessionId)
    const applied = session.appliedSelection?.selection.model
    const lastUsage = session.pi?.messages.findLast(message => message.role === 'assistant')
    // 水合不能用上一模型的实报计算当前模型占比；首份新用量到达前保留待更新态。
    const contextPending = applied !== undefined && lastUsage?.role === 'assistant' &&
      (lastUsage.provider !== applied.provider || lastUsage.model !== applied.id)
    const retries = this.events.activeRetries(sessionId)
    return {
      running: run !== undefined,
      compacting: this.compacting.has(sessionId) || this.events.hasActiveCompaction(sessionId),
      contextPending,
      ...(run && { runId: run.runId, turnId: run.turnId, activeMessageId: run.messageId }),
      ...(retries.length > 0 && { retries })
    }
  }

  /** 系统提示词：活会话取 pi 当前渲染（含 pi 追加节），惰性会话回落自拼提示词（≈ 粗估）。 */
  private systemPromptOf(session: Session): string {
    if (session.pi?.systemPrompt !== undefined) return session.pi.systemPrompt
    const roots = this.workspaceRoots(session)
    return renderPromptWithSections(
      this.ensureSystemPrompt(session),
      roots[0] ?? homedir(),
      buildDynamicSections({
        permissionMode: session.summary.permissionMode ?? 'ask',
        planEnabled: session.summary.planEnabled === true,
        skillsSection: formatSkillsSection(filterIm3GuideSkills(this.skillStore.snapshotMany(roots).skills, this.isIm3GuideEnabled())),
        todosSection: todosSectionText(session.todos),
        planSection: session.plan !== undefined ? planSectionText(session.plan) : null,
        agentsSection: null,
        webSearchSection: this.webSearchSectionOf(session.summary.id),
        runtimeSection: this.runtimeSection
      })
    )
  }

  private contextView(sessionId: string, at?: string) {
    const session = this.requireSession(sessionId)
    const snapshot = loadContextSnapshot({
      session,
      cwd: this.transcriptCwd(session),
      hostRoot: this.hostRoot,
      ...(at !== undefined ? { at } : {}),
      systemPromptOf: (target) => this.systemPromptOf(target),
      // 可视化两个工具只在桌面执行器在位时注册，上下文明细按同一条件估算它们的声明
      toolDeclarations: () => {
        const htmlRenders = this.apps?.htmlRenders
        const extra = [
          ...(htmlRenders?.available === true ? htmlRenderToolDeclarations(htmlRenders.libraries) : []),
          ...(this.businessConfig.defaults.nativeWebEnabled !== false && !isNativeWebEnvDisabled() ? [webFetchToolDeclaration()] : []),
          ...(this.webSearchSectionOf(sessionId) !== null ? [webSearchToolDeclaration()] : [])
        ]
        return extra.length > 0 ? toolDeclarations(extra) : toolDeclarations()
      },
      windowOf: (model) => {
        const found = this.models
          .getModels()
          .find((candidate) => candidate.provider === model.provider && candidate.id === model.id)
        return found?.contextWindow ?? null
      }
    })
    return {
      snapshot,
      view: buildContextView({
        messages: snapshot.messages,
        systemPrompt: snapshot.systemPrompt,
        tools: snapshot.tools,
        targetTokens: snapshot.tokens,
        shellReminderIndices: snapshot.shellReminderIndices,
        ...(snapshot.reply !== undefined ? { replyMessage: snapshot.reply } : {})
      })
    }
  }

  /** 上下文窗口摘要（悬浮卡 / 详情总览）；只读。 */
  context(sessionId: string, at?: string) {
    const { snapshot, view } = this.contextView(sessionId, at)
    return {
      sessionId,
      at: snapshot.at,
      model: snapshot.model,
      contextWindow: snapshot.window,
      tokens: snapshot.tokens,
      counted: snapshot.counted,
      detail: snapshot.detail,
      turns: view.turns,
      compactionThreshold: snapshot.threshold,
      parts: view.parts,
      series: snapshot.series,
      cache: snapshot.cache,
      cacheAverage: snapshot.cacheAverage
    }
  }

  /** 分区页：单个条目的原文段（正文首屏 20,000 字符，图片只带元数据）。 */
  contextItem(sessionId: string, kind: string, name: string, at?: string) {
    const { view } = this.contextView(sessionId, at)
    const part = view.parts.find((candidate) => candidate.kind === kind)
    const item = part?.items.find((candidate) => candidate.name === name)
    const pieces = view.pieces.get(`${kind}:${name}`) ?? []
    if (item === undefined || pieces.length === 0) return undefined
    return {
      sessionId,
      kind,
      name,
      tokens: item.tokens,
      total: pieces.length,
      pieces: pieces.map(toWirePiece)
    }
  }

  /** 长正文续取：offset 起 20,000 字符。 */
  contextText(sessionId: string, kind: string, name: string, piece: number, offset: number, at?: string) {
    const { view } = this.contextView(sessionId, at)
    const raw = view.pieces.get(`${kind}:${name}`)?.[piece]
    if (raw === undefined || raw.text === undefined) return undefined
    const safeOffset = Math.max(0, Math.min(Math.trunc(offset), raw.text.length))
    const text = raw.text.slice(safeOffset, safeOffset + CONTEXT_TEXT_STEP)
    const nextOffset = safeOffset + text.length < raw.text.length ? safeOffset + text.length : null
    return { text, nextOffset, chars: raw.text.length }
  }

  /** 图片段：按需返回 base64（不随列表页传输）。 */
  contextImage(sessionId: string, kind: string, name: string, piece: number, at?: string) {
    const { view } = this.contextView(sessionId, at)
    const raw = view.pieces.get(`${kind}:${name}`)?.[piece]
    if (raw?.image === undefined) return undefined
    return { mimeType: raw.image.mimeType, dataBase64: raw.image.data }
  }

  /**
   * 「回复」按范围取：指定轮取该轮；回放（at）取所选请求自己的回复；否则取当前上下文的全部回复（按轮）。
   * groups 以 [from, to) 指向 pieces，正文不重复传。
   */
  contextReply(sessionId: string, at?: string, turn?: number) {
    const { view } = this.contextView(sessionId, at)
    const groups = turn !== undefined
      ? view.replies.filter((group) => group.turn === turn)
      : at !== undefined && view.requestReply !== null
        ? [view.requestReply]
        : view.replies
    let from = 0
    return {
      tokens: groups.reduce((sum, group) => sum + group.tokens, 0),
      pieces: groups.flatMap((group) => group.pieces).map(toWirePiece),
      groups: groups.map((group) => {
        const to = from + group.pieces.length
        const span = { turn: group.turn, name: group.name, ...(group.prompt !== undefined ? { prompt: group.prompt } : {}), tokens: group.tokens, from, to }
        from = to
        return span
      })
    }
  }

  /** 用量账本的输入：全部会话的描述符 + 当前模型目录的窗口表。 */
  private usageInput(): {
    descriptors: Array<{ id: string; title: string; projectId?: string; projectName?: string; workspaceCwd?: string; cwd: string }>
    windows: Record<string, number>
  } {
    const projectNames = new Map(this.projects.list().map((project) => [project.id, project.name]))
    const descriptors = [...this.sessions.values()].map((session) => {
      const projectName = session.summary.projectId !== undefined ? projectNames.get(session.summary.projectId) : undefined
      return {
        id: session.summary.id,
        title: session.summary.title,
        ...(session.summary.projectId !== undefined ? { projectId: session.summary.projectId } : {}),
        ...(projectName !== undefined ? { projectName } : {}),
        ...(session.summary.cwd !== undefined ? { workspaceCwd: session.summary.cwd } : {}),
        cwd: this.transcriptCwd(session)
      }
    })
    const windows: Record<string, number> = {}
    for (const model of this.models.getModels()) windows[`${model.provider}/${model.id}`] = model.contextWindow
    return { descriptors, windows }
  }

  usageSummary(params: import('../../../protocol').UsageSummaryParams) {
    const { descriptors, windows } = this.usageInput()
    return this.usage.summary(descriptors, windows, params)
  }

  usageSessions(params: import('../../../protocol').UsageSessionsParams) {
    const { descriptors, windows } = this.usageInput()
    return this.usage.sessions(descriptors, windows, params)
  }

  usageRebuild() {
    const { descriptors, windows } = this.usageInput()
    return this.usage.rebuild(descriptors, windows)
  }

  /** 首字耗时（事件侧旁路记录；不是请求行，失败不影响主回合）。 */
  recordUsageTiming(sessionId: string, ts: number, ttft: number): void {
    this.usage.recordTiming(sessionId, ts, ttft)
  }

  messages(sessionId: string): ChatMessage[] {
    const session = this.requireSession(sessionId)
    const source: AgentMessage[] = transcriptAuthority(this.transcriptCwd(session), this.hostRoot, sessionId, session.legacyTranscript).messages
    for (const message of source as import('../../kernel/transcript').AttachmentMessage[]) {
      const input = message.attachmentInput
      if (input?.directories !== undefined) input.directories = this.directoryGrants.restore(
        { kind: 'session', sessionId, turnId: input.inputId }, input.directories)
    }
    const projected = toChatMessages(source)
    return projected
  }

  private transcriptHistory(session: Session, child?: { id: string; cwd: string }) {
    const sessionId = session.summary.id
    const cwd = this.transcriptCwd(session)
    const file = child === undefined
      ? findPiTranscriptFile(cwd, this.hostRoot, sessionId)
      : findChildTranscriptFile(this.hostRoot, sessionId, child.id, child.cwd)
    const info = file === undefined ? undefined : statSync(file, { bigint: true })
    const revision = info === undefined ? 'missing' : `${file}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    const key = transcriptHistoryKey(sessionId, child?.id)
    const cached = this.transcriptHistories.get(key)
    if (cached?.revision === revision && cached.legacy === session.legacyTranscript) return cached

    const messages = child === undefined
      ? transcriptAuthority(cwd, this.hostRoot, sessionId, session.legacyTranscript).messages
      : readChildTranscript(this.hostRoot, sessionId, child.id, child.cwd) ?? []
    const history = { revision, legacy: session.legacyTranscript, messages, sources: new Map<string, FileSource>() }
    if (this.transcriptHistories.size >= 8) this.transcriptHistories.delete(this.transcriptHistories.keys().next().value!)
    this.transcriptHistories.set(key, history)
    return history
  }

  /** 文件服务按明确回合取来源；历史回查不装配 pi，旧数据降级事实由调用方标明。 */
  fileContext(sessionId: string, turnId?: string): FileSource {
    const session = this.requireSession(sessionId)
    const active = this.streaming.get(sessionId)
    const context = active?.turnId === turnId ? active?.fileContext : undefined
    // 子会话的改动回合（sub-<子会话 id>-<序号>）记在父会话名下，来源却在子会话自己的转录里：转录与缓存
    // 都另取一份（缓存键带上子会话，不与父会话那条互相顶掉）。查无此子会话：与查无此回合同一个答复
    const child = turnId === undefined ? undefined : childOfChangeTurn(turnId)
    const anchor = child === undefined ? undefined : this.subagentService?.transcriptCwd(sessionId, child)
    if (child !== undefined && anchor === undefined) throw new Error('文件来源尚未保存或该回合不存在，请稍后重试')
    const cached = this.transcriptHistory(session, child === undefined || anchor === undefined ? undefined : { id: child, cwd: anchor })
    const history = cached.messages
    const saved = context ?? (turnId === undefined ? undefined : history.find(message => message.fileContext?.turnId === turnId)?.fileContext)
    if (turnId !== undefined && saved === undefined) throw new Error('文件来源尚未保存或该回合不存在，请稍后重试')
    const origin = saved ?? { cwd: this.workspaceRoots(session).at(0) ?? homedir(), roots: this.workspaceRoots(session), platform: process.platform }
    const cacheKey = JSON.stringify([turnId, origin])
    let source = cached.sources.get(cacheKey)
    if (source === undefined) {
      const references: FileReference[] = [], directories: DirectoryRef[] = [], explicitTargets: string[] = []
      const referenceMaps = new Set<Record<string, FileReference[]>>()
      for (const message of history) {
        if (turnId !== undefined && message.fileContext?.turnId !== turnId) continue
        const messageContext = message.fileContext ?? origin
        const input = message.attachmentInput
        if (input?.directories !== undefined) directories.push(...this.directoryGrants.restore(
          { kind: 'session', sessionId, turnId: input.inputId }, input.directories))
        // 只有用户真实输入能授予“精确文件”来源：助手正文由模型生成，提示注入可让它写出任意本机路径；
        // 助手真正读过/产出的文件由成功工具引用与产物登记授权，不靠正文自证。
        // 子会话的「用户」条目是父模型写的任务文本，不是用户本人的输入：同样不授予。
        if (message.role === 'user' && child === undefined) {
          if (message.referenceError === true) continue
          const text = message.referenceInput?.text ?? input?.text ?? message.skillInput?.text ?? message.mcpInput?.text ?? message.agentInput?.text
          const content = text ?? (typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text).join(''))
          for (const part of referenceTextSegments(content, message.referenceInput?.references)) {
            if (typeof part === 'string') explicitTargets.push(...messageFileTargets(part, messageContext))
          }
        }
        if (message.toolFileRefs !== undefined) referenceMaps.add(message.toolFileRefs)
      }
      for (const map of referenceMaps) for (const refs of Object.values(map)) references.push(...refs.filter(ref => turnId === undefined || ref.turnId === turnId))
      const roots = [...origin.roots.map(path => {
        const managed = session.summary.managedWorkspace === true && session.summary.cwd !== undefined && sameFilePath(session.summary.cwd, path)
        return !managed ? this.fileRoots.root(path) : { path, kind: 'directory' as const, managed: true as const,
          target: () => {
            const current = this.resolveManagedWorkspaceRoot(sessionId, path)
            if (current === undefined) throw new Error('受管工作目录身份已失效')
            return current
          }
        }
      }), ...this.directoryGrants.fileRoots(directories)]
      const turns = new Set(history.flatMap(message => message.fileContext === undefined ? [] : [message.fileContext.turnId]))
      const reference = async (path: string): Promise<boolean> => {
        const allowed = await this.outputs.hasSourceReference(sessionId, path, turns, turnId)
        this.requireSession(sessionId)
        return allowed
      }
      source = { context: origin, saved: saved !== undefined, references: [...new Map(references.map(ref => [ref.path, ref])).values()], roots, explicitTargets: [...new Set(explicitTargets)], reference }
      if (cached.sources.size >= 4) cached.sources.delete(cached.sources.keys().next().value!)
      cached.sources.set(cacheKey, source)
    }
    if (active === undefined || (turnId !== undefined && active.turnId !== turnId)) return source
    const currentContext = active.fileContext ?? origin
    const authored = referenceTextSegments(active.input?.text ?? '', active.referenceInput)
    const explicitTargets = [...new Set([...(source.explicitTargets ?? []), ...authored.flatMap(part =>
      typeof part === 'string' ? messageFileTargets(part, currentContext) : [])])]
    const references = [...(source.references ?? []), ...[...active.fileReferences.values()].flat()]
    const roots = [...(source.roots ?? []), ...this.directoryGrants.fileRoots(active.attachmentInput?.directories ?? [])]
    return {
      ...source, saved: saved !== undefined, references, roots, explicitTargets, reference: async path => {
        const allowed = await source.reference?.(path) === true || (active.turnId !== undefined && await this.outputs.hasSourceReference(sessionId, path, new Set([active.turnId]), turnId))
        this.requireSession(sessionId)
        return allowed
      }
    }
  }

  /** 会话删除时清理父会话和它名下子会话的转录缓存。 */
  private forgetFileSources(sessionId: string): void {
    this.events.forgetSession(sessionId)
    for (const key of this.transcriptHistories.keys()) if (key === sessionId || key.startsWith(transcriptHistoryKey(sessionId, ''))) this.transcriptHistories.delete(key)
  }

  // ———— 对话内 HTML 可视化向本管理器借的三项能力（owner 在 host-main 装配，经端口回借） ————

  /** 会话仍在才接受新工作与读取：删除后不可复活。 */
  htmlRenderRequireSession(sessionId: string): void { this.requireSession(sessionId) }

  /** 分叉按查看会话的当前转录核验。父会话查看子会话页面时，另核当前子会话目录和子转录。 */
  htmlRenderHasReference(sessionId: string, render: HtmlRenderMetadata): boolean {
    const session = this.requireSession(sessionId)
    const producer = render.producerSessionId
    let child: { id: string; cwd: string } | undefined
    if (sessionId === render.rootSessionId && producer !== sessionId) {
      const cwd = this.subagentService?.transcriptCwd(sessionId, producer)
      if (cwd === undefined) return false
      child = { id: producer, cwd }
    }
    return this.transcriptHistory(session, child).messages.some((message) => {
      if (message.role !== 'toolResult' || message.isError || message.toolCallId !== render.callId) return false
      const reference = htmlRenderOf(message.toolName, message.details)
      return reference !== undefined && reference.renderId === render.renderId && reference.sha256 === render.sha256
    })
  }

  /** 没有回合在跑、也不在退出中：只有这时才回收无引用快照。 */
  htmlRenderIdle(): boolean { return this.streaming.size === 0 && this.rewinding.size === 0 && !this.shuttingDown }

  /**
   * 当前任务清单（session.messages 的 todos 字段 / 会话状态浮窗打开会话的种子）。
   * 惰性会话零成本：清单在会话文档里（todo_write 落笔即 persist），不依赖 pi 装配。
   */
  todos(sessionId: string): TodoItem[] {
    return [...this.requireSession(sessionId).todos]
  }

  // ———— 子会话座（docs/模块/子会话座.md）：session.subagent* 的后端 ————

  /** 启动对账：上次异常退出时残留的 running / queued 子会话标为失联，在各自父会话的下一回合前说明一次。座未装配时无事 */
  reconcileSubagents(): void {
    this.subagentService?.reconcile()
  }

  /** 父会话的子会话快照（session.subagents 与 session.messages 的 subagents 种子）；座未装配或没有子会话时为空 */
  subagentStates(sessionId: string): SubagentState[] {
    this.requireSession(sessionId)
    return this.subagentService?.states(sessionId) ?? []
  }

  /** 子会话的转录投影（过程页）；子会话不属于该父会话时 InvalidParams */
  subagentMessages(sessionId: string, childId: string): ChatMessage[] {
    this.requireSession(sessionId)
    const messages = this.subagentService?.messages(sessionId, childId)
    if (messages === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '子会话不属于该父会话')
    return messages
  }

  /** 中止子会话的当前激活；没有在跑的激活返回 false */
  subagentInterrupt(sessionId: string, childId: string): boolean {
    this.requireSession(sessionId)
    const interrupted = this.subagentService?.interruptFromUser(sessionId, childId)
    if (interrupted === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '子会话不属于该父会话')
    return interrupted
  }

  // ———— 运行时控制台（inspect 域后端）————

  /** 观测条目摘要全量（inspect.entries 响应；时间线数据源） */
  inspectEntries(sessionId: string): InspectEntrySummary[] {
    const session = this.requireSession(sessionId)
    return this.ensureInspector(session).entries()
  }

  /** 单条观测详情（inspect.entry 响应）；不存在/被环形丢弃 = 客户端参数错 */
  inspectDetail(sessionId: string, seq: number): InspectEntryDetail {
    const session = this.requireSession(sessionId)
    const detail = this.ensureInspector(session).detail(seq)
    if (detail === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `观测记录不存在或已被滚动丢弃: seq ${seq}`)
    }
    return detail
  }

  // ———— 模型目录 ————

  /** 探测按双键取当前有效模型；被禁用的定义不旁路注册表，避免测到聊天用不到的配置。 */
  testModel(providerId: string, modelId: string): Promise<{ elapsedMs: number }> { return this.catalog.testModel(providerId, modelId) }

  /** /models 发现仅向已配置的同源端点复用库存 Key；临时端点须显式提供 Key。 */
  discoverModels(params: import('../../../protocol').ModelsDiscoverParams): Promise<import('../../../protocol').ModelsDiscoverResult> { return this.catalog.discoverModels(params) }

  /** pi catalog → 协议模型摘要（UI 下拉数据源；key 配置状态在 credentials.list 单独查） */
  listModels(): { models: ModelSummary[]; defaultModel: { provider: string; id: string } } { return this.catalog.listModels() }

  /** 某模型的 provider 是否已配 key（renderer 据此置灰下拉项） */
  isProviderConfigured(modelId: string): boolean { return this.catalog.isProviderConfigured(modelId) }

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
    draftId?: string,
    expectedSelectionRevision?: number
  ): { runId: string; turnId: string } {
    return this.submitInput({ sessionId, text, model, thinkingLevel, provider, attachmentIds, inputId, directories, skills, command, mcpResources, mcpPrompts, draftId, expectedSelectionRevision })
  }

  /**
   * 始终对照当前生效模型目录核验端点；当回合中覆盖了 baseUrl（与运行期模型实例不一致）
   * 或移除了模型时返回 undefined，杜绝把新密钥发往旧官方端点。
   */
  private effectiveWebModelOf(provider: string, id: string, expectedBaseUrl?: string): WebReadinessContext['model'] {
    const catalog = this.models.getModel(provider, id)
    if (catalog === undefined) return undefined
    if (expectedBaseUrl !== undefined && catalog.baseUrl !== expectedBaseUrl) return undefined
    return {
      provider: catalog.provider,
      id: catalog.id,
      api: catalog.api,
      supportsWebSearch: catalog.supportsWebSearch ?? hasDeepSeekSearchAdapter(catalog),
      ...(typeof catalog.baseUrl === 'string' && { baseUrl: catalog.baseUrl })
    }
  }

  private activeWebModelOf(sessionId: string, pi?: AgentSession): WebReadinessContext['model'] {
    const session = this.sessions.get(sessionId)
    const live = (pi ?? session?.pi)?.model
    if (live !== undefined) {
      return this.effectiveWebModelOf(live.provider, live.id, typeof live.baseUrl === 'string' ? live.baseUrl : undefined)
    }
    const sel = this.streaming.get(sessionId)?.selection?.model ?? session?.summary.selection?.model
    if (sel === undefined) return undefined
    return this.effectiveWebModelOf(sel.provider, sel.id)
  }

  /** 主、子会话在回合开始时绑定授权，工具调用再固定模型与定价，建隧后复查。 */
  private searchCallContext(
    sessionId: string,
    callerKind: WebCallerKind,
    modelOf: () => WebReadinessContext['model'],
    grant: symbol | undefined,
    alive: () => boolean,
    recordSearchUsage: NonNullable<WebCallContext['recordSearchUsage']>,
    searchBudget?: WebCallContext['searchBudget']
  ): WebCallContext {
    const model = modelOf()
    const searchModel = model && this.verifiedSearchModel(model)
    const apiKey = model && this.credentials.get(model.provider)
    return {
      sessionId, callerKind, allowSpill: false, canReadSpill: false, hostRoot: this.hostRoot,
      getCredential: (id) => id === model?.provider ? apiKey : undefined,
      getModelCost: (id, candidate) => id === model?.provider && candidate === searchModel?.id ? searchModel.cost : undefined,
      recordSearchUsage, searchBudget,
      isAuthorized: () => {
        if (!alive() || !model || !searchModel || !grant || this.credentials.hostedSearchGrant(model.provider) !== grant) return false
        const current = modelOf()
        if (!current || current.provider !== model.provider || current.id !== model.id ||
          current.baseUrl !== model.baseUrl || current.api !== model.api) return false
        const readiness = this.webReadiness(callerKind, current)
        return readiness.verifiedSearchModelId === searchModel.id && this.webRuntime.canSearch(readiness)
      }
    }
  }

  private verifiedSearchModel(active: NonNullable<WebReadinessContext['model']>) {
    if (!active.supportsWebSearch || !hasDeepSeekSearchAdapter(active)) return undefined
    // 自定义供应商只在已注册、启用且端点匹配的模型中选择。原始目录仅提供单价。
    for (const id of new Set([DEEPSEEK_SEARCH_DEFAULT_MODEL, active.id])) {
      const candidate = this.models.getModel(active.provider, id)
      if (!candidate || candidate.baseUrl !== active.baseUrl || candidate.supportsWebSearch === false ||
        !hasDeepSeekSearchAdapter(candidate)) continue
      const cost = this.customProviders.builtinCost('deepseek', id)
      if (hasVerifiedSearchCost(cost)) return { id, cost }
    }
    return undefined
  }

  private webSearchSectionOf(sessionId: string): string | null {
    const callerKind = this.streaming.get(sessionId)?.webCallerKind ?? this.sessions.get(sessionId)?.lastWebCallerKind ?? 'restricted'
    const model = this.activeWebModelOf(sessionId)
    return this.webRuntime.canSearch(this.webReadiness(callerKind, model)) ? webSearchSectionText() : null
  }

  private recordWebSearchUsage(
    inspectorSessionId: string,
    targetPi: AgentSession | undefined,
    record: WebSearchUsageRecord,
    origin?: import('../../../protocol').SubagentOrigin
  ): void {
    try {
      if (record.usage) targetPi?.sessionManager.appendUsage('aux_web_search', record.provider, record.model, record.usage)
    } catch (error) {
      process.stderr.write(`[host] 联网搜索用量写入转录失败（${inspectorSessionId}）：${error instanceof Error ? error.message : String(error)}\n`)
    }
    const inspectorSession = this.sessions.get(inspectorSessionId)
    if (inspectorSession !== undefined) {
      this.ensureInspector(inspectorSession).webSearchAux({
        provider: record.provider,
        model: record.model,
        status: record.status,
        resultCount: record.resultCount,
        ...(record.serverSearchCount !== undefined && { serverSearchCount: record.serverSearchCount }),
        ...(record.serverSearchSuccessCount !== undefined && { serverSearchSuccessCount: record.serverSearchSuccessCount }),
        durationMs: record.durationMs,
        totalTokens: record.usage?.totalTokens,
        totalCost: record.usage?.cost.total,
        ...(record.reason !== undefined && { reason: record.reason }),
        ...(origin !== undefined && { origin })
      })
    }
  }

  private webReadiness(callerKind: WebCallerKind, model?: WebReadinessContext['model']): WebReadinessContext {
    const verifiedSearchModelId = model && this.verifiedSearchModel(model)?.id
    return {
      callerKind,
      nativeWebEnabled: this.businessConfig.defaults.nativeWebEnabled !== false,
      envDisabled: isNativeWebEnvDisabled(),
      desktopMode: this.desktopMode,
      portSnapshotReady: hasRemoteInternalEndpointSnapshot(),
      ...(model !== undefined && {
        model,
        hasProviderCredential: this.credentials.has(model.provider),
        hostedSearchAuthorized: this.credentials.hostedSearchGrant(model.provider) !== undefined,
        ...(verifiedSearchModelId !== undefined && { verifiedSearchModelId })
      })
    }
  }

  submitInput(
    input: Parameters<RunCoordinator['submit']>[0],
    observation?: StreamingState['workspaceObservation'],
    desktopOrigin = false,
    webCallerKind: WebCallerKind = 'restricted'
  ) {
    return this.runs.submit(input, observation, desktopOrigin, webCallerKind)
  }

  private get attachmentDrafts(): AttachmentConfig {
    return this.attachmentDraftConfig ?? (this.attachmentDraftConfig = new AttachmentConfig(this.hostRoot, this.directoryGrants))
  }

  sessionOfAttachmentDraft(draftId: string): string | undefined {
    for (const session of this.sessions.values()) {
      if (draftId === 'chat-' + session.summary.id ||
          (session.creationDraftId !== undefined && draftId === 'new-' + session.creationDraftId)) return session.summary.id
    }
  }

  /** 有未发送草稿的会话 id（正文/引用/附件/目录任一非空）；归档会话同样进入集合，恢复后仍可提示。 */
  draftSessions(): string[] {
    const withContent = new Set(this.attachmentDrafts.draftIdsWithContent())
    if (withContent.size === 0) return []
    return Array.from(this.sessions.values()).flatMap(session => {
      const chatDraftId = `chat-${session.summary.id}`
      const creationDraftId = session.creationDraftId === undefined ? undefined : `new-${session.creationDraftId}`
      return withContent.has(chatDraftId) || (creationDraftId !== undefined && withContent.has(creationDraftId)) ? [session.summary.id] : []
    })
  }

  createdAttachmentDraft(sessionId: string): string | undefined {
    const { creationDraftId } = this.requireSession(sessionId)
    if (creationDraftId === undefined) return
    return this.attachmentDrafts.hasDraft(`chat-${sessionId}`) ? undefined : `new-${creationDraftId}`
  }

  desktopSubmission(sessionId: string, inputId: string): import('../../../protocol').DesktopSubmissionStatus {
    this.requireSession(sessionId)
    const accepted = this.attachments.submissions.get(sessionId, inputId)
    if (accepted !== undefined) return { status: 'accepted', runId: accepted.runId, turnId: accepted.turnId, directoryIds: accepted.directoryIds }
    const run = this.streaming.get(sessionId)
    if (run?.turnId === inputId) return { status: 'accepted', runId: run.runId, turnId: inputId }
    const messages = this.messages(sessionId)
    if (messages.some(message => message.role === 'user' && message.turnId === inputId)) {
      return { status: 'accepted', runId: inputId, turnId: inputId }
    }
    return { status: 'missing' }
  }

  /** 产物保存与模型结果分开记错；预约直到文件终态落定才释放。所有收口共用此门。 */
  private finishRun(session: Session, streaming: StreamingState, outcome: OutputOutcome, complete: () => void): Promise<void> {
    // 回合落定后子会话座再路由一次挂起的通知（父会话已空闲即起合成回合）；它自己的异常不许反噬收口
    return this.runs.finishRun(session, streaming, outcome, complete).finally(() => {
      try { this.subagentService?.onParentRunEnded(session.summary.id) }
      catch (error) { process.stderr.write(`[host] 回合结束后的子会话通知路由失败（${session.summary.id}）: ${String(error)}\n`) }
      try { this.shellService?.routeIdle(session.summary.id) }
      catch (error) { process.stderr.write(`[host] 回合结束后的后台作业通知路由失败（${session.summary.id}）: ${String(error)}\n`) }
    })
  }

  /**
   * 末条是否为可续写的 length 截断(R6③):纯文本/思考被截且续写预算未尽。
   * **正文非空才续**:正文为空 = 输出预算被
   * 夹到趋零(room 耗尽),续写只会立即再截 —— 实测 20K 窗空回复连烧 11 次
   * 请求毫无产出。此时截断是「真没地方写」,正确出路是压缩腾地(动作条
   * 「立即压缩」),不是续写。agent_settled(抑制终态)与 settleRun(注入
   * 续写)两处同读,消费方扣减。
   */
  private lengthContinuable(agent: Agent, sessionId: string): boolean { return this.runs.lengthContinuable(agent, sessionId) }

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
    webCallerKind: WebCallerKind = 'restricted'
  ): Promise<{ ok: true; runId?: string; turnId?: string }> {
    return this.runs.continueSession(sessionId, desktopOrigin, webCallerKind)
  }

  /** 对话回退（session.rewind）：只回退对话与派生状态，不动工作区文件（Phase 1 边界）。 */
  async rewind(sessionId: string, entryId: string, draftId?: string): Promise<RewindOutcome> {
    if (draftId !== undefined && this.sessionOfAttachmentDraft(draftId) !== sessionId)
      throw new ProtocolError(RpcErrorCode.InvalidParams, '回退草稿不属于该会话')
    return this.rewinds.rewind(sessionId, entryId, draftId)
  }

  /**
   * 手动压缩入口（session.compact）→ pi AgentSession.compact()。
   * 无可压缩/刚压过以协议错误显式反馈（手动动作要明确结果；pi 的抛错文案
   * "Already compacted" / "Nothing to compact" 映射于此），失败原样上抛。
 * 压缩进度经 compaction_start/end 事件（转译层 → compaction.started/
 * completed）。
   */
  async compactSession(sessionId: string, instructions?: string): Promise<{ tokensBefore: number; tokensAfter: number }> { return this.runs.compactSession(sessionId, instructions) }

  abort(sessionId: string): boolean { return this.runs.abort(sessionId) }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    for (const id of this.sessions.keys()) {
      this.abort(id)
      this.settleApprovals(id, '引擎退出')
      this.settleInteractions(id)
    }
    const work = [...this.sessions.values()].map(async session => {
      const pi = session.pi ?? await session.piBuilding
      if (pi) await shutdownPiSession(pi)
    })
    // 子会话的在跑激活全部置 interrupted（不发通知），各自释放 pi 实例；后台 Shell 并行停止（不唤醒）
    const children = this.subagentService?.shutdown()
    const shellsStopping = this.shellService?.shutdown() ?? Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    const drain = async () => {
      const results = await Promise.allSettled(children === undefined ? [...work, shellsStopping] : [...work, children, shellsStopping])
      for (const result of results) if (result.status === 'rejected') process.stderr.write(`[host] 会话退出失败: ${String(result.reason)}\n`)
      await Promise.all([...this.streaming.values()].flatMap(run => run.finalization ? [run.finalization] : []))
      await Promise.allSettled(this.deletionTasks.values())
      await this.outputs.drain()
      await this.officeCandidates?.dispose()
      await this.changes.drain()
      await this.apps?.htmlRenders?.drain()
      await this.artifacts.drain()
    }
    try {
      await Promise.race([drain(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('会话退出超过 5 秒，强制收尾')), 5_000) })])
    } finally { clearTimeout(timer); this.disposeAll(); await this.mcpRuntime.disposeAll() }
  }

  /** 进程退出前统一收尾（引擎随宿主关闭；pi dispose 内聚 abort 全部运行） */
  disposeAll(): void {
    this.shuttingDown = true
    this.subagentService?.dispose()
    this.searchService.dispose()
    this.usage.dispose()
    for (const sessionId of this.titleTasks.keys()) this.cancelTitle(sessionId, '引擎退出')
    this.outputs.dispose()
    this.secrets.dispose()
    this.apps?.htmlRenders?.dispose()
    void this.officeCandidates?.dispose().catch(error => process.stderr.write(`[office] 候选退出回收失败: ${String(error)}\n`))
    this.changes.dispose()
    for (const run of this.streaming.values()) {
      run.workspaceObservation?.close()
      run.attachmentPreparation?.abort()
    }
    for (const session of this.sessions.values()) session.pi?.dispose()
    for (const sessionId of this.sessions.keys()) {
      this.approvals.clearMcp(sessionId)
      this.settleApprovals(sessionId, '引擎退出')
      this.settleInteractions(sessionId)
    }
    this.apps?.mcpApps.dispose('host-shutdown')
    this.sessions.clear()
    this.transcriptHistories.clear()
    this.streaming.clear()
    this.compacting.clear()
    this.rewinding.clear()
  }

  // ———— 审批（docs/模块/审批与权限.mdD5）————

  /**
   * 宿主裁决回流：resolve 挂起中的审批 Promise（扩
   * message/always）。唔配对 requestId（已裁决过 / abort 已收尾 / 不存在）→
   * InvalidParams —— 双击允许钮、裁决与中止竞态都属于此类，显式报错而非静默成功。
   */
  respondApproval(
    requestId: string,
    approved: boolean,
    message?: string,
    always?: 'workspace',
    switchMode?: 'auto' | 'autonomous',
    mcpAlways?: 'tool' | 'server-readonly'
  ): { ok: true; summary?: SessionSummary } { return this.interactions.respondApproval(requestId, approved, message, always, switchMode, mcpAlways) }

  /**
   * 会话级权限切换（权限模式菜单）：summary 记账 + 落盘；审批判定读活值
   * （decideApproval 每次现读 summary.permissionMode），运行中切换即生效。
   * 提示词层通告由 factory 的 before_agent_start 扩展每轮现读活 mode 设
   * cogent_permission 节 —— 本方法只管记账，不碰提示词。
   */
  setPermission(sessionId: string, mode: PermissionMode): SessionSummary {
    const session = this.requireSession(sessionId)
    const summary = { ...session.summary, permissionMode: mode }
    this.writeSession({ ...session, summary })
    session.summary = summary
    this.notify('session.summaryChanged', { summary })
    return summary
  }

  /**
   * 计划模式开关（正交于权限档）：UI 计划钮/菜单开关项与 enter_plan 工具
   * 共用此路 —— 记账 + 落盘 + 北向广播一次完成。enabled 只翻 planEnabled，
   **不碰 permissionMode**（开关关闭后原档自动恢复，无需回退档）。
   */
  setPlanMode(sessionId: string, enabled: boolean): SessionSummary {
    const session = this.requireSession(sessionId)
    const summary = { ...session.summary }
    if (enabled) summary.planEnabled = true
    else delete summary.planEnabled
    this.writeSession({ ...session, summary })
    session.summary = summary
    this.notify('session.summaryChanged', { summary })
    return summary
  }

  /**
   * 工具调用裁决（链式 beforeToolCall 的桥端，判定矩阵：ToolKind ×
   * permissionMode；zcode 对齐）。边界语义：
   * - **auto / autonomous 完全放行**（含工作区外写 —— 主流的"完全访问/
   *   自主"名副其实：Claude Code bypassPermissions / Codex danger-full-access
   *   同款）；
   * - **plan 拦**写/exec；
   * - **ask**：exec 与**根内**写先查「始终允许」规则（规则 = 根内信任记忆，
   *   永不覆盖越界）；未命中与**越界写**都弹面板 —— 人是最终裁决者；
   * - 越界写弹面板时带 outsideRoots 标记（宿主据此隐藏「始终允许此工作区」）。
   * mode 读 session.summary 活引用（运行中切换即生效）。ask 挂起：async
   * 未返回前工具不执行（pi 官方阻塞语义）；signal abort 兜底 resolve
   * （否则中止后 Promise 永悬、run 永不结束）。
   */
  private async prepareToolChanges(
    session: Session,
    toolName: string,
    kind: ToolKind,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    changeTurn?: ChildChangeTurn,
    resolvedPath?: string
  ): Promise<{ block: boolean; reason?: string }> {
    if (signal?.aborted) return { block: true, reason: '已中止' }
    if (kind === 'read') return { block: false }
    // 子会话的调用记入该激活自己的改动回合；主会话的调用记入当前回合
    const target = changeTurn ?? this.currentChangeTarget(session)
    if (target === undefined) return { block: false }
    // 子会话的 cwd 取父会话当前工作区；主会话沿用回合自己的来源上下文
    const active = this.streaming.get(session.summary.id)
    const cwd = changeTurn !== undefined || active === undefined ? this.captureWorkspace(session).cwd : active.fileContext?.cwd ?? active.workspace.cwd
    try {
      await this.changes.beforeTool(session.summary.id, target.turnId, target.owner, toolName, args, cwd, signal, resolvedPath)
      return { block: false }
    } catch (error) {
      if (signal?.aborted) return { block: true, reason: '已中止' }
      process.stderr.write(`[changes] 写前捕获失败（${toolName}）: ${error instanceof Error ? error.message : String(error)}\n`)
      return { block: false }
    }
  }

  /** 主会话当前回合的改动回合身份；回合还没预约到 turnId 时（准备期极短窗口）返回 undefined = 不记 */
  private currentChangeTarget(session: Session): ChildChangeTurn | undefined {
    const run = this.streaming.get(session.summary.id)
    return run?.turnId === undefined ? undefined : { turnId: run.turnId, owner: run }
  }

  private get officeSkillsLoaded() { return this.extensions.officeSkillsLoaded }


  attachExtensionApi(sessionId: string, pi: ExtensionAPI): void { return this.extensions.attachExtensionApi(sessionId, pi) }

  releaseExtensionApi(sessionId: string): void { return this.extensions.releaseExtensionApi(sessionId) }

  /** 会话 → MCP 作用域（McpAppsOwner 页面调用与结果路由据此求值） */
  mcpScopeOf(sessionId: string): { cwd?: string; projectId?: string } | undefined {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return undefined
    return { cwd: this.captureWorkspace(session).cwd, projectId: this.projectIdOf(session) }
  }

  modelSupportsImage(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.pi?.model?.input.includes('image') === true
  }

  recordMcpAppEvent(sessionId: string, kind: Parameters<SessionInspector['mcpAppEvent']>[0], metadata: Record<string, string | number>): void {
    const session = this.sessions.get(sessionId)
    if (session !== undefined) this.ensureInspector(session).mcpAppEvent(kind, metadata)
  }

  /** 面板显式导入：授权已由 callServerTool 完成；只复制到当前工作区受控目录并记录真实改动。 */
  async importMcpAppCopy(sessionId: string, input: { name: string; bytes: Buffer }, signal: AbortSignal): Promise<{ path: string; turnId: string }> {
    const session = this.requireSession(sessionId)
    const workspace = this.captureWorkspace(session)
    if (workspace.roots.length === 0) throw new Error('导入副本前请先绑定工作区')
    const root = realpathSync.native(workspace.cwd)
    let directory = root
    for (const segment of ['.cogent', 'document-imports', crypto.randomUUID()]) {
      const next = join(directory, segment)
      if (existsSync(next)) {
        const delta = relative(root, realpathSync.native(next))
        if (isAbsolute(delta) || delta === '..' || delta.startsWith(`..${sep}`)) throw new Error('导入目录逃逸工作区')
      } else mkdirSync(next)
      directory = realpathSync.native(next)
    }
    const verify = (): void => {
      const delta = relative(root, realpathSync.native(directory))
      if (isAbsolute(delta) || delta === '..' || delta.startsWith(`..${sep}`) || resolve(root, delta) !== realpathSync.native(directory)) throw new Error('导入目录逃逸工作区')
    }
    verify(); signal.throwIfAborted()
    const path = join(directory, basename(input.name))
    const staging = join(directory, '.copy.tmp')
    const streaming = this.streaming.get(sessionId)
    const owner = streaming ?? {}
    const turnId = streaming?.turnId ?? `app-import-${crypto.randomUUID()}`
    const standalone = streaming?.turnId === undefined
    if (standalone) this.changes.begin(sessionId, turnId, owner, workspace.roots)
    let committed = false
    try {
      await this.changes.beforeTool(sessionId, turnId, owner, 'write', { path }, root, signal)
      verify(); await writeFile(staging, input.bytes, { signal, flag: 'wx' })
      verify(); signal.throwIfAborted(); await rename(staging, path); committed = true
      await this.changes.afterTool(sessionId, turnId, owner, 'write', { path }, root)
      this.ensureInspector(session).mcpAppEvent('document.imported', { path, turnId, bytes: input.bytes.length })
      return { path, turnId }
    } finally {
      await rm(staging, { force: true })
      if (standalone) await this.changes.finalize(sessionId, turnId, owner, committed ? 'completed' : signal.aborted ? 'aborted' : 'error')
    }
  }

  /**
   * 页面→服务工具的审批（与 mcp__ 同一矩阵）：qualifiedName 走 decideApproval；
   * 挂起期间用户在面板裁决，拒绝/中止即 block。
   */
  authorizeMcpAppServerTool(sessionId: string, serverName: string, originalToolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ block: boolean; reason?: string }> {
    const session = this.sessions.get(sessionId)
    if (session === undefined || this.apps === undefined) return Promise.resolve({ block: true, reason: '会话不存在' })
    const qualifiedName = this.mcpRuntime.appVisibleTool(this.mcpScopeOf(sessionId) ?? {}, serverName, originalToolName)?.qualifiedName
    if (qualifiedName === undefined) return Promise.resolve({ block: true, reason: 'MCP 页面工具不可用' })
    const meta = this.mcpRuntime.getToolMeta(this.mcpScopeOf(sessionId) ?? {}, qualifiedName)
    if (meta === undefined) return Promise.resolve({ block: true, reason: `MCP 工具 "${qualifiedName}" 不可用` })
    const audit = this.ensureInspector(session)
    // 复用 decideApproval 的 mcp__ 分支：它按 getToolMeta 分级、走会话内记忆与 ask 面板
    return this.decideApproval(session, qualifiedName, `app-${crypto.randomUUID()}`, args, signal).then((verdict) => {
      if (verdict.block) audit.approvalDecided({ toolName: qualifiedName, verdict: 'denied' })
      return verdict
    })
  }

  /** 页面工具目录变化（握手 / list_changed / 关闭撤销）→ 同步 pi 的 app__* 注册 */
  syncPageTools(sessionId: string): void {
    if (!this.shuttingDown) this.extensions.syncPageTools(sessionId)
  }

  /** 办公生产技能加载后幂等注册三工具（pi refreshTools 因 allowlist 已放行立即激活） */
  registerOfficeTools(sessionId: string): void { return this.extensions.registerOfficeTools(sessionId) }

  private noteSkillLoaded(sessionId: string, skill: import('../skills/store').LoadedSkillResult): void { return this.extensions.noteSkillLoaded(sessionId, skill) }

  /** 用户显式选择的生产技能在首个模型请求前实读并激活；随后 skill 卡沿用现有展示链。 */
  private activateExplicitOfficeSkills(session: Session, refs: readonly string[]): void { return this.extensions.activateExplicitOfficeSkills(session, refs) }

  /** child 给定时是子会话的调用上浮（子会话座）：档位取子会话自己的生效值、请求带来源、写前快照记入该激活的改动回合 */
  private decideApproval(
    session: Session,
    toolName: string,
    callId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    child?: ChildApprovalSource,
    onPending?: () => void
  ): Promise<import('../../kernel/approval-bridge').ApprovalDecision> {
    return this.interactions.decideApproval(session, toolName, callId, args, signal, child, onPending)
  }

  /** ask_user 的挂起（主会话与子会话同一道路）；source 给定时是子会话的提问上浮到父会话面板 */
  private askUser(
    session: Session,
    questions: AskQuestion[],
    signal: AbortSignal | undefined,
    source: SubagentOrigin | undefined
  ): Promise<{ answers: AskAnswers; cancelled?: boolean }> {
    return this.interactions.askUser(session, questions, signal, source)
  }

  /** request_secret 的挂起（主会话与子会话同一道路）；source 给定时是子会话的凭据请求上浮到父会话面板 */
  private requestSecret(
    session: Session,
    params: NormalizedSecretRequest,
    signal: AbortSignal | undefined,
    source: SubagentOrigin | undefined
  ): Promise<SecretRequestOutcome> {
    return this.interactions.requestSecret(session, params, signal, source)
  }

  /** 浏览器 secretRef 批量原子消费入口：只允许同会话（及同项目）一次消费，校验失败不误烧句柄。 */
  consumeSecrets(refs: readonly string[], sessionId: string, validate?: (values: readonly string[]) => string | null): string[] {
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw new SecretRequestError('unavailable')
    return this.secrets.consumeMany({ refs, sessionId, projectId: this.projectIdOf(session), validate })
  }

  /** 会话删除清理该会话的凭据句柄与临时文件（在 store.delete 收口路径调用）。 */
  private deleteSessionSecrets(sessionId: string): void { this.secrets.deleteSession(sessionId) }

  // ———— 子会话座的端口（subagents/service.ts 经它们回借会话运行时的能力；全部以 sessionId 为键）————

  private subagentParentState(sessionId: string): 'active' | 'archived' | 'missing' {
    const session = this.sessions.get(sessionId)
    return session === undefined ? 'missing' : session.summary.archivedAt === undefined ? 'active' : 'archived'
  }

  private subagentWorkspaceOf(sessionId: string): { cwd: string; roots: string[] } | undefined {
    const session = this.sessions.get(sessionId)
    return session === undefined ? undefined : { cwd: this.captureWorkspace(session).cwd, roots: [...this.workspaceRoots(session)] }
  }

  /** 仅复用本来就有的下一次模型请求。子会话已合流时让路，纯文本收尾仍走空闲通知。 */
  private async onToolBatchEnd(sessionId: string): Promise<void> {
    const run = this.streaming.get(sessionId)
    await this.subagentService?.onParentToolBatchEnd(sessionId)
    if (this.shellService === undefined || run?.desktopOrigin !== true || run.origin !== undefined ||
        run.turnId === undefined || run.stopRequested || this.streaming.get(sessionId) !== run ||
        this.pendingHostInput(sessionId) || this.subagentService?.hasPending(sessionId)) return
    const notice = this.shellService.peekTurnCompletions(sessionId, run.turnId)
    if (notice === undefined) return
    try {
      await this.steerParent(sessionId, notice.text, notice.origin)
    } catch (error) {
      process.stderr.write(`[host] 后台作业通知保留到空闲时投递（${sessionId}）：${String(error)}\n`)
    }
  }

  /**
   * 往在跑的父回合合流一条宿主消息：pi 的 steer 队列，下一步模型请求前与当前工具结果一起送达
   * （工厂把 steer 模式设成 all：队列里的全部在同一步合流）。来源按正文登记，内核落盘这条时写来源条目。
   * 进不去运行循环的几种情形返回 false，由调用方放回队列稍后再投：内核未装好、手动压缩中、
   * 运行已越过最后一次模型请求（收尾中——这时进的是没人消费的待发队列）。
   */
  private async steerParent(sessionId: string, text: string, origin: RecordedHostOrigin): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    const run = this.streaming.get(sessionId)
    const pi = session?.pi
    if (session === undefined || run === undefined || pi === undefined || this.compacting.has(sessionId)) return false
    if (run.stopRequested || pi.agent.signal?.aborted) return false
    if (run.disposition === 'started' && !pi.isStreaming) return false
    noteHostOrigin(run, text, origin)
    const disposition = await pi.steer(text, undefined, { source: 'extension' }).catch((error: unknown) => {
      unnoteHostOrigin(run, text)
      throw error
    })
    // pi 一旦收下，消息就在它的队列里：哪怕回合刚换了接收方，也不能报拒收让对方再投一遍
    if (disposition !== 'queued') {
      // 没收下：撤回登记（这条会放回队列，之后经合成回合或再次合流时重新登记）
      unnoteHostOrigin(run, text)
      return false
    }
    if (this.streaming.get(sessionId) === run) {
      run.hostInputs ??= { delivered: 0, seen: 0, steered: false, barriers: new Set() }
      run.hostInputs.delivered++
      if (run.origin?.kind === 'subagent' && 'names' in origin) {
        run.origin = mergeSubagentTurnOrigin(run.origin, origin)
        if (run.segments.length > 0) run.segments[0] = { ...run.segments[0], origin: run.origin }
        this.notify('subagents.originUpdated', { sessionId, turnId: run.turnId, origin: run.origin })
      }
    }
    return true
  }

  /** 本回合有已合流、下一步才送达的宿主消息（wait_agent 据此立即返回） */
  private pendingHostInput(sessionId: string): boolean {
    const run = this.streaming.get(sessionId)
    return run?.hostInputs !== undefined && run.hostInputs.delivered > run.hostInputs.seen
  }

  /**
   * 子会话用量记到当前父回合。两路分开记：前台报告随工具结果回来，挂到它所在的轮；
   * 宿主消息带来的（结算经 steer 合流、前缀代送）挂到读到那条消息的轮
   */
  private noteSubagentUsage(sessionId: string, usage: SubagentUsageSummary, source: SubagentUsageSource): void {
    const run = this.streaming.get(sessionId)
    if (run === undefined) return
    run.subagentUsage = addSubagentUsageSummary(run.subagentUsage, usage)
    if (source === 'tool') run.turnToolUsage = addSubagentUsageSummary(run.turnToolUsage, usage)
    else run.turnHostUsage = addSubagentUsageSummary(run.turnHostUsage, usage)
  }

  /** 子会话转录的呈现投影（与主会话同一个投影器） */
  private readChildMessages(parentSessionId: string, childId: string, transcriptCwd: string): ChatMessage[] {
    const source = readChildTranscript(this.hostRoot, parentSessionId, childId, transcriptCwd)
    return source === undefined ? [] : toChatMessages(source)
  }

  /** 子会话激活的开始/收尾记进父会话的运行时控制台（会话已不在了就跳过：观测不拦收尾） */
  private noteSubagentStarted(sessionId: string, origin: SubagentOrigin, info: { background: boolean; model?: string }): void {
    const session = this.sessions.get(sessionId)
    if (session !== undefined) this.ensureInspector(session).subagentStarted(origin, info)
  }

  private noteSubagentSettled(sessionId: string, origin: SubagentOrigin, info: { status: string; turns: number; durationMs: number; totalTokens?: number }): void {
    const session = this.sessions.get(sessionId)
    if (session !== undefined) this.ensureInspector(session).subagentSettled(origin, info)
  }

  /** 某会话的全部挂起审批以 block 收尾（删除/退出兜底；abort 走 signal listener） */
  private settleApprovals(sessionId: string, reason: string): void { return this.interactions.settleApprovals(sessionId, reason) }

  // ———— 交互座提问（4c-2，respondApproval 同款骨架） ——

  /**
   * 宿主作答回流：resolve 挂起中的 ask_user Promise。唔配对 requestId
   *（已答过 / abort 已收尾 / 不存在）→ InvalidParams（双击提交、作答与
   * 中止竞态，显式报错防静默成功）。answers 长度不做强校验：缺项按跳过
   * 处理（formatAskResult 的空串分支），宿主少传不炸。
   */
  respondQuestion(requestId: string, answers: AskAnswers): { ok: true } { return this.interactions.respondQuestion(requestId, answers) }

  /** 某会话的全部挂起提问以取消收尾（删除/退出兜底；abort 走桥内 signal listener） */
  private settleInteractions(sessionId: string): void { return this.interactions.settleInteractions(sessionId) }

  /** 通用凭据请求：保存/拒绝挂起中的凭据卡（凭据值仅进入 SecretRequests，不落会话状态） */
  respondSecret(params: SecretRespondParams): { ok: true } { return this.interactions.respondSecret(params) }

  /**
   * 方案裁决回流（交互座 4c-3）：批准 → 关计划开关（permissionMode 不动，
   * 原档自动恢复）+ StoredSession.plan 落账（cogent_plan 段源，新批准覆盖
   * 旧值）+ 放行工具；拒绝 → 开关保持开（修订重提的语义前提），反馈（可空）
   * 进工具结果。返回批准后的摘要（拒绝时缺省）。
   */
  respondPlan(requestId: string, approved: boolean, message?: string): { ok: true; summary?: SessionSummary } { return this.interactions.respondPlan(requestId, approved, message) }

  /** 标题不占 streaming；任务对象独立存活到主回合之后，所有写回都核对同一 owner。 */
  private startTitle(session: Session, streaming: StreamingState): void { return this.titles.startTitle(session, streaming) }

  private cancelTitle(sessionId: string, reason: string): void { return this.titles.cancelTitle(sessionId, reason) }

  // ———— pi 内核装配（惰性） ————

  /**
   * 惰性装配 pi AgentSession：首次使用（submit/compact/continue）才建并
   * 导入旧转录。恢复的会话若启动即全量装配，会话多了启动就慢、且不使用的
   * 会话白占内存（DefaultResourceLoader 读盘 + 扩展装载 + 会话树投影）。
   * piBuilding 去重：并发首用（双 submit）共享同一次装配 —— 各建一个会话树
   * 会让 pi 的 appendMessage 双写分叉。
   */
  private ensurePiSession(session: Session, selection?: SessionSelection): Promise<AgentSession> { return this.kernel.ensurePiSession(session, selection) }

  /**
   * 观测三钩挂载（factory 的 observe 回调）：**链式包裹**而非直赋 —— sdk.ts
   * 构造 Agent 时已占用三钩做扩展事件桥（before_provider_request 等），
   * 直赋会拆掉 pi 的接线。请求原钩子变换后检查额度，再记录实际载荷；透传返回值（onPayload
   * 契约 = 返回 undefined 保留原载荷 / 变换后载荷）。
   */
  private attachInspector(agent: Agent, session: Session): void { return this.events.attachInspector(agent, session) }

  // ———— 内部 ————

  private requireSession(sessionId: string): Session { return this.repository.requireSession(sessionId) }

  /**
   * 会话域落盘（summary 变更点调用）：v2 文档只含 summary —— 转录真源在 pi
   * JSONL（pi 自己逐条追加），本层不碰。尽力语义：失败只记诊断不抛 ——
   * 调用点多在受理/收尾路径上，抛出去等于让存储故障炸掉一次成功回合；
   * summary 仍在内存，下次变更点重写补上。准备期中止输入另经pi公开转录API保存，
   * 不混入此会话域文档。
   */
  private persist(sessionId: string): void { return this.repository.persist(sessionId) }

  /** 共用文档形状；显式保存操作直接调用，回合内的尽力落盘由 persist 翻译失败。 */
  private writeSession(session: Session, deleted = false): void { return this.repository.writeSession(session, deleted) }

  /**
   * pi 事件 → 协议事件的单向转译（onEvent 闭包按会话直连，无实例查表）。
   * 事件面 = AgentSessionEvent：核心 AgentEvent（message_update、turn_*、
   * tool_execution_* 等）同源直转；会话层事件里 agent_settled（终态）与
   * compaction_start/end（压缩）有协议对应，其余（queue_update、auto_retry_*、
   * session_info_changed 等）暂无协议消费面，落 default（需要时再扩展协议）。
   */
  private translateEvent(session: Session, event: AgentSessionEvent): void { return this.events.translateEvent(session, event) }

}
