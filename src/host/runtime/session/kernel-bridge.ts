/** SessionKernelBridge拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core'
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionAPI,
  ModelRuntime
} from '@earendil-works/pi-coding-agent'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  isBrowserTool,
  isStructuredHostMessage,
  parseCustomHostOriginEntry,
  readInlineHostOrigin,
  REFERENCE_MEDIA_ENTRY,
  stampInlineHostOrigin,
  type InlineHostOrigin,
  type SessionSummary,
  type SessionSelection,
  type SubagentOrigin
} from '../../../protocol'
import type { FileContext } from '../../../shared/files'
import type { KernelNotifier } from '../../kernel/contract'
import { shutdownPiSession } from '../../kernel/pi-lifecycle'
import {
  createPiSession,
  PI_AGENT_DIR_NAME
} from '../../kernel/pi-session-factory'
import { migrateLegacyTranscript } from '../../kernel/transcript-authority'
import { createReadAttachmentTool } from '../attachments/read-tool'
import { AttachmentService } from '../attachments/service'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import type { HtmlRenderService } from '../html-render/service'
import { createHtmlRenderTools } from '../html-render/tools'
import {
  createAskTool,
  createEnterPlanTool,
  createRequestSecretTool,
  createSubmitPlanTool,
  createTodoTool,
  planSectionText,
  todosSectionText,
  type AskAnswers,
  type AskQuestion,
  type NormalizedSecretRequest,
  type SecretRequestOutcome
} from '../interact-tools'
import type { McpAppsOwner } from '../mcp/apps-owner'
import { McpConfigStore } from '../mcp/config'
import { McpRuntimeManager } from '../mcp/runtime'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import { OutputsService } from '../outputs/service'
import { createReportOutputsTool, outputReceipt } from '../outputs/tool'
import type { OfficeCandidates } from '../office/candidates/service'
import { buildDynamicSections } from '../prompts'
import { filterIm3GuideSkills, formatSkillsSection, IM3_GUIDE_SKILL_NAME } from '../skills/prompt'
import { SkillStore } from '../skills/store'
import { createSkillTool, type SkillForkRequest, type SkillForkResult } from '../skills/tool'
import type { BackgroundShellService } from '../shells'
import type { ChildApprovalSource, ChildTool } from '../subagents/types'
import { userMessageText } from '../message-projection'
import { toPiTool } from './child-bridge'
import { consumeHostOrigin, peekHostOrigin, Session, StreamingState, WorkspaceSnapshot } from './state'
import { CompactionCircuitBreaker } from './guardrails'
import { createBrowserTools } from '../browser-control/tools'
import { createWorkspaceStatusTool } from '../workspace-context/status'
import { referenceImageBlocks, referenceTurn } from '../../kernel/reference-encoding'
import { recoverReferenceInputs, syncTranscript } from '../../kernel/reference-recovery'
interface SessionKernelBridgeContext {
  readonly sessions: Map<string, Session>
  readonly captureWorkspace: (session: Session) => WorkspaceSnapshot
  readonly mcpConfig: McpConfigStore
  readonly projectIdOf: (session: Session) => string | undefined
  readonly skillStore: SkillStore
  readonly transcriptCwd: (session: Session) => string
  readonly hostRoot: string
  readonly writeSession: (session: Session, deleted?: boolean) => void
  readonly mcpRuntime: McpRuntimeManager
  readonly apps: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge } | undefined
  readonly attachExtensionApi: (sessionId: string, pi: ExtensionAPI) => void
  readonly streaming: Map<string, StreamingState>
  readonly persist: (sessionId: string) => void
  readonly startTitle: (session: Session, streaming: StreamingState) => void
  readonly modelRuntime: ModelRuntime
  readonly ensureSystemPrompt: (session: Session) => string
  readonly runtimeSection: string | null
  readonly isIm3GuideEnabled?: () => boolean
  readonly attachments: AttachmentService
  readonly workspaceRoots: (session: Session) => string[]
  readonly noteSkillLoaded: (sessionId: string, skill: import('../skills/store').LoadedSkillResult) => void
  readonly outputs: OutputsService
  readonly officeCandidates?: OfficeCandidates
  /** 对话内 HTML 可视化 owner；缺省或无桌面执行器时不注册两个工具 */
  readonly htmlRenders?: HtmlRenderService
  readonly notify: KernelNotifier
  readonly setPlanMode: (sessionId: string, enabled: boolean) => SessionSummary
  readonly pendingPlans: Map<string, { sessionId: string; plan: string; resolve: (verdict: { approved: true; switchMode?: string } | { approved: false; message?: string }) => void }>
  readonly decideApproval: (
    session: Session,
    toolName: string,
    callId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    child: ChildApprovalSource | undefined,
    onPending: (() => void) | undefined
  ) => Promise<{ block: boolean; reason?: string }>
  /** ask_user 的挂起（主会话与子会话同一道路）；source 给定时是子会话的提问上浮 */
  readonly askUser: (
    session: Session,
    questions: AskQuestion[],
    signal: AbortSignal | undefined,
    source: SubagentOrigin | undefined
  ) => Promise<{ answers: AskAnswers; cancelled?: boolean }>
  /** request_secret 的挂起（主会话与子会话同一道路）；source 给定时是子会话的凭据请求上浮 */
  readonly requestSecret: (
    session: Session,
    params: NormalizedSecretRequest,
    signal: AbortSignal | undefined,
    source: SubagentOrigin | undefined
  ) => Promise<SecretRequestOutcome>
  /** 子会话座的两个入口：本回合的类型清单段（null = 撤段）与本会话的委派工具（座未装配或不可委派时为空） */
  readonly agentsSection: (sessionId: string) => string | null
  readonly delegationTools: (sessionId: string) => ChildTool[]
  readonly hasSubagents?: boolean
  readonly hasWebTools?: boolean
  readonly webSearchSection?: (sessionId: string) => string | null
  /** skill 工具对 `context: fork` 技能的执行入口（子会话座提供）；座未装配时缺省，技能只能在会话内加载 */
  readonly forkSkill?: (session: Session, request: SkillForkRequest, signal: AbortSignal | undefined, callId: string) => Promise<SkillForkResult>
  readonly messageSources: WeakMap<AgentMessage, string>
  readonly translateEvent: (session: Session, event: AgentSessionEvent) => void
  /** 工具结果写入转录后的回调（事件投影据此放出暂存的 HTML 完成投影） */
  readonly onToolResultCommitted?: (sessionId: string, message: AgentMessage) => void
  readonly attachInspector: (agent: Agent, session: Session) => void
  readonly onCompactionRetry?: (session: Session, event: import('../resilience/retry-state').CompactionRetryCallbackEvent) => void
  readonly onContinuingTurnEnd?: (sessionId: string) => Promise<void> | void
  /** 后台 Shell 作业服务（仅主会话装配；子会话绝不传入后台 bash 或 shell_* 工具）。 */
  readonly shells?: BackgroundShellService
}
export class SessionKernelBridge {
  constructor(private readonly context: SessionKernelBridgeContext) { }

  // ———— pi 内核装配（惰性） ————

  /**
   * 惰性装配 pi AgentSession：首次使用（submit/compact/continue）才建并
   * 导入旧转录。恢复的会话若启动即全量装配，会话多了启动就慢、且不使用的
   * 会话白占内存（DefaultResourceLoader 读盘 + 扩展装载 + 会话树投影）。
   * piBuilding 去重：并发首用（双 submit）共享同一次装配 —— 各建一个会话树
   * 会让 pi 的 appendMessage 双写分叉。
   */
  ensurePiSession(session: Session, selection?: SessionSelection): Promise<AgentSession> {
    if (session.pi !== undefined) return Promise.resolve(session.pi)
    if (session.piBuilding !== undefined) return session.piBuilding
    const building = this.buildPiSession(session, selection).then(async (pi) => {
      // 装配本身不一定支持取消；删除/退出后归还的实例只能回收，不得挂回旧会话。
      if (this.context.sessions.get(session.summary.id) !== session) {
        await shutdownPiSession(pi)
        return pi
      }
      session.pi = pi
      session.piBuilding = undefined
      return pi
    })
    session.piBuilding = building
    // 失败后清 in-flight 标记（否则装配失败永久卡死该会话的后续首用）
    building.catch(() => {
      if (session.piBuilding === building) session.piBuilding = undefined
    })
    return building
  }


  async buildPiSession(session: Session, selection?: SessionSelection): Promise<AgentSession> {
    const sessionId = session.summary.id
    const browser = () => this.context.streaming.get(sessionId)?.workspaceObservation?.browser
    const policy = () => (session.summary.permissionMode ?? 'ask') + (session.summary.planEnabled ? ':plan' : ':normal')
    const workspace = this.context.captureWorkspace(session)
    const boundRoots = workspace.roots
    // MCP 快照（Pi-meme 快照语义）：pi 内核装配时定格 user+project 合并结果，
    // 之后改配置不影响本会话（新会话生效）。诊断（项目级越权条目等）不拦装配
    // —— 坏条目已在快照里剔除，MCP 是增益面，stderr 留痕即可
    const mcpSnapshot = this.context.mcpConfig.snapshot(boundRoots[0] ?? homedir(), this.context.projectIdOf(session))
    if (mcpSnapshot.errors.length > 0) {
      process.stderr.write(`[host] MCP 配置诊断（会话 ${sessionId}）: ${mcpSnapshot.errors.join('；')}\n`)
    }
    // 技能座（4b）：发现诊断装配期留痕一次（此后随 skills.list 回 UI；
    // 清单本身每回合活算 = 热刷新，诊断不拦装配 —— 技能是增益面）
    const skillDiagnostics = this.context.skillStore.snapshotMany(boundRoots).errors
    if (skillDiagnostics.length > 0) {
      process.stderr.write(`[host] 技能目录诊断（会话 ${sessionId}）: ${skillDiagnostics.join('；')}\n`)
    }
    if (session.legacyTranscript !== undefined) {
      migrateLegacyTranscript(this.context.transcriptCwd(session), this.context.hostRoot, sessionId, session.legacyTranscript)
      this.context.writeSession({ ...session, legacyTranscript: undefined })
      session.legacyTranscript = undefined
    }
    // 首次装配只对账此前的输入，本轮仍由 appendMessage 绑定真实条目。
    const transcriptCwd = this.context.transcriptCwd(session)
    recoverReferenceInputs(this.context.attachments.submissions, transcriptCwd, this.context.hostRoot, sessionId,
      { activeInputId: this.context.streaming.get(sessionId)?.turnId })
    const forkSkill = this.context.forkSkill
    // 对话内 HTML 可视化：owner 缺省或没有桌面执行器时两个工具都不注册
    const htmlRenders = this.context.htmlRenders?.available === true ? this.context.htmlRenders : undefined
    // 记录本实例刚写入、待提交确认送达的后台 Shell 提醒对象（对象级 WeakMap，不做文本/时间戳猜测）。
    // 宿主消息身份统一由内嵌在消息本体上的 cogentHostOrigin 携带（structuredClone 自动保真）。
    const shellNotices = new WeakMap<object, readonly string[]>()
    const { session: pi } = await createPiSession({
      selection: selection ?? session.summary.selection,
      // pi 的 cwd = 工作区主根（无绑定时主目录兜底，同 toolRoots 语义）：
      // 项目发现（.gitignore/AGENTS.md）与会话目录编码都锚在它上；
      // 工具集 = pi 内置（tool-meta 的 COGENT_TOOL_NAMES，shell 按平台）
      cwd: workspace.cwd,
      transcriptCwd,
      hostRoot: this.context.hostRoot,
      sessionId,
      requestMedia: {
        receipts: () => this.context.officeCandidates?.undeliveredReceipts(sessionId) ?? [],
        confirm: (ids, assistantEntryId) => this.context.officeCandidates?.confirmModelDelivered(sessionId, ids, assistantEntryId) ?? [],
        referencePictures: () => {
          const run = this.context.streaming.get(sessionId)
          const count = run?.referenceInput?.items.filter(item => item.image !== undefined && !item.image.textOnly).length ?? 0
          return run?.turnId === undefined || count === 0 ? undefined : { inputId: run.turnId, count }
        },
        projected: metrics => {
          session.inspector?.mediaProjected(metrics)
          const run = this.context.streaming.get(sessionId)
          if (run?.fileContext === undefined || run.turnId === undefined || run.referencePicturesOmitted || !metrics.referencePicturesOmitted) return
          session.pi?.sessionManager.appendCustomEntry(REFERENCE_MEDIA_ENTRY, { version: 1, userEntryId: run.fileContext.userEntryId })
          run.referencePicturesOmitted = true
          this.context.notify('message.referencePicturesOmitted', { sessionId, turnId: run.turnId })
        }
      },
      onContextGovernance: metrics => session.inspector?.contextGovernance(metrics),
      mcpRuntime: this.context.mcpRuntime,
      allowDelegationTools: this.context.hasSubagents === true,
      allowBackgroundShellTools: this.context.shells !== undefined,
      allowWebTools: this.context.hasWebTools === true,
      onExtensionApi: (pi: ExtensionAPI) => this.context.attachExtensionApi(sessionId, pi),
      ...(this.context.apps !== undefined && { mcpApps: this.context.apps.mcpApps }),
      projectId: this.context.projectIdOf(session),
      onBeforeUserEntry: (message) => {
        if (session.pi === undefined) return
        const run = this.context.streaming.get(sessionId)
        if (run !== undefined) {
          const text = userMessageText(message.content)
          const peeked = peekHostOrigin(run, text)
          if (peeked.found) {
            const origin = peeked.origin
            if (origin !== undefined && 'kind' in origin && origin.kind === 'continue') {
              stampInlineHostOrigin(message, { version: 1, kind: 'continue' })
            } else if (origin !== undefined && 'jobIds' in origin) {
              stampInlineHostOrigin(message, {
                version: 1,
                kind: 'shell',
                jobIds: origin.jobIds,
                ...(origin.status !== undefined && { status: origin.status }),
                ...(origin.summary !== undefined && { summary: origin.summary })
              })
            } else if (origin !== undefined && 'names' in origin) {
              stampInlineHostOrigin(message, {
                version: 1,
                kind: 'subagent',
                names: origin.names,
                ...(origin.status !== undefined && { status: origin.status }),
                ...(origin.summary !== undefined && { summary: origin.summary }),
                ...(origin.usage !== undefined && { usage: origin.usage })
              })
            } else {
              // 失联说明等无明细来源的前缀宿主消息：随正文原子落结构化标识，重启后仍可准确识别
              stampInlineHostOrigin(message, { version: 1, kind: 'subagent', names: [] })
            }
          } else if (run.input !== null && run.fileContext === undefined && run.origin !== undefined) {
            if (run.origin.kind === 'shell') {
              stampInlineHostOrigin(message, {
                version: 1,
                kind: 'shell',
                turn: true,
                jobIds: run.origin.jobIds,
                ...(run.origin.status !== undefined && { status: run.origin.status }),
                ...(run.origin.summary !== undefined && { summary: run.origin.summary })
              })
            } else {
              stampInlineHostOrigin(message, {
                version: 1,
                kind: 'subagent',
                turn: true,
                names: run.origin.names,
                ...(run.origin.status !== undefined && { status: run.origin.status }),
                ...(run.origin.summary !== undefined && { summary: run.origin.summary }),
                ...(run.originUsage !== undefined && { usage: run.originUsage })
              })
            }
          }
        }
        if (run?.referenceInput === undefined || run.referenceImages === undefined || run.fileContext !== undefined ||
            referenceTurn(userMessageText(message.content)) !== run.turnId) return
        const images = referenceImageBlocks(run.referenceInput, run.referenceImages)
        if (images.length === 0) return
        const content = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
        message.content = [...content, ...images]
        run.referenceImages.clear()
      },
      onUserEntry: (entryId, cwd, message) => {
        // 装配期间导入的是历史条目，当前回合的输入由接管后的 pi 保存。
        if (session.pi === undefined) return undefined
        const run = this.context.streaming.get(sessionId)
        if (run === undefined) return undefined
        const text = userMessageText(message.content)
        // 登记过的宿主消息都不是本回合的输入：续写指令与前缀代送的失联说明已内嵌 cogentHostOrigin，
        // 不必另写镜像条目；steer 合流、前缀代送的结算通知同时落镜像来源条目。先于下面两道早退判断：
        // 前缀消息排在回合输入之前，合流/续写消息排在回合身份已绑定之后。
        const consumed = consumeHostOrigin(run, text)
        if (consumed.found) {
          const merged = consumed.origin
          if (merged === undefined || ('kind' in merged && merged.kind === 'continue')) return undefined
          if ('jobIds' in merged) {
            shellNotices.set(message, merged.jobIds)
            return {
              shellOrigin: {
                version: 1 as const,
                jobIds: merged.jobIds,
                ...(merged.status !== undefined && { status: merged.status }),
                ...(merged.summary !== undefined && { summary: merged.summary })
              }
            }
          }
          return {
            subagentOrigin: {
              version: 1 as const,
              names: merged.names,
              ...(merged.status !== undefined && { status: merged.status }),
              ...(merged.summary !== undefined && { summary: merged.summary }),
              ...(merged.usage !== undefined && { usage: merged.usage })
            }
          }
        }
        if (run.input === null || run.fileContext !== undefined ||
            (run.referenceInput !== undefined && referenceTurn(text) !== run.turnId)) return undefined
        // 宿主内部消息只认结构化来源（正文内嵌 cogentHostOrigin 或合成回合 run.origin），绝不凭文本前缀猜测。
        const host = readInlineHostOrigin(message) !== undefined || run.origin !== undefined
        if (host && run.origin === undefined) return undefined
        const fileContext: FileContext = { version: 1, turnId: run.turnId!, userEntryId: entryId, cwd, roots: [...run.workspace.roots], platform: process.platform }
        run.fileContext = fileContext
        session.piCwd ??= this.context.transcriptCwd(session)
        this.context.persist(sessionId)
        if (!host) this.context.startTitle(session, run)
        const input = run.attachmentInput
        const skillIn = run.skillInput
        const mcpIn = run.mcpInput
        const attachment =
          input !== undefined && !input.bound
            ? ((input.bound = true),
            {
              version: 1 as const,
              inputId: input.inputId,
              text: input.text,
              attachments: input.attachments,
              ...(input.directories !== undefined && { directories: input.directories })
            })
            : undefined
        const skillInput =
          skillIn !== undefined && !skillIn.bound
            ? ((skillIn.bound = true),
            {
              version: 1 as const,
              text: skillIn.text,
              ...(skillIn.skills !== undefined && { skills: skillIn.skills }),
              ...(skillIn.command !== undefined && { command: skillIn.command })
            })
            : undefined
        const namedIn = run.namedAgent
        return {
          fileContext,
          ...(run.referenceInput !== undefined && { referenceInput: {
            version: 1 as const, inputId: run.turnId!, text: run.input.text, references: run.referenceInput
          } }),
          ...(attachment !== undefined && { attachment }),
          ...(mcpIn !== undefined && !mcpIn.bound && ((mcpIn.bound = true), { mcpInput: { version: 1 as const, text: mcpIn.text, resources: mcpIn.resources, prompts: mcpIn.prompts } })),
          ...(skillInput !== undefined && { skillInput }),
          // 键入式点名：模型收到的是改写后的回合指令，原文随首条用户条目落盘供历史回显
          ...(namedIn !== undefined && !namedIn.bound && ((namedIn.bound = true), { agentInput: { version: 1 as const, text: run.input.text, type: namedIn.type } })),
          // 子会话座的宿主消息起的合成回合：来源标注随首条用户条目落盘（turn：它开启了这个回合），历史投影据此还原 origin 与本批子会话用量（后续合流另有自己的来源条目）
          ...(run.origin?.kind === 'subagent' && {
            subagentOrigin: {
              version: 1 as const,
              turn: true as const,
              names: run.origin.names,
              ...(run.origin.status !== undefined && { status: run.origin.status }),
              ...(run.origin.summary !== undefined && { summary: run.origin.summary }),
              ...(run.originUsage !== undefined && { usage: run.originUsage })
            }
          }),
          ...(run.origin?.kind === 'shell' && {
            shellOrigin: {
              version: 1 as const,
              turn: true as const,
              jobIds: run.origin.jobIds,
              ...(run.origin.status !== undefined && { status: run.origin.status }),
              ...(run.origin.summary !== undefined && { summary: run.origin.summary })
            }
          })
        }
      },
      onFileReferences: (callId, refs) => {
        const run = this.context.streaming.get(sessionId)
        if (run === undefined) return
        // 整回合 fileReferences 用于文件授权（追加不覆盖）；executionFileReferences 按当前工具执行隔离呈现引用。
        const prev = run.fileReferences.get(callId)
        run.fileReferences.set(callId, prev === undefined ? refs : [...prev, ...refs])
        run.executionFileReferences ??= new Map()
        run.executionFileReferences.set(callId, refs)
      },
      modelRuntime: this.context.modelRuntime,
      systemPrompt: this.context.ensureSystemPrompt(session),
      // 自定义段每回合活算（factory 的 before_agent_start 钩子消费）：权限
      // 通告读活 mode（运行中切档下一轮生效）；skills/todos/plan 快照无缓存
      //（UI 改动与手动改文件都下一回合生效 = 回合边界热刷新）
      sections: (sessionAssetsSection) =>
        buildDynamicSections({
          permissionMode: session.summary.permissionMode ?? 'ask',
          planEnabled: session.summary.planEnabled === true,
          skillsSection: formatSkillsSection(filterIm3GuideSkills(this.context.skillStore.snapshotMany(boundRoots).skills, this.context.isIm3GuideEnabled?.() ?? false)),
          todosSection: todosSectionText(session.todos),
          planSection: session.plan !== undefined ? planSectionText(session.plan) : null,
          sessionAssetsSection,
          // 子会话类型清单：与 subagent 工具用同一份回合快照（回合内改定义文件下一回合生效）
          agentsSection: this.context.agentsSection(sessionId),
          webSearchSection: this.context.webSearchSection?.(sessionId) ?? null,
          runtimeSection: this.context.runtimeSection
        }),
      permissionState: () => ({
        role: 'main',
        permissionMode: session.summary.permissionMode ?? 'ask',
        planEnabled: session.summary.planEnabled === true
      }),
      // 压缩后的资产索引带原件路径：记录和原件都在才给，模型据此用工具读取早期附件。
      attachmentPath: (id) => this.context.attachments.existingPath(id),
      onSystemPromptRendered: (rendered) => {
        session.inspector?.systemPromptRendered(rendered)
      },
      // 交互座（4c）：todo_write 落笔 → 会话状态 + 持久化 + 北向事件；
      // ask_user 挂起 → question.asked → respond/abort/settle 三路收尾；
      // plan 闭环 → enter_plan 开关 + submit_plan 挂起审批（plan.respond）
      customTools: [
        ...createBrowserTools(browser, policy),
        createWorkspaceStatusTool(() => this.context.streaming.get(sessionId)?.workspaceObservation),
        createSkillTool({
          load: (name, args) => {
            const roots = this.context.workspaceRoots(session)
            // 模型调用名可以是短名或限定引用；按解析后的稳定身份判定是否命中用户显式携带（免 manualOnly）
            const found = this.context.skillStore.findSkillByRef(this.context.skillStore.snapshotMany(roots), name)
            if ((name === IM3_GUIDE_SKILL_NAME || found?.name === IM3_GUIDE_SKILL_NAME) && !(this.context.isIm3GuideEnabled?.() ?? false)) {
              throw new Error('IM3 业务页操作开关未开启，请在设置 → 浏览器中开启后再使用 im3-guide 技能')
            }
            const explicit = found !== undefined && this.context.streaming.get(sessionId)?.explicitSkills?.has(SkillStore.skillIdentity(found)) === true
            const loaded = this.context.skillStore.loadForExecution(name, {
              cwdOrRoots: roots,
              projectDir: roots[0],
              sessionId,
              args,
              requireModelInvocable: !explicit
            })
            session.inspector?.skillLoaded({
              name: loaded.name,
              trigger: explicit ? 'explicit' : 'tool',
              origin: loaded.origin,
              truncated: loaded.truncated,
              resourceCount: loaded.resourceFiles.length,
              ...(loaded.pluginId !== undefined && { pluginId: loaded.pluginId })
            })
            this.context.noteSkillLoaded(sessionId, loaded)
            return loaded
          },
          // 技能 fork 的执行入口由会话上下文注入（技能座不依赖子会话座）：座未装配时缺省，声明 fork 的技能在会话内加载
          ...(forkSkill !== undefined && {
            fork: (request: SkillForkRequest, signal: AbortSignal | undefined, callId: string) => forkSkill(session, request, signal, callId)
          })
        }),
        createReportOutputsTool((callId, declarations, cwd, signal) => {
          const run = this.context.streaming.get(sessionId)
          if (run === undefined) throw new Error('当轮运行已结束，无法申报交付产物')
          const context = run.fileContext
          if (context === undefined) throw new Error('当前回合缺少文件来源上下文（旧会话历史），请发送新消息后再申报交付产物')
          return this.context.outputs.stage(sessionId, { ...context, cwd }, run, callId, declarations, signal)
        }),
        // 对话内 HTML 可视化：主会话的自己就是根会话；回合身份与文件来源取当轮运行，cwd 取工具上下文
        ...(htmlRenders !== undefined ? createHtmlRenderTools({
          service: htmlRenders,
          caller: (cwd) => {
            const run = this.context.streaming.get(sessionId)
            const turnId = run?.turnId
            if (run === undefined || turnId === undefined) throw new Error('当轮运行已结束，无法生成可视化')
            return {
              sessionId,
              rootSessionId: sessionId,
              files: { sessionId, turnId },
              cwd,
              seesImages: session.pi?.model?.input.includes('image') === true
            }
          }
        }, htmlRenders.libraries) : []),
        createReadAttachmentTool({ service: this.context.attachments, sessionId, hostRoot: this.context.hostRoot }),
        createTodoTool({
          updateTodos: (todos) => {
            session.todos = todos
            this.context.persist(sessionId)
            this.context.notify('todos.updated', { sessionId, todos })
          }
        }),
        createAskTool({
          // 挂起与三路收尾（respond / abort / 会话收尾）住在 interaction-broker，子会话的 ask_user 走同一道路
          ask: (questions: AskQuestion[], signal) => this.context.askUser(session, questions, signal, undefined)
        }),
        createRequestSecretTool({
          requestSecret: (params, signal) => this.context.requestSecret(session, params, signal, undefined)
        }),
        createEnterPlanTool({
          enterPlan: () => {
            // 幂等：已开着照走 setPlanMode（记账 + 持久化 + 广播同一路，无副作用差异）
            this.context.setPlanMode(sessionId, true)
          }
        }),
        createSubmitPlanTool(
          {
            submitPlan: (plan, signal) =>
              signal?.aborted ? Promise.resolve({ approved: false as const }) : new Promise<{ approved: true } | { approved: false; message?: string }>((resolve) => {
                const requestId = `plan-${crypto.randomUUID()}`
                const finish = (value: { approved: true } | { approved: false; message?: string }): void => { signal?.removeEventListener('abort', onAbort); resolve(value) }
                const onAbort = (): void => {
                  // 已被 respondPlan 消费则不动（裁决与中止竞态，先到先得）
                  if (this.context.pendingPlans.delete(requestId)) finish({ approved: false })
                }
                this.context.pendingPlans.set(requestId, { sessionId, plan, resolve: finish })
                this.context.notify('plan.requested', { sessionId, requestId, plan })
                signal?.addEventListener('abort', onAbort)
              })
          },
          // 活开关读引用（未开启时 submit_plan 拒绝的判定源；运行中切换即时生效）
          () => session.summary.planEnabled === true
        ),
        // 子会话座的委派工具（座未装配、没有启用的类型或深度上限为 0 时为空）：与子会话侧同一份定义
        ...this.context.delegationTools(sessionId).map(toPiTool)
      ],
      settleOutput: async (callId, successful) => {
        const doc = await this.context.outputs.settle(sessionId, callId, successful)
        return doc === undefined ? undefined : outputReceipt(doc)
      },
      ...(htmlRenders !== undefined && { settleHtmlRender: (callId: string, successful: boolean, signal: AbortSignal | undefined) => htmlRenders.settle(sessionId, callId, successful, signal) }),
      settleOfficeTool: (callId, _name, successful, content, normalization) => this.context.officeCandidates?.settle(sessionId, callId, successful, content, normalization) ?? Promise.resolve(),
      outputReminder: () => {
        const run = this.context.streaming.get(sessionId)
        return run?.turnId === undefined ? Promise.resolve(undefined) : this.context.outputs.reminder(sessionId, run.turnId)
      },
      loopReminder: () => this.context.streaming.get(sessionId)?.loopGuard?.consumePendingReminder(),
      compactionGuardrail: {
        beforeAutoCompaction: () => {
          const run = this.context.streaming.get(sessionId)
          if (run === undefined) return undefined
          run.compactionGuard ??= new CompactionCircuitBreaker()
          if (run.compactionGuard.tripped !== undefined) return run.compactionGuard.tripped
          if (run.stopRequested) return undefined
          return run.compactionGuard.checkBeforeAutoCompaction()
        },
        tripped: () => this.context.streaming.get(sessionId)?.compactionGuard?.tripped
      },
      browserToolsAvailable: () => browser()?.availableToolNames ?? [],
      projectWorkspaceContext: messages => {
        const observation = this.context.streaming.get(sessionId)?.workspaceObservation
        const isInternalHost = (message: AgentMessage): boolean =>
          message.role === 'user' && (shellNotices.has(message) || isStructuredHostMessage(message))
        const projected = observation?.project(messages, isInternalHost) ?? messages
        return observation?.browser?.project(projected) ?? projected
      },
      approval: {
        // 主会话自己的调用没有子会话来源与独立改动回合（那两项是 child-bridge 上浮时才带）
        decide: (toolName, toolCallId, args, signal) => {
          if (!isBrowserTool(toolName)) return this.context.decideApproval(session, toolName, toolCallId, args, signal, undefined, undefined)
          const run = this.context.streaming.get(sessionId)
          const control = run?.workspaceObservation?.browser
          if (!run || !control || run.stopRequested) return Promise.resolve({ block: true, reason: '本轮没有桌面网页授权' })
          return control.authorize(run.runId, toolName, toolCallId, args, policy, signal, (summary, lifetime) =>
            this.context.decideApproval(session, toolName, toolCallId, { summary }, lifetime, undefined, undefined))
        }
      },
      onMessageCommitted: (message, sourceId) => {
        if (session.pi === undefined) return
        this.context.messageSources.set(message, sourceId)
        const noticed = shellNotices.get(message)
        if (noticed !== undefined) {
          this.context.shells?.confirmDelivered(sessionId, noticed, 'pending')
          return
        }
        // 工具结果真正进了转录：html_render 的引用从这里才放开投影，后台 Shell 终态读取确认已送达模型
        if (message.role === 'toolResult') {
          this.context.onToolResultCommitted?.(sessionId, message)
          const pending = this.context.streaming.get(sessionId)?.pendingShellCalls
          const shellIds = pending?.get(message.toolCallId)
          if (pending !== undefined && shellIds !== undefined) {
            pending.delete(message.toolCallId)
            // 取消或工具钩子可能将原结果替换为错误，不能把错误回执当成已读终态。
            if (message.isError) this.context.shells?.releaseDelivery(sessionId, shellIds)
            else this.context.shells?.confirmDelivered(sessionId, shellIds)
          }
        }
        // 宿主内部消息（续写指令、子会话座与后台 Shell 宿主消息）没有可见气泡，不能覆盖上一条可见消息的来源；
        // 纯工具/思考消息没有正文节点，同理
        const run = this.context.streaming.get(sessionId)
        if (message.role === 'user' && (readInlineHostOrigin(message) !== undefined || run?.origin !== undefined)) return
        if (message.role === 'assistant' && !message.content.some((block) => block.type === 'text' && block.text !== '')) return
        if (run?.referenceInput !== undefined && run.fileContext?.userEntryId === sourceId && run.turnId !== undefined) {
          try {
            syncTranscript(session.pi.sessionManager.getSessionFile())
            this.context.attachments.submissions.confirmed(sessionId, run.turnId)
          }
          catch (error) { process.stderr.write(`[host] 引用输入待对账：${error instanceof Error ? error.message : String(error)}\n`) }
        }
        if (run?.turnId !== undefined && (message.role === 'user' || message.role === 'assistant')) {
          this.context.notify('message.source', { sessionId, turnId: run.turnId, role: message.role, sourceId })
        }
      },
      onEvent: (event) => this.context.translateEvent(session, event),
      observe: (agent) => this.context.attachInspector(agent, session),
      ...(this.context.onCompactionRetry !== undefined && {
        onCompactionRetry: (event) => this.context.onCompactionRetry!(session, event)
      }),
      ...(this.context.onContinuingTurnEnd !== undefined && {
        onContinuingTurnEnd: () => this.context.onContinuingTurnEnd!(sessionId)
      }),
      // MCP 座（4a）：server 日志落 pi 域（与 fd/rg 同目录族），写回通道见 store
      mcp: {
        snapshot: mcpSnapshot,
        logPath: join(this.context.hostRoot, PI_AGENT_DIR_NAME, 'mcp.log'),
        updateConfig: (entry, patch) => this.context.mcpConfig.applyPatch(entry, patch)
      }
    })

    // 仅对历史上仅带自定义镜像条目（尚缺内嵌 cogentHostOrigin）的条目按精确 entry.id 在内存中补齐内嵌标识，
    // 让后续 context 钩子克隆直接读取单一真源 cogentHostOrigin，完全无需按 (timestamp, text) 键猜测。
    const existingEntries = pi.sessionManager.getEntries()
    const restoredOriginsByEntryId = new Map<string, InlineHostOrigin>()
    for (const entry of existingEntries) {
      if (entry.type !== 'custom') continue
      const parsed = parseCustomHostOriginEntry(entry.customType, entry.data)
      if (parsed !== undefined) restoredOriginsByEntryId.set(parsed.userEntryId, parsed.origin)
    }
    if (restoredOriginsByEntryId.size > 0) {
      for (const entry of existingEntries) {
        if (entry.type !== 'message' || entry.message.role !== 'user') continue
        if (readInlineHostOrigin(entry.message) !== undefined) continue
        const origin = restoredOriginsByEntryId.get(entry.id)
        if (origin !== undefined) stampInlineHostOrigin(entry.message, origin)
      }
    }

    // 删除/退出会使等待装配的owner失效，旧转录也不能在这里被重新导入；
    // ensurePiSession的唯一接收点会dispose此实例。
    if (this.context.sessions.get(sessionId) !== session) return pi

    return pi
  }
}
