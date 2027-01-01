/**
 * PiSdkKernel 装配工厂（决定 25）—— 把 pi coding-agent 的
 * createAgentSession 装配为 Cogent 会话内核（南缝唯一实现）。
 *
 * 装配纪律（对照 tmp 探针实证 + reference/pi 行号）：
 * - 会话 id：SessionManager.create(cwd, dir, {id}) 显式指定 —— pi 会话 id =
 *   Cogent 会话 id（uuid 兼容官方校验），恢复走 findById → open；
 * - 持久化：pi JSONL 是转录真源（message_end 时逐条追加），Cogent 侧只存
 *   会话域 summary（置顶/归档/项目绑定是 Cogent 的私域，pi 不知情）；
 * - 凭据：ModelRuntime 全内存（空 CredentialStore 底层 + setRuntimeApiKey，
 *   由 index.ts 的凭据 sink 注入），绝不读写 ~/.pi 的 auth.json —— Cogent 的
 *   key 持久层在壳侧 safeStorage；
 * - 系统提示词：systemPromptOverride 整体注入 Cogent 自拼提示词；pi 在其后
 *   自动追加 <cwd> 环境段（探针实证，重复声明无害，已对账去重）；
 * - 审批：直接调用包裹 agent.beforeToolCall，保留 core 的每次调用 signal；
 *   嵌套调用绕过该公开入口，另由具名扩展按 parentToolCallId 处理。
 *   两条入口共用 ApprovalBridge，原 pi 验证/事件管线不被替换；
 * - 压缩：pi 内置（settings 默认 reserve 16384 / keep 20000，含溢出恢复与
 *   provider 自动重试，全部发生在 prompt() Promise 生命周期内）；Cogent 侧
 *   只做小窗自适应（见 factory 尾部的 settings 链式包裹）。
 * - 子会话分支（子会话座，docs/模块/子会话座.md）：opts.child 给定时，转录目录、
 *   设置、上下文文件与工具面都取调用方备好的父会话快照（见 PiChildOptions）——
 *   装配材料由 session/child-bridge.ts 解析，这里只负责按分支装配。
 */
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import {
  compact,
  createAgentSession,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  SessionManager as PiSessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionAPI,
  type LoadedMcpConfig,
  type McpServerEntry,
  type ModelChangeEntry,
  type ModelRuntime,
  type SessionEntry,
  type ToolDefinition
} from '@earendil-works/pi-coding-agent'
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core'
import { createCogentHooks, wrapApprovalChain, wrapRequestCancellation } from '../runtime/hook-seat'
import {
  adaptCompactionToWindow,
  buildCompactionInstructions,
  buildShadowSessionAssetsSection,
  computeL1PruneTrigger,
  estimateEffectiveContextTokens,
  planContextGovernance
} from '../runtime/compaction'
import { isMcpResultTool, spillMcpStructuredResult, spillMcpToolResult } from '../runtime/tool-spill'
import { WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '../runtime/web/types'
import { canonicalRealpath } from '../../node/local-path'
import { DELEGATION_TOOLS } from '../runtime/subagents/types'
import type { McpSettingsPatch } from '../runtime/mcp/config'
import { COGENT_TOOL_NAMES, MCP_TOOL_ALLOWLIST } from '../runtime/tool-meta'
import { createCogentBashTool, type BackgroundBashPort } from '../runtime/bash-execution'
import { SHELL_TOOLS } from '../runtime/shells/tools'
import { createCogentEditTool } from '../runtime/edit-execution'
import type { McpAppsOwner } from '../runtime/mcp/apps-owner'
import { createCogentMcpExtension } from './cogent-mcp-extension'
import type { McpRuntimeManager } from '../runtime/mcp/runtime'
import type { FileContext, FileReference } from '../../shared/files'
import { HTML_RENDER_TOOL_NAME, readInlineHostOrigin, REFERENCE_ENTRY, type SessionSelection } from '../../protocol'
import { toolFileReferences } from '../runtime/files/paths'
import { buildPreviewHistoryFromBranch, type OfficePreviewEvent } from '../runtime/office/candidates/preview-history'
import { installRequestMediaSeat, type RequestMediaSeatOptions } from '../runtime/attachments/request-media-seat'

import { PI_AGENT_DIR_NAME, piSessionDir, type AgentInput, type AttachmentInput, type SkillInput, type SubagentOriginInput } from './transcript'
export { readPiTranscript, PI_AGENT_DIR_NAME } from './transcript'
export type { AgentInput, AttachmentMessage, CompactionBarSource, SkillInput } from './transcript'

/**
 * 审批桥：判定与挂起语义住在 session.ts（mode 活值/规则表/北向请求都在那）。
 * 放行返回 { block: false }；block 时 reason 进 pi 的 error tool result
 * （模型可见）。ask 场景内部发 approval.request 并挂起 —— async 未返回前
 * 工具不执行（agent-loop 的 await 钩子）；signal abort 时桥方负责 resolve
 * （block '已中止'），否则中止后 Promise 永悬、run 永不结束。
 */
export type { ApprovalBridge, ApprovalDecision, ApprovedEditTarget } from './approval-bridge'
import type { ApprovalBridge, ApprovedEditTarget } from './approval-bridge'

/**
 * 子会话的装配材料（子会话座）。每一项都是父会话在子会话创建时刻的快照：
 * 子会话不重读设置、不自行发现扩展，工具面也只能是父工具面的子集。
 */
export interface PiChildOptions {
  /** 子转录目录：<hostRoot>/pi/subagents/<父会话 id>。与 pi/sessions 分开，不进会话列表、搜索与标题生成 */
  sessionDir: string
  parentSessionId: string
  /** 父转录文件：写进 pi 会话头的 parentSession（血缘）；分叉时是源文件。父会话还没有转录文件时缺省 */
  parentTranscript?: string
  /** 从父转录分叉：新建子转录并以该条目为叶子（父转录的已完成回合前缀，切点由调用方算好） */
  forkFromEntryId?: string
  /** 父会话设置快照（SettingsManager.getSettings() 的产物）；装进内存设置，不读盘 */
  settings: ReturnType<SettingsManager['getSettings']>
  /** 工具面：子会话可用的工具名，显式白名单（空数组 = 不给工具） */
  toolNames: string[]
  /** 在白名单之后整体剔除的工具名模式（如 mcp__*：白名单没点名 MCP 时不留 tool_search 的后门） */
  excludeTools: string[]
  model: Model<Api>
  thinkingLevel: ThinkingLevel
}

export interface PiSessionOptions {
  selection?: SessionSelection
  requestMedia?: RequestMediaSeatOptions
  onContextGovernance?: (metrics: { foldedImages: number; savedImageBytes: number; rewrittenPrefix: boolean; planningMs: number; contextTokensBefore: number; contextTokensAfter: number; estimateSource: 'provider_usage' | 'projected_heuristic'; visionTokensUncertain: boolean }) => void
  /** appendMessage 返回后才有真实条目 id；公开 message_end 尚早于持久化。 */
  onMessageCommitted?: (message: AgentMessage, entryId: string) => void
  onBeforeUserEntry?: (message: Extract<AgentMessage, { role: 'user' }>) => void
  /** message 是刚落盘的用户消息本体：调用方据正文区分宿主内部消息与用户输入。 */
  onUserEntry?: (entryId: string, cwd: string, message: Extract<AgentMessage, { role: 'user' }>) => {
    attachment?: Omit<AttachmentInput, 'userEntryId'>
    referenceInput?: Omit<import('./transcript').ReferenceTranscriptInput, 'userEntryId'>
    skillInput?: Omit<SkillInput, 'userEntryId'>
    mcpInput?: {
      version: 1
      text: string
      resources?: Array<{ server: string; uri: string }>
      prompts?: Array<{ server: string; name: string; arguments?: Record<string, string> }>
    }
    /** 键入式点名（/agent:<类型> <任务>）的原文：随首条用户条目落盘，历史回读时气泡显示它而不是改写后的指令 */
    agentInput?: Omit<AgentInput, 'userEntryId'>
    fileContext?: FileContext
    /** 子会话座的宿主消息起的合成回合：跟随本条用户条目的来源标注（transcript.ts 的 SubagentOriginInput） */
    subagentOrigin?: Omit<SubagentOriginInput, 'userEntryId'>
    /** 后台 Shell 合成回合的宿主消息来源标注（transcript.ts 的 ShellOriginInput） */
    shellOrigin?: Omit<import('./transcript').ShellOriginInput, 'userEntryId'>
  } | undefined
  onFileReferences?: (callId: string, refs: FileReference[]) => void
  /** 本次工作主根（工具、配置和项目发现）；转录目录由独立锚点决定。 */
  cwd: string
  /** 转录原目录独立于本次 cwd，换工作区仍打开同一文件，不改写旧 header。 */
  transcriptCwd?: string
  /** Cogent Host 根（pi 域 = <hostRoot>/pi） */
  hostRoot: string
  /** Cogent 会话 id = pi 会话 id */
  sessionId: string
  /** MCP 连接归 Host 单例；项目身份用于独立信任检查。 */
  projectId?: string
  mcpRuntime?: McpRuntimeManager
  modelRuntime: ModelRuntime
  /** Cogent 自拼系统提示词（buildSystemPrompt 的产物，本 pi 实例生命周期内不变） */
  systemPrompt: string
  /**
   * 自定义系统提示段：每轮运行前（before_agent_start）活算的 段名→内容 表。
   * 值 null = 撤段（pi 段表 Record<string,string> 无 null，删除靠期望侧不出现
   * 该键 —— diff 对转录回放的旧段产出补丁撤下，空墓碑语义）。返回 undefined
   * = 本会话无段（不碰 sections）。pi 对 sections 做「变更才追加 patch、回放
   * 按名替换」（append-only 树安全，切换不堆积）—— 活算 + diff = 回合边界
   * 热刷新（权限通告 / 技能清单 / 任务清单 / 已批准计划 共用此机制）。
   */
  sections?: (sessionAssetsSection: string | null) => Record<string, string | null>
  /** 读取当前实时有效权限/计划状态，供回合内切换时 append-only 覆盖早先系统段。 */
  permissionState?: () => import('../runtime/prompts/sections').EffectivePermissionState
  /** 按附件 id 解析仍在的原件路径；压缩后的资产索引据此补 path，缺失返回 undefined。 */
  attachmentPath?: (id: string) => string | undefined
  /** before_agent_start 段注入完成后的完整系统提示词观测回调。 */
  onSystemPromptRendered?: (systemPrompt: string) => void
  /** M0a：压缩摘要重试与自定义路径失败回落观测回调（不改变请求次数或策略）。 */
  onCompactionRetry?: (event: import('../runtime/resilience/retry-state').CompactionRetryCallbackEvent) => void
  /**
   * 交互座（4c）：Host 特有工具（todo_write / ask_user / submit_plan…）。
   * pi 的 customTools 配置期注入（agent-session.ts:276）—— 名称自动并入
   * tools 白名单（customTools 同样过 _isAllowedTool 过滤，:3679，不列名 =
   * 注册不激活）。缺省 = 无自定义工具。
   */
  customTools?: ToolDefinition[]
  /**
   * 内联扩展装配后把 pi ExtensionAPI 交给调用方（插件座 §5.4/§6.2）：MCP Apps 页面工具与办公三工具
   * 由 SessionManager 在握手 / 技能加载后延迟 registerTool（allowlist 已放行，pi 立即激活）。
   */
  onExtensionApi?: (pi: ExtensionAPI) => void
  /** MCP Apps 宿主（模型发起的服务工具结果按 _meta.ui.resourceUri 路由到活面板） */
  mcpApps?: McpAppsOwner
  settleOutput?: (callId: string, successful: boolean) => Promise<import('@earendil-works/pi-agent-core').AfterToolCallResult | undefined>
  /** HTML 可视化只在完整扩展链最终确认后发布：返回值替换工具结果，引用随它进入转录（转录提交后才投影）。 */
  settleHtmlRender?: (callId: string, successful: boolean, signal: AbortSignal | undefined) => Promise<import('../runtime/html-render/service').HtmlRenderSettlement | undefined>
  /** Office 候选只在完整扩展链最终确认后记录送图/审阅；不从 execute 提前认领。 */
  settleOfficeTool?: (callId: string, name: string, successful: boolean, content: import('@earendil-works/pi-agent-core').AgentToolResult['content'], normalization?: { autoResizeImages: boolean; resizeOptions?: import('@earendil-works/pi-ai').ModelImageResizeOptions }) => Promise<void | OfficePreviewEvent[]>
  outputReminder?: () => Promise<string | undefined>
  /** M1a：在下一次逻辑请求前取出待注入的隐藏循环软提醒文本（不落盘、不生成用户气泡）。 */
  loopReminder?: () => string | undefined
  /** M1b：自动压缩硬熔断端口（早于鉴权/摘要拦截快速回填与已熔断态，并在外层阻止下一请求）。 */
  compactionGuardrail?: {
    beforeAutoCompaction: () => import('../runtime/session/guardrails').CompactionTripState | undefined
    tripped: () => import('../runtime/session/guardrails').CompactionTripState | undefined
  }
  browserToolsAvailable?: () => readonly string[]
  projectWorkspaceContext?: (messages: AgentMessage[]) => AgentMessage[]
  approval: ApprovalBridge
  /**
   * 工具批次完成且回合确定继续下一次模型请求（或扩展显式要求 continue）时回调；
   * 纯文本回复收尾、中止与整批 terminate 终止前不触发。
   */
  onContinuingTurnEnd?: () => Promise<void> | void
  /** AgentSessionEvent 出口（session.ts 的转译入口；不关心的会话层事件自然落 default） */
  onEvent: (event: AgentSessionEvent) => void
  /** 观测钩装配（inspector 的惰性解析由调用方闭包）—— 链式包裹，见函数体注释 */
  observe: (agent: Agent) => void
  /**
   * MCP 座（阶段 4a）：装配时定格的合并快照（快照语义 —— 会话创建时定格，
   * 之后改配置不影响在跑会话）+ server 日志路径 + `/mcp` 设置写回通道
   * （headless 不可达，保留 createMcpExtension 契约完整）。
   * 缺省 = 不装 MCP 扩展（零配置会话不付连接管理成本）。
   */
  mcp?: {
    snapshot: LoadedMcpConfig
    logPath: string
    updateConfig: (entry: McpServerEntry, patch: McpSettingsPatch) => void
  }
  /** 是否允许主会话后续动态注册委派工具（仅在挂载子会话座时放行白名单，初始禁用时不预注册 schema） */
  allowDelegationTools?: boolean
  /** 仅受信桌面主会话装配：允许 bash 的 run_in_background 分支；子会话必须缺省。 */
  backgroundBash?: BackgroundBashPort
  /** 是否允许主会话后续动态注册/切换后台 Shell 工具（仅在 M1 试用开关开启时放行白名单）。 */
  allowBackgroundShellTools?: boolean
  /** 是否允许主会话按调用主体动态注册/启停原生联网工具（web_fetch / web_search）。 */
  allowWebTools?: boolean
  /** 子会话分支（子会话座）。缺省 = 主会话装配；给定时按 PiChildOptions 的快照装配 */
  child?: PiChildOptions
}

/** 新建子会话的 pi 会话树：普通新建带血缘；分叉则复制父转录后把叶子移回调用方给的切点 */
function createChildSessionManager(child: PiChildOptions, cwd: string, sessionDir: string, sessionId: string): PiSessionManager {
  if (child.forkFromEntryId === undefined) {
    return PiSessionManager.create(cwd, sessionDir, { id: sessionId, ...(child.parentTranscript !== undefined && { parentSession: child.parentTranscript }) })
  }
  if (child.parentTranscript === undefined) throw new Error('子会话分叉需要父会话的转录文件')
  const forked = PiSessionManager.forkFrom(child.parentTranscript, cwd, sessionDir, { id: sessionId })
  forked.branch(child.forkFromEntryId)
  return forked
}

/**
 * 转录分支上最后一次模型选择（最后一条 model_change）。pi 装配时自己也这样还原
 * （core/sdk.ts:219-232 的 getBranchSelection，未从包导出），但只在调用方不显式传模型时才做
 */
function lastModelSelection(branch: readonly SessionEntry[]): ModelChangeEntry | undefined {
  return branch.findLast((entry): entry is ModelChangeEntry => entry.type === 'model_change')
}

/** 装配一个 Cogent 会话的 pi 内核。createdNew = 新建会话树（false = 恢复已有 JSONL） */
export async function createPiSession(opts: PiSessionOptions): Promise<{
  session: AgentSession
  piSessionManager: PiSessionManager
  createdNew: boolean
}> {
  const agentDir = join(opts.hostRoot, PI_AGENT_DIR_NAME)
  const transcriptCwd = opts.transcriptCwd ?? opts.cwd
  const child = opts.child
  // MCP 结果溢出文件的归属会话：子会话的溢出文件落在父会话名下——读取授权与保留都随父会话
  const artifactSessionId = child?.parentSessionId ?? opts.sessionId

  // pi 会话定位：先找旧（本 Cogent 会话已落过 pi JSONL），没有则新建（id 对齐）。
  // 子会话同理：已有转录就续聊回放，分叉只发生在第一次新建
  const sessionDir = child?.sessionDir ?? piSessionDir(transcriptCwd, agentDir)
  const existingFile = PiSessionManager.findById(transcriptCwd, opts.sessionId, sessionDir)
  const createdNew = existingFile === undefined
  const piSessionManager = existingFile !== undefined
    ? PiSessionManager.open(existingFile, sessionDir)
    : child !== undefined
      ? createChildSessionManager(child, transcriptCwd, sessionDir, opts.sessionId)
      : PiSessionManager.create(transcriptCwd, sessionDir, { id: opts.sessionId })

  const appendMessage = piSessionManager.appendMessage.bind(piSessionManager)
  piSessionManager.appendMessage = (message) => {
    if (message.role === 'user') opts.onBeforeUserEntry?.(message)
    const id = appendMessage(message)
    if (message.role === 'user') {
      const input = opts.onUserEntry?.(id, opts.cwd, message)
      if (input?.attachment !== undefined) piSessionManager.appendCustomEntry('cogent.attachment-input.v1', { ...input.attachment, userEntryId: id })
      if (input?.referenceInput !== undefined) piSessionManager.appendCustomEntry(REFERENCE_ENTRY, { ...input.referenceInput, userEntryId: id })
      if (input?.skillInput !== undefined) piSessionManager.appendCustomEntry('cogent.skill-input.v1', { ...input.skillInput, userEntryId: id })
      if (input?.mcpInput !== undefined) piSessionManager.appendCustomEntry('cogent.mcp-input.v1', { ...input.mcpInput, userEntryId: id })
      if (input?.agentInput !== undefined) piSessionManager.appendCustomEntry('cogent.agent-input.v1', { ...input.agentInput, userEntryId: id })
      if (input?.fileContext !== undefined) piSessionManager.appendCustomEntry('cogent.file-context.v1', input.fileContext)
      if (input?.subagentOrigin !== undefined) {
        const hasInlineOrigin = readInlineHostOrigin(message)?.kind === 'subagent'
        try {
          piSessionManager.appendCustomEntry('cogent.subagent-origin.v1', { ...input.subagentOrigin, userEntryId: id })
        } catch (error) {
          if (!hasInlineOrigin) throw error
          process.stderr.write(`[host] 子会话来源镜像条目写入失败（已随正文落盘，entry=${id}）：${String(error)}\n`)
        }
      }
      if (input?.shellOrigin !== undefined) {
        const hasInlineOrigin = readInlineHostOrigin(message)?.kind === 'shell'
        try {
          piSessionManager.appendCustomEntry('cogent.shell-origin.v1', { ...input.shellOrigin, userEntryId: id })
        } catch (error) {
          // 结构化来源已随正文原子落盘时，镜像条目写入失败不应中断确认导致重试双投。
          if (!hasInlineOrigin) throw error
          process.stderr.write(`[host] 后台 Shell 来源镜像条目写入失败（已随正文落盘，entry=${id}）：${String(error)}\n`)
        }
      }
    }
    opts.onMessageCommitted?.(message, id)
    return id
  }
  const editTargets = new Map<string, ApprovedEditTarget>()
  const boundApproval: ApprovalBridge = {
    decide: async (toolName, toolCallId, args, signal) => {
      editTargets.delete(toolCallId)
      const verdict = await opts.approval.decide(toolName, toolCallId, args, signal)
      if (!verdict.block && verdict.editTarget !== undefined) editTargets.set(toolCallId, verdict.editTarget)
      return verdict
    }
  }
  // 扩展结果事件覆盖直接和嵌套工具；只记录成功且有明确路径的操作，不碰摘要文本。
  // 排除 Host 内部 tool-outputs/v1 转存目录，防止模型 read 网页/MCP 转存文件时向用户暴露内部文件链接。
  const toolOutputsRoot = resolve(opts.hostRoot, 'tool-outputs', 'v1')
  const toolOutputsRealRoot = canonicalRealpath(toolOutputsRoot)
  const isInternalToolOutputPath = (targetPath: string): boolean => {
    const candidates = [resolve(targetPath), canonicalRealpath(targetPath)]
    const roots = [toolOutputsRoot, toolOutputsRealRoot]
    for (const candidate of candidates) {
      for (const root of roots) {
        const rel = relative(root, candidate)
        if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true
      }
    }
    return false
  }
  const fileHooks: import('@earendil-works/pi-coding-agent').InlineExtension = {
    name: 'cogent-file-references', factory: (pi) => {
      pi.on('tool_result', (event, ctx) => {
        if (event.isError) return
        const branch = piSessionManager.getBranch()
        const last = branch.findLast((entry) => entry.type === 'custom' && entry.customType === 'cogent.file-context.v1')
        if (last?.type !== 'custom') return
        const context = { ...(last.data as FileContext), cwd: ctx.cwd }
        const boundEdit = event.toolName === 'edit' ? editTargets.get(event.toolCallId) : undefined
        const rawRefs = boundEdit !== undefined
          ? [{ path: boundEdit.candidate, turnId: context.turnId }]
          : toolFileReferences(event.toolName, event.input, context)
        const refs = rawRefs.filter((ref) => !isInternalToolOutputPath(ref.path))
        if (refs.length === 0) return
        piSessionManager.appendCustomEntry('cogent.file-refs.v1', { callId: event.toolCallId, refs })
        opts.onFileReferences?.(event.toolCallId, refs)
      })
    }
  }

  // 压缩参数小窗自适应：pi 的 reserve/keep 固定默认对小窗模型
  // （ctx ≤ keep）会「触发即无可压缩」。链式包裹 getCompactionSettings 按
  // 活模型的 contextWindow 收敛（公式见 adaptCompactionToWindow；标准窗
  // 零变化）。同一实例传 loader 与 session（此前 sdk 会自建第二个实例，
  // 补丁只挂在我们这份上——现在统一单实例，顺带消灭双份）。
  // 子会话装父会话设置的内存快照：与父会话同一份压缩、重试与请求参数，且不读盘
  const settingsManager = child === undefined ? SettingsManager.create(opts.cwd, agentDir) : SettingsManager.inMemory(child.settings)
  const innerCompactionSettings = settingsManager.getCompactionSettings.bind(settingsManager)
  settingsManager.getCompactionSettings = (model) => {
    const resolved = innerCompactionSettings(model)
    if (model === undefined) return resolved
    const window = opts.modelRuntime.getModel(model.provider, model.id)?.contextWindow
    return window === undefined ? resolved : adaptCompactionToWindow(resolved, window)
  }

  // MCP 扩展装配材料（缺省 = 不装）：const 捕获让闭包内的窄化稳定
  const mcp = opts.mcp
  // 闭包持有创建完成的 AgentSession，供压力检查（L1 裁剪）与压缩前钩子读取活动模型。
  const sessionRef: { current?: AgentSession } = {}
  const runPressureCheck = (): void => {
    const activeModel = sessionRef.current?.model
    if (activeModel === undefined || activeModel.contextWindow <= 0) return
    const settings = settingsManager.getCompactionSettings(activeModel)
    if (!settings.enabled) return
    const l1Trigger = computeL1PruneTrigger(activeModel.contextWindow, settings.reserveTokens)
    if (l1Trigger <= 0) return
    const started = performance.now(), projection = piSessionManager.buildSessionProjection()
    const estimate = estimateEffectiveContextTokens(projection, piSessionManager.getBranch(), activeModel)
    const currentTokens = estimate.tokens
    const foldImages = process.env.COGENT_OFFICE_PREVIEW_FOLD === '1'
    if (currentTokens < l1Trigger && !foldImages) return
    const replacements = foldImages ? buildPreviewHistoryFromBranch(opts.sessionId, piSessionManager.getBranch(), [], message => process.stderr.write(`[host] 办公预览来源：${message}\n`)).replacements(opts.sessionId) : []
    const plan = planContextGovernance(projection, replacements, { pruneText: currentTokens >= l1Trigger, foldImages })
    for (const edit of plan.edits) {
      piSessionManager.appendContextEdit(edit.targetId, { content: edit.content })
    }
    if (plan.edits.length > 0) opts.onContextGovernance?.({ foldedImages: plan.foldedImages, savedImageBytes: plan.savedImageBytes,
      rewrittenPrefix: plan.rewrittenPrefix, planningMs: performance.now() - started, contextTokensBefore: currentTokens,
      contextTokensAfter: estimateEffectiveContextTokens(piSessionManager.buildSessionProjection(), piSessionManager.getBranch(), activeModel).tokens,
      estimateSource: estimate.source, visionTokensUncertain: estimate.visionTokensUncertain })
  }
  const resourceLoader = new DefaultResourceLoader({
    cwd: opts.cwd,
    agentDir,
    settingsManager,
    systemPromptOverride: () => opts.systemPrompt,
    // 技能座（4b）：pi 静态技能面全关 —— 不扫 .pi 发现域（noSkills，本就
    // 与 .cogent 域不重叠），空 skillsOverride 整体替换发现结果（扩展动态
    // 技能路径由此不可达 = Pi-meme freezeResourceLoader 同效守门）。技能
    // 可见面走 before_agent_start 的 skills 段（见下）
    noSkills: true,
    skillsOverride: () => ({ skills: [], diagnostics: [] }),
    // 规则文件全关（主会话与子会话均由 prompts/system.ts 从绑定根单源解析并包裹进
    // <workspace_instructions>，不再让 pi 沿 cwd 祖先链 / agentDir 扫描 <project_context>）
    noContextFiles: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    // 权限模式通告：每轮按活 mode 设 cogent_permission section
    // （四档全设正向文案）。pi 对 sections 的 diff 保证树内只留净变更史
    ...(child === undefined
      ? {}
      : {
          // 子会话：pi 原生的扩展、提示模板与主题发现全关（noExtensions 只过滤发现路径，
          // 不影响下面显式传入的 extensionFactories，resource-loader.ts:609-615）
          noExtensions: true,
          noPromptTemplates: true,
          noThemes: true
        }),
    extensionFactories: [
      // MCP 座（4a）：pi 官方工厂 + Host 配置注入（决定 27 不造轮子）。loadConfig
      // 返回装配期快照（Pi-meme 快照语义）；MCP 工具经 pi 工具管线注册
      // （"Every call runs through pi's tool pipeline" —— mcp/index.ts:20-21），
      // 因此下方链式包裹的 beforeToolCall 审批对 mcp__* 同样生效，零新增链路。
      // 连接后台跑；direct 工具的 server 首请求最多等 startupWaitMs（默认 10s）。
      // 子会话座：子会话的 MCP 扩展挂父会话 id——连接归 Host 连接池，会话级规则、
      // elicitation 与结果路由都落在父会话上，子会话不自行连接或重连
      ...(opts.mcpRuntime !== undefined
        ? [createCogentMcpExtension({ runtime: opts.mcpRuntime, cwd: opts.cwd, projectId: opts.projectId, sessionId: child?.parentSessionId ?? opts.sessionId, ...(opts.mcpApps !== undefined && { mcpApps: opts.mcpApps }) }), createToolSearchExtension()]
        : mcp !== undefined
        ? [
            createMcpExtension({
              loadConfig: () => mcp.snapshot,
              logPath: mcp.logPath,
              updateConfig: mcp.updateConfig
            })
          ]
        : []),
      // 钩子座（4d）：段注入（before_agent_start）、L1 压力裁剪与 L2 中文黑盒压缩委托
      // 内联扩展：仅捕获 ExtensionAPI 供延迟工具注册（不注册任何工具、不挂事件）
      ...(opts.onExtensionApi !== undefined ? [(pi: ExtensionAPI) => { opts.onExtensionApi!(pi) }] : []),
      createCogentHooks({
        sections:
          opts.sections !== undefined
            ? () => opts.sections!(buildShadowSessionAssetsSection(piSessionManager.getBranch(), opts.attachmentPath))
            : undefined,
        permissionState: opts.permissionState,
        onSystemPromptRendered: opts.onSystemPromptRendered,
        nestedApproval: boundApproval,
        browserToolsAvailable: opts.browserToolsAvailable,
        onPressureCheck: runPressureCheck,
        beforeCompact: async (event) => {
          if (event.reason !== 'manual') {
            const tripped = opts.compactionGuardrail?.beforeAutoCompaction()
            if (tripped !== undefined) {
              void sessionRef.current?.abort().catch(() => {})
              return { cancel: true }
            }
          }
          const activeModel = sessionRef.current?.model
          if (activeModel === undefined) return undefined
          const authResult = await opts.modelRuntime.getAuth(activeModel, { signal: event.signal })
          if (authResult === undefined) return undefined
          const requestModel =
            authResult.auth.baseUrl !== undefined ? { ...activeModel, baseUrl: authResult.auth.baseUrl } : activeModel
          const rawHeaders = authResult.auth.headers
          const headers =
            rawHeaders !== undefined
              ? Object.fromEntries(
                  Object.entries(rawHeaders).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
                )
              : undefined
          const mergedInstructions = buildCompactionInstructions(event.customInstructions)
          try {
            const compaction = await compact(
              event.preparation,
              requestModel,
              authResult.auth.apiKey,
              headers,
              mergedInstructions,
              event.signal,
              sessionRef.current?.thinkingLevel,
              sessionRef.current?.agent.streamFunction,
              authResult.env,
              settingsManager.getRetrySettings(),
              opts.onCompactionRetry === undefined
                ? undefined
                : {
                    onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
                      opts.onCompactionRetry?.({ phase: 'scheduled', reason: event.reason, attempt, maxAttempts, delayMs, errorMessage })
                    },
                    onRetryAttemptStart: () => {
                      opts.onCompactionRetry?.({ phase: 'attemptStart', reason: event.reason })
                    },
                    onRetryFinished: (success, attempt, finalError) => {
                      opts.onCompactionRetry?.({ phase: 'finished', reason: event.reason, success, attempt, errorMessage: finalError })
                    }
                  },
              // 第 12 参 sessionId 必须保持 undefined，让 pi 生成独立路由 ID，避免与对话会话混流。
              undefined
            )
            return { compaction }
          } catch (error) {
            // pi 扩展运行器吞异常后会继续回落默认压缩；这里只留同一操作回退观测后原样重抛。
            opts.onCompactionRetry?.({
              phase: 'finished',
              reason: event.reason,
              fallback: true,
              errorMessage: error instanceof Error ? error.message : String(error)
            })
            throw error
          }
        },
        ...((opts.outputReminder !== undefined || opts.loopReminder !== undefined || opts.projectWorkspaceContext !== undefined) && {
          context: async (messages) => {
            const reminder = await opts.outputReminder?.()
            const loopHint = opts.loopReminder?.()
            const projected = opts.projectWorkspaceContext?.(messages) ?? messages
            const extras: AgentMessage[] = []
            const now = Date.now()
            if (reminder !== undefined) {
              extras.push({ role: 'custom', customType: 'cogent-output-reminder', content: reminder, display: false, timestamp: now })
            }
            if (loopHint !== undefined) {
              extras.push({ role: 'custom', customType: 'cogent-loop-reminder', content: loopHint, display: false, timestamp: now })
            }
            return extras.length === 0 ? projected : [...projected, ...extras]
          }
        })
      }),
      fileHooks
    ]
  })
  await resourceLoader.reload()

  // 主会话的装配模型：有历史时沿用转录里最后一次模型选择，没有（新会话，或选过的模型已不在目录里）才用缺省。
  // 显式传模型会让 pi 跳过它自己的还原（sdk.ts:214-250）——Host 重启后还没经过用户回合的会话要起子会话
  // 或合成回合（都不带模型参数），用的必须是这个会话上次的模型，不能是工厂缺省
  const saved = child === undefined && !createdNew ? lastModelSelection(piSessionManager.getBranch()) : undefined
  const selected = opts.selection?.model
  const model = selected !== undefined
    ? opts.modelRuntime.getModel(selected.provider, selected.id)
    : (saved !== undefined ? opts.modelRuntime.getModel(saved.provider, saved.modelId) : undefined)
      ?? opts.modelRuntime.getModel('anthropic', 'claude-sonnet-4-6')
  if (selected !== undefined && model === undefined) throw new Error(`模型不存在或已禁用：${selected.provider}/${selected.id}`)
  const { session } = await createAgentSession({
    cwd: opts.cwd,
    agentDir,
    modelRuntime: opts.modelRuntime,
    sessionManager: piSessionManager,
    resourceLoader,
    settingsManager,
    ...(child === undefined
      ? { ...(model !== undefined && { model }), thinkingLevel: opts.selection?.thinkingLevel ?? 'off' as const }
      // 子会话：模型与思考档继承父会话当前选择（或定义指定）
      : { model: child.model, thinkingLevel: child.thinkingLevel }),
    // 工具集：pi 内置 8 选 7，shell 全平台统一 Bash（见
    // tool-meta.ts 的 COGENT_TOOL_NAMES）。显式 allowlist 替换 pi 默认
    // （read/bash/edit/write）—— Cogent 的只读三件（grep/find/ls）也进集；
    // MCP 工具另按 MCP_TOOL_ALLOWLIST 放行（tools 列表会过滤扩展工具，
    // 不列名则 direct 档 mcp__ 工具注册但不声明给模型，见 tool-meta 注释）。
    // 交互座（4c）：customTools 的名称并入白名单（customTools 同样过
    // _isAllowedTool 过滤，不列名 = 注册不激活）
    // 启用后台 Shell 试用开关的主会话中，bash 改为通过 ExtensionAPI.registerTool 注册（避免 _customTools 覆盖
    // 同名工具，使桌面/HTTP 回合可动态切换是否暴露 run_in_background 参数）。关闭时与子会话维持原 customTools。
    customTools: [
      ...(child === undefined && opts.allowBackgroundShellTools === true ? [] : [createCogentBashTool(opts.cwd)]),
      createCogentEditTool(opts.cwd, editTargets),
      ...(opts.customTools ?? [])
    ],
    ...(child === undefined
      ? { tools: [...new Set([...COGENT_TOOL_NAMES, ...MCP_TOOL_ALLOWLIST, ...(opts.allowDelegationTools === true ? DELEGATION_TOOLS : []), ...(opts.allowBackgroundShellTools === true ? SHELL_TOOLS : []), ...(opts.allowWebTools === true ? [WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME] : []), ...(opts.customTools?.map((t) => t.name) ?? [])])] }
      // 子会话：工具面是调用方算好的显式名单，之后按 excludeTools 整体剔除
      : { tools: child.toolNames, excludeTools: child.excludeTools })
  })
  sessionRef.current = session
  // pi 的 steer 队列在 Cogent 里只走宿主与智能体的消息（子会话座的结算合流、给在跑的子会话的投递），
  // 没有交互式插话。pi 缺省 one-at-a-time（agent.ts:255）：每个步边界只送一条，父会话忙时几条结算
  // 要分几步才送完，每步多一次模型往返。设为 all = 下一步模型请求前把队列里的全部合流
  // （zcode a4b444514 core/runtime/methods/runtime-command-active-loop.ts:22-91 同则：排队的通知一次排空）。
  // 只设在 agent 上、不写设置：这是 Cogent 的固定策略；Host 不调 session.reload()，不会被设置同步覆盖
  session.agent.steeringMode = 'all'
  const disposeWithCleanup = session.dispose.bind(session)
  session.dispose = () => { editTargets.clear(); disposeWithCleanup() }
  if (opts.mcpRuntime !== undefined) {
    const releaseMcpScope = opts.mcpRuntime.retainScope({ cwd: opts.cwd, projectId: opts.projectId })
    const dispose = session.dispose.bind(session)
    session.dispose = () => { releaseMcpScope(); dispose() }
  }

  // 扩展生命周期绑定（SDK 消费者必做的一步，Pi-meme session.ts:917 同款）：
  // CLI 各 mode（print/interactive/rpc-mode）在 createAgentSession 后调
  // bindExtensions —— 它向扩展发 session_start（MCP 扩展在此装载配置并
  // 启动连接）并应用 UI/命令绑定。不调它则挂 session_start 的扩展全部
  // 不初始化（4a-1 实测：MCP 工具零装载且无任何诊断）。mode 'rpc' = 无
  // TUI 宿主；uiContext 缺省 = 扩展的 ui.notify 等走 headless 空实现。
  // 已知边界：pi 的 dispose() 不发 session_shutdown —— MCP 连接/子进程
  // 活到 Host 进程退出（与 pi print-mode 同语义，session 删除不回收）。
  try { await session.bindExtensions({ mode: 'rpc' }) }
  catch (error) { session.dispose(); throw error }

  // 直接调用保留 core signal，嵌套调用另走上面的官方事件；共用审批桥且不重复询问。
  session.agent.beforeToolCall = wrapApprovalChain(session.agent.beforeToolCall, boundApproval)
  const afterToolCall = session.agent.afterToolCall
  session.agent.afterToolCall = async (context, signal) => {
    let result: import('@earendil-works/pi-agent-core').AfterToolCallResult | undefined
    try {
      try { result = await afterToolCall?.(context, signal) }
      catch (error) {
        if (context.toolCall.name === 'report_outputs') await opts.settleOutput?.(context.toolCall.id, false)
        if (context.toolCall.name === HTML_RENDER_TOOL_NAME) await opts.settleHtmlRender?.(context.toolCall.id, false, signal)
        if (context.toolCall.name.startsWith('office_')) await opts.settleOfficeTool?.(context.toolCall.id, context.toolCall.name, false, [])
        throw error
      }
      if (context.toolCall.name === 'report_outputs') {
        const successful = !(result?.isError ?? context.isError) && !signal?.aborted
        const receipt = await opts.settleOutput?.(context.toolCall.id, successful)
        if (!successful) return { ...result, isError: true }
        return receipt === undefined ? result : { ...result, ...receipt }
      }
      // html_render：完整扩展链给出最终 verdict 后才发布；未通过时换成明确的未发布回执，不带引用
      if (context.toolCall.name === HTML_RENDER_TOOL_NAME) {
        const settled = await opts.settleHtmlRender?.(context.toolCall.id, !(result?.isError ?? context.isError) && !signal?.aborted, signal)
        return settled === undefined ? result : { ...result, ...settled }
      }
      const isError = result?.isError ?? context.isError
      if (context.toolCall.name.startsWith('office_')) {
        const events = await opts.settleOfficeTool?.(context.toolCall.id, context.toolCall.name, !isError && !signal?.aborted, result?.content ?? context.result.content,
          { autoResizeImages: settingsManager.getImageAutoResize(), resizeOptions: session.model?.inputLimits?.images?.resize })
        for (const event of events ?? []) piSessionManager.appendCustomEntry('cogent.office-preview.v1', event)
      }
      if (isMcpResultTool(context.toolCall.name)) {
        const content = result?.content ?? context.result.content
        const spilled = spillMcpToolResult(context.toolCall.name, content, opts.hostRoot, { sessionId: artifactSessionId })
        const structured = result?.structuredContent !== undefined ? result.structuredContent : context.result.structuredContent
        const structuredSpill = spillMcpStructuredResult(context.toolCall.name, structured, opts.hostRoot, artifactSessionId)
        const originalDetails: unknown = result?.details !== undefined ? result.details : context.result.details
        const details = typeof originalDetails === 'object' && originalDetails !== null && !Array.isArray(originalDetails)
          ? originalDetails as Record<string, unknown> : undefined
        const detailsSpill = details === undefined ? undefined : spillMcpStructuredResult(context.toolCall.name, details.structuredContent, opts.hostRoot, artifactSessionId)
        if (spilled !== undefined || structuredSpill !== undefined || detailsSpill !== undefined) {
          const bounded = spilled?.content ?? content
          const fullOutputPath = structuredSpill?.fullOutputPath ?? spilled?.artifactPath ?? detailsSpill?.fullOutputPath
          return {
            ...result,
            content: bounded,
            ...(structuredSpill === undefined ? {} : {
              structuredContent: JSON.parse(JSON.stringify({ content: bounded, ...structuredSpill, isError })) as import('@earendil-works/pi-ai').JsonValue
            }),
            details: { ...details, ...(detailsSpill === undefined ? {} : { structuredContent: detailsSpill }), ...(fullOutputPath === undefined ? {} : { fullOutputPath }) }
          }
        }
      }
      return result
    } finally {
      editTargets.delete(context.toolCall.id)
    }
  }

  // 保留pi的请求准备钩子；已在启动交接时收到的取消，不再进入provider。
  const piPrepareRequest = wrapRequestCancellation(session.agent.prepareRequest)
  if (opts.compactionGuardrail !== undefined) {
    const guardrail = opts.compactionGuardrail
    const abortIfCompactionTripped = (): void => {
      const tripped = guardrail.tripped()
      if (tripped === undefined) return
      void session.abort().catch(() => {})
      throw new Error(tripped.message)
    }
    // 必须在 createAgentSession 返回之后包在外层：pi 构造期安装的 _installAgentNextTurnRefresh
    // 会先调 _compactBeforeNextAssistantResponse，唯有外层才能抢先拦截已熔断回合。
    const piPrepareNextTurnWithContext =
      session.agent.prepareNextTurnWithContext ??
      (session.agent.prepareNextTurn !== undefined
        ? async (_turn: Parameters<NonNullable<Agent['prepareNextTurnWithContext']>>[0], signal?: AbortSignal) =>
            session.agent.prepareNextTurn?.(signal)
        : undefined)
    session.agent.prepareNextTurnWithContext = async (turn, signal) => {
      abortIfCompactionTripped()
      const snapshot = await piPrepareNextTurnWithContext?.(turn, signal)
      abortIfCompactionTripped()
      return snapshot
    }
    session.agent.prepareRequest = async (request, signal) => {
      abortIfCompactionTripped()
      const update = await piPrepareRequest(request, signal)
      abortIfCompactionTripped()
      if (update !== undefined) return update
    }
  } else {
    session.agent.prepareRequest = piPrepareRequest
  }

  // 工具批次边界（zcode tool_batch 对齐）：只在有工具执行且未中止/未 terminate（或扩展显式 continue）时
  // 让宿主把等待中的后台通知经 steer 并入下一步请求前；纯文本回复结束后直接收尾，不被后台通知劫持。
  if (opts.onContinuingTurnEnd !== undefined) {
    let stepToolCount = 0
    let stepTerminatedCount = 0
    session.agent.subscribe((event) => {
      if (event.type === 'turn_start') {
        stepToolCount = 0
        stepTerminatedCount = 0
      } else if (event.type === 'tool_execution_end') {
        stepToolCount++
        if ((event.result as { terminate?: boolean } | undefined)?.terminate === true) stepTerminatedCount++
      }
    })
    const piFinishTurn = session.agent.finishTurn
    session.agent.finishTurn = async (turn, signal) => {
      const decision = (await piFinishTurn?.(turn, signal)) ?? undefined
      if (decision?.action === 'end' || signal?.aborted) return decision
      if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') return decision
      const terminated = stepTerminatedCount > 0 && stepTerminatedCount >= stepToolCount
      const hasMoreToolCalls = turn.toolResults.length > 0 && !terminated
      if (hasMoreToolCalls) {
        await opts.onContinuingTurnEnd!()
      }
      return decision
    }
  }

  // 观测三钩直挂（官方先例手法：pi 不占这些字段；inspector 惰性由调用方闭包）
  opts.observe(session.agent)
  installRequestMediaSeat(session, piSessionManager, opts.requestMedia ?? {}, opts.modelRuntime)
  session.subscribe((event) => opts.onEvent(event))

  return { session, piSessionManager, createdNew }
}
