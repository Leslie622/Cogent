/** registry领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { BrowserCapabilities, BrowserControlEvents, BrowserResult, BrowserInterruption } from './browser-control/contract'
import type { DesktopSubmissionStatus, WorkspaceStatus, WorkspaceContextEvents, WorkspaceStatusResult } from './workspace-context/status'
import type { McpEvents, McpMethods } from './mcp'
import type { PluginEvents, PluginMethods } from './plugins'
import type { McpAppsEvents, McpAppsMethods } from './mcp-apps'
import type { HtmlRenderEvents, HtmlRenderMethods } from './html-render'
import type { DefaultsMethods, SessionDefaults } from './config'
import type { AttachmentMethods } from './attachments'
import type { FileInternalMethods, FileMethods, FileReference } from './files'
import type { OutputMethods, TurnOutputs } from './outputs'
import type { OfficePrintEvents, OfficePrintMethods } from './office-print'
import type { ImSessionMethods } from './im-session'
import type { ChangeMethods, TurnChangesSummary } from './changes'
import type { FileViewHostMethods } from './file-views'
import type { AgentSubmitParams, AgentSubmitResult, ChatMessage, MessageUsage, SessionArchiveParams, SessionArchiveResult, SessionCreateParams, SessionPrepareDraftParams, SessionPrepareDraftResult, SessionCompactParams, SessionCompactResult, SessionContextImageParams, SessionContextImageResult, SessionContextItemParams, SessionContextItemResult, SessionContextParams, SessionContextReplyParams, SessionContextReplyResult, SessionContextResult, SessionContextTextParams, SessionContextTextResult, SessionContinueParams, SessionContinueResult, SessionMessagesParams, SessionMessagesResult, SessionRenameParams, SessionRenameResult, SessionRewindParams, SessionRewindResult, SessionSetPermissionParams, SessionSetPermissionResult, SessionSetPinnedParams, SessionSetPinnedResult, SessionSetPlanModeParams, SessionSetPlanModeResult, SessionSummary, SessionTitleMethods, TodoItem } from './session'
import type { SessionSearchMethods } from './search'
import type { UsageRebuildResult, UsageSessionsParams, UsageSessionsResult, UsageSummaryParams, UsageSummaryResult } from './usage'
import type { ModelsDiscoverParams, ModelsDiscoverResult, ModelsListResult, ProvidersCustomSyncParams, ProvidersCustomSyncResult } from './models'
import type { InitializeParams, InitializeResult, ToolKind } from './core'
import type { ProjectCreateParams, ProjectCreateResult, ProjectDeleteParams, ProjectDeleteResult, ProjectRenameParams, ProjectRenameResult, ProjectSetPinnedParams, ProjectSetPinnedResult, ProjectSummary, ProjectUpdateParams, ProjectUpdateResult } from './projects'
import type { ApprovalRespondParams, ApprovalRespondResult, AskQuestionParam, PlanRespondParams, QuestionRespondParams } from './interactions'
import type { SecretRequestedEvent, SecretResolvedEvent, SecretRespondParams } from './secrets'
import type { CredentialsListResult, CredentialsRemoveParams, CredentialsRemoveResult, CredentialsSetParams, CredentialsSetResult } from './credentials'
import type { SkillDeleteParams, SkillExportParams, SkillImportParams, SkillImportResult, SkillListResult, SkillReadResult, SkillRevealResult, SkillSaveParams, SkillSetEnabledParams, SkillWriteResult } from './skills'
import type { InspectEntriesParams, InspectEntriesResult, InspectEntryDetail, InspectEntryParams, InspectEntrySummary } from './inspect'
import type { CapabilityIssueParams, CapabilityIssueResult, CapabilityRevokeParams } from './auth'
import type { AgentEvents, AgentMethods, SubagentOrigin } from './agents'
import type { RetryState } from './guardrails'
import type { AppliedSessionSelection, SessionSetSelectionParams } from './session'
import type { ShellEvents, ShellMethods } from './shells'
import type { WebInternalMethods, WebToolResult } from './web'

/**
 * method 注册表：键名即线上协议。新增 method = 在此加一行 + 服务端加 handler。
 */
export interface ProtocolMethods extends OfficePrintMethods, ImSessionMethods, McpMethods, PluginMethods, McpAppsMethods, HtmlRenderMethods, DefaultsMethods, AttachmentMethods, FileMethods, FileInternalMethods, OutputMethods, ChangeMethods, FileViewHostMethods, SessionTitleMethods, SessionSearchMethods, AgentMethods, ShellMethods, WebInternalMethods {
  'agent.submitDesktop': { params: { input: AgentSubmitParams; workspace?: DesktopWorkspaceInput }; result: AgentSubmitResult }
  'agent.desktopSubmission': { params: { sessionId: string; inputId: string }; result: DesktopSubmissionStatus }
  'browser.control.result': { params: BrowserResult; result: { ok: true } }
  'browser.control.interrupt': { params: BrowserInterruption; result: { ok: true } }
  'workspace.status.result': { params: WorkspaceStatusResult; result: { ok: true } }
  'workspace.status.revoke': { params: { bindingId: string }; result: { ok: true } }
  'im3.browser.state': { params: { enabled: boolean }; result: { ok: true } }
  'host.shutdown': { params: Record<string, never>; result: { ok: true } }
  'providers.custom.get': { params: Record<string, never>; result: ProvidersCustomSyncParams }
  initialize: { params: InitializeParams; result: InitializeResult }
  'session.list': { params: Record<string, never>; result: SessionSummary[] }
  /** 有未发送草稿（正文/引用/附件/目录任一非空）的会话 id 列表；仅壳内，供侧栏提示 */
  'session.drafts': { params: Record<string, never>; result: string[] }
  'session.setSelection': { params: SessionSetSelectionParams; result: { summary: SessionSummary } }
  'session.create': { params: SessionCreateParams; result: SessionSummary }
  /** 准备 / 复核草稿的受管工作目录（不创建会话）；仅壳内调用，renderer 经 fileViews.openContext 间接触发 */
  'session.prepareDraft': { params: SessionPrepareDraftParams; result: SessionPrepareDraftResult }
  'session.delete': { params: { sessionId: string }; result: { deleted: boolean; cleanupPending?: boolean; cleanupError?: string } }
  'session.messages': { params: SessionMessagesParams; result: SessionMessagesResult }
  /** 上下文窗口摘要（7 类拆分 + 走势 + 缓存）；只读，仅壳内 */
  'session.context': { params: SessionContextParams; result: SessionContextResult }
  /** 分区页：单个条目的原文段（正文首屏 ≤ 20,000 字符，图片只带元数据） */
  'session.contextItem': { params: SessionContextItemParams; result: SessionContextItemResult }
  /** 长正文续取（按 20,000 字符步长） */
  'session.contextText': { params: SessionContextTextParams; result: SessionContextTextResult }
  /** 图片段按需取 base64（宿主侧已校验大小） */
  'session.contextImage': { params: SessionContextImageParams; result: SessionContextImageResult }
  /** 分区页底部的「回复」：该次请求的助手终态消息 */
  'session.contextReply': { params: SessionContextReplyParams; result: SessionContextReplyResult }
  'session.setPinned': { params: SessionSetPinnedParams; result: SessionSetPinnedResult }
  'session.rename': { params: SessionRenameParams; result: SessionRenameResult }
  /** 对话回退（从历史消息重新开始）：只回退对话，不动工作区文件；壳内写操作，不开 HTTP/WS */
  'session.rewind': { params: SessionRewindParams; result: SessionRewindResult }
  'session.listArchived': { params: Record<string, never>; result: SessionSummary[] }
  'session.archive': { params: SessionArchiveParams; result: SessionArchiveResult }
  'session.setPermission': { params: SessionSetPermissionParams; result: SessionSetPermissionResult }
  'session.setPlanMode': { params: SessionSetPlanModeParams; result: SessionSetPlanModeResult }
  'session.compact': { params: SessionCompactParams; result: SessionCompactResult }
  'session.continue': { params: SessionContinueParams; result: SessionContinueResult }
  'project.list': { params: Record<string, never>; result: ProjectSummary[] }
  'project.directoryTarget': { params: { projectId: string; rootIndex: number }; result: string }
  'project.create': { params: ProjectCreateParams; result: ProjectCreateResult }
  'project.rename': { params: ProjectRenameParams; result: ProjectRenameResult }
  'project.update': { params: ProjectUpdateParams; result: ProjectUpdateResult }
  'project.delete': { params: ProjectDeleteParams; result: ProjectDeleteResult }
  'project.setPinned': { params: ProjectSetPinnedParams; result: ProjectSetPinnedResult }
  'agent.submit': { params: AgentSubmitParams; result: AgentSubmitResult }
  'agent.abort': { params: { sessionId: string }; result: { aborted: boolean } }
  'approval.respond': { params: ApprovalRespondParams; result: ApprovalRespondResult }
  /** 交互座 4c-2：回答 question.asked（挂起中的 ask_user）；配对错 requestId → InvalidParams */
  'question.respond': { params: QuestionRespondParams; result: { ok: true } }
  /** 交互座 4c-3：裁决 plan.requested（批准切档 / 拒绝附反馈）；带回切换后的会话摘要 */
  'plan.respond': { params: PlanRespondParams; result: { ok: true; summary?: SessionSummary } }
  /** 通用凭据请求：回答挂起中的 secret.requested（仅桌面壳专属 IPC 可调，不开放 HTTP/WS） */
  'secret.respond': { params: SecretRespondParams; result: { ok: true } }
  'credentials.set': { params: CredentialsSetParams; result: CredentialsSetResult }
  'credentials.remove': { params: CredentialsRemoveParams; result: CredentialsRemoveResult }
  'credentials.list': { params: Record<string, never>; result: CredentialsListResult }
  'models.list': { params: Record<string, never>; result: ModelsListResult }
  /** 独立连通性探测：使用已保存配置，不创建会话；网络失败由统一错误帧返回。 */
  'models.test': { params: { providerId: string; modelId: string }; result: { elapsedMs: number } }
  /** 端点模型列表自动发现（OpenAI/Anthropic 兼容 /models） */
  'models.discover': { params: ModelsDiscoverParams; result: ModelsDiscoverResult }
  'providers.custom.sync': { params: ProvidersCustomSyncParams; result: ProvidersCustomSyncResult }
  /** 用量统计（转录派生的账本；只读，可经 HTTP/WS 只读票据访问） */
  'usage.summary': { params: UsageSummaryParams; result: UsageSummaryResult }
  'usage.sessions': { params: UsageSessionsParams; result: UsageSessionsResult }
  /** 删库重建（管理命令，不放开给渲染层网络入口） */
  'usage.rebuild': { params: Record<string, never>; result: UsageRebuildResult }
  /** MCP 座：server 摘要 + 配置诊断（缺省 user 级视图；带 cwd = 项目合并视图） */
  /** MCP 座：全量写 user 级定义（新增/编辑/删除/导入的写路径） */
  /** MCP 座：全量替换某项的项目级 override（空 patch = 清除回落用户级） */
  /** 技能座：技能摘要 + 发现诊断（带 cwd = 两级合并视图） */
  'skills.list': { params: { cwd?: string }; result: SkillListResult }
  /** 技能座：读单枚技能正文（编辑表单回填；zcode skills inspect 同位） */
  'skills.read': { params: SkillDeleteParams; result: SkillReadResult }
  /** 技能座：新增/编辑一枚技能（写 SKILL.md；frontmatter 引擎生成） */
  'skills.save': { params: SkillSaveParams; result: SkillWriteResult }
  /** 技能座：删除技能目录（含目录内附带资源） */
  'skills.delete': { params: SkillDeleteParams; result: SkillWriteResult }
  /** 技能座：写启停状态（user 名单 / project overrides） */
  'skills.setEnabled': { params: SkillSetEnabledParams; result: SkillWriteResult }
  /** 技能座：从本地目录或 .zip 导入技能（仅主进程选框后调用，不对 renderer/HTTP 开放任意路径） */
  'skills.import': { params: SkillImportParams; result: SkillImportResult }
  /** 技能座：导出单枚技能整目录为 .zip（仅主进程选框后调用） */
  'skills.export': { params: SkillExportParams; result: SkillWriteResult }
  /** 技能座：核验并返回技能目录真实路径（仅主进程打开文件夹前调用） */
  'skills.revealTarget': { params: SkillDeleteParams; result: SkillRevealResult }
  /** 控制台：拉会话的观测条目摘要（时间线数据源；ring 上限内全量，超出只留最近） */
  'inspect.entries': { params: InspectEntriesParams; result: InspectEntriesResult }
  /** 控制台：按 seq 拉单条详情（请求体全文 / SSE 分片 / 系统提示词…） */
  'inspect.entry': { params: InspectEntryParams; result: InspectEntryDetail }
  /** HTTP 门票据签发（决定 23）：main 经 stdio 发起（血缘全权），Host 存证 */
  'capability.issue': { params: CapabilityIssueParams; result: CapabilityIssueResult }
  'capability.revoke': { params: CapabilityRevokeParams; result: { revoked: boolean } }
}

// ———— 事件映射（host → 宿主；骨架期先定形状，随实现细化） ————

export interface DesktopWorkspaceInput {
  bindingId: string
  snapshot: WorkspaceStatus
  browser?: BrowserCapabilities
}

export interface ProtocolEvents extends BrowserControlEvents, OfficePrintEvents, McpEvents, PluginEvents, McpAppsEvents, HtmlRenderEvents, AgentEvents, WorkspaceContextEvents, ShellEvents {
  'session.selectionApplied': { sessionId: string; runId?: string; appliedSelection: AppliedSessionSelection }
  'project.changed': { projectId: string; summary?: ProjectSummary }
  'session.defaultsChanged': SessionDefaults
  'providers.custom.changed': Record<string, never>
  'fileViews.directoryChanged': { contextId: string; directoryId: string; generation: number; error?: string }
  'message.source': { sessionId: string; turnId: string; role: 'user' | 'assistant'; sourceId: string }
  'message.referencePicturesOmitted': { sessionId: string; turnId: string }
  'outputs.updated': TurnOutputs
  'outputs.error': { sessionId: string; turnId: string; message: string }
  'changes.updated': TurnChangesSummary
  'changes.error': { sessionId: string; turnId: string; message: string }
  'files.invalidated': Record<string, never>
  /**
   * origin（子会话座，additive）：本回合由子会话结算通知触发、没有用户输入。
   * 缺省 = 普通的用户回合。
   */
  'run.started': { sessionId: string; turnId?: string; runId?: string; input?: { text: string; timestamp: number; references?: ChatMessage['references']; attachments?: ChatMessage['attachments']; directories?: ChatMessage['directories'] }; origin?: import('./shells').TurnOrigin }
  'run.completed': {
    runId?: string
    turnId?: string
    sessionId: string
    /** 最终完整 assistant 回复；renderer 用它替换流式累积，免拼 delta */
    message?: ChatMessage
    /**
     * 分段终态（2026-11-10 additive，工具循环落地）：一个 run 在 pi 里是多轮
     * 循环（assistant(toolCall) → toolResult → assistant(text)…），按发生序
     * 逐段投影 —— 宿主用它替换流式占位可保真 text 与工具卡的交错顺序。
     * message 保持聚合形态（全轮 text 拼接 + toolCalls 合并）：老宿主只读
     * message 不破，新宿主优先 messages。
     * 手动续写沿同一用户回合展示：快照也包含此前assistant前缀及其原用量，
     * 避免宿主整段替换时丢旧回答；本run新增工作观测仍由Host单独记账。
     */
    messages?: ChatMessage[]
    /**
     * pi 停止原因（stop/length/toolUse…）。length = 输出被 token 上限截断
     * （模型上限或端点侧强制上限），UI 据此提示"回复被截断"——截断不是错误，
     * pi 也按正常结束处理，不透出就无从呈现。
     */
    stopReason?: string
  }
  'run.failed': {
    runId?: string
    turnId?: string
    sessionId: string
    message: string
    /** run 级终态原因；缺省按 error 消费，不能用宿主停止按钮或错误文本猜中止。 */
    reason?: 'aborted' | 'error'
    /** M1b：硬熔断收尾原因（与 reason: 'error' 配套；不含原始错误正文）。 */
    guardrailReason?: import('./guardrails').GuardrailReason
    /**
     * 本次显示替换范围的完整终态分段快照，包含 aborted/error 封存尾段；
     * 手动续写还包含此前assistant前缀，不能用空快照删除已有截断正文。
     * 字段在场时直接替换，空数组也是权威结果，不再续接宿主流式占位以免重复；
     * 装配/prompt 前置拒绝等未提供完整快照的路径缺省，宿主沿旧失败收尾。
     */
    messages?: ChatMessage[]
  }
  /**
   * 轮终实报落地（additive）：工具循环的每个 turn_end 发一份
   * 本轮端点实报 usage —— 上下文指示器在 run 进行中实时跟随（此前 usage
   * 只随 run.completed 落账，run 内多轮工具时指示器全程冻结在 run 前的值，
   * 中途触发的压缩看起来"远未到线"）。run 终态后以 segments 内的 usage
   * 为准；compaction.completed 时宿主应弃置 live 值（切压缩后估算）。
   */
  'context.updated': { sessionId: string; usage: MessageUsage }
  /**
   * 流式增量（同一条 assistant 消息内按 kind 分流）：
   * - 'text'（缺省，兼容不带 kind 的旧引擎）：正文增量；
   * - 'thinking'：思考增量（模型开了思考且未结束时先于正文产生）。
   * 同 messageId = 同一条消息的两路累积缓冲，宿主各自拼接。
   */
  'message.delta': { sessionId: string; messageId: string; delta: string; kind?: 'text' | 'thinking' }
  /**
   * 工具开始执行。pi 时序：本事件先于 beforeToolCall 审批钩子发出 —— 写类
   * 工具挂起期间宿主先见 running 卡，随后 approval.request 到达；拒绝/中止后
   * 经 tool.completed(isError) 收口，卡翻 error 态（与历史回查投影同一形状）。
   * summary = 参数一行摘要（引擎生成），工具卡标题与审批卡共用。
   */
  'tool.started': { sessionId: string; callId: string; name: string; kind: ToolKind; summary?: string }
  /**
   * 工具执行结束：summary = 结果一行摘要（截断；错误/拒绝时为原因）。
   * isError 含审批拒绝/中止（blocked 语义在 status 维度，事件里不细分 ——
   * 宿主若关心可在 ChatMessage.toolCalls.status 看到）。
   * diff = edit 工具的展示 diff（与 ToolCallRecord.diff 同源，流式路径数据源，
   * 2026-11-11 additive）。
   * subagent = subagent 调用绑定的子会话（子会话座，additive；与 ToolCallRecord.subagent 同源）：
   * 对话里的行据此在工具调用返回后改跟随子会话状态——后台形态下工具调用立即返回，子会话还在跑。
   * htmlRender = `html_render` 的持久引用（与 ToolCallRecord.htmlRender 同源）：本工具的 tool.completed
   * 在转录落盘之后才发，带引用即表示页面已持久提交；非桌面查看器只显示占位。
   */
  'tool.completed': { sessionId: string; callId: string; isError: boolean; summary: string; diff?: string; fileRefs?: FileReference[]; mcpResult?: import('./mcp').McpToolPresentation; subagent?: import('./agents').SubagentCallRecord; htmlRender?: import('./html-render').HtmlRenderReference; webResult?: WebToolResult }
  /**
   * 工具执行中的流式进度（已定稿，additive）：长时工具
   *（当前 = bash）的尾部输出快照，引擎侧 100ms 节流。text = 滚动快照全文
   *（非增量 delta —— 快照语义让 UI 无需自己累积/截断，直接整段替换渲染）。
   * 宿主按 callId 配对到 tool.started 建的工具卡。
   */
  'tool.progress': { sessionId: string; callId: string; text: string }
  /** 审批请求：宿主（最终是用户）裁决后以 approval.respond 回复 */
  'approval.request': {
    sessionId: string
    requestId: string
    /** 关联工具调用，避免相同摘要的并行调用共用审批痕迹；旧宿主可忽略。 */
    callId?: string
    toolName: string
    kind: ToolKind
    summary: string
    /** 文件写/编辑审批的完整实际目标路径（未经 60 字符摘要截断，供面板无歧义展示）。 */
    targetPath?: string
    /**
     * 写类目标在工作区根之外（ask 越界写照常弹面板、用户允许即执行 ——
     * 人是最终裁决者；宿主据此隐藏「始终允许此工作区」：规则是根内信任
     * 记忆，永不覆盖越界）。缺省 = false。
     */
    outsideRoots?: boolean
    mcpMeta?: { serverName: string; originalToolName: string; destructive: boolean; openWorld: boolean }
    /**
     * 来源（子会话座，additive）：请求由子会话的工具调用发起。裁决仍走父会话的
     * 规则与「始终允许」记忆；宿主据此显示「来自子智能体」。缺省 = 父会话自己的调用。
     */
    source?: SubagentOrigin
  }
  /**
   * 任务清单更新（交互座 4c）：todo_write 每次落笔即推全量清单（快照语义，
   * 宿主整段替换渲染）。会话状态浮窗的运行中增量源；打开会话的种子走
   * session.messages 的 todos 字段。
   */
  'todos.updated': { sessionId: string; todos: TodoItem[] }
  /**
   * 模型提问（交互座 4c-2）：ask_user 工具挂起中 —— 宿主以 question.respond
   * 回答（面板替换输入区，与 approval.request 同款"占位等待"语义；无超时，
   * 宿主输入框变停止钮可 abort）。answers 按问题序，空串 = 跳过该问。
   */
  'question.asked': { sessionId: string; requestId: string; questions: AskQuestionParam[]; source?: SubagentOrigin }
  /**
   * 方案审批请求（交互座 4c-3）：submit_plan 工具挂起中 —— 宿主以 plan.respond
   * 裁决（批准 = 关计划开关，档位不动 / 拒绝可附反馈，开关保持开）。
   * plan = 方案全文（markdown，面板预览）。
   */
  'plan.requested': { sessionId: string; requestId: string; plan: string }
  /** 通用凭据请求：request_secret 挂起时出私密卡片；载荷只含元数据，不含任何输入值 */
  'secret.requested': SecretRequestedEvent
  /** 通用凭据请求收尾：只带最终状态，绝不携带凭据值、句柄或文件路径 */
  'secret.resolved': SecretResolvedEvent
  /**
   * 会话摘要变化广播（正交开关 v3 起）：permissionMode / planEnabled 任何引擎侧
   * 变化（手动切换、enter_plan 工具、plan.respond 批准）即推全量摘要 —— 宿主
   * 替换列表项，权限钮/计划钮即时联动（此前只有 RPC 返回值一条路，引擎内
   * enter_plan 开关 UI 无从得知）。
   */
  'session.summaryChanged': { summary: SessionSummary }
  /**
   * 对话已回退（additive）：其他订阅方据此把该会话标脏并按需重拉 session.messages。
   * 发起方以 session.rewind 的返回快照为准；本事件不携带消息体。
   */
  'session.rewound': { sessionId: string }
  /**
   * 观测条目实时推送（控制台时间线增量）：每产生一条观测记录即推一条摘要，
   * 详情不随流走（按需 inspect.entry）。宿主的控制台没打开也应照常接收/丢弃 ——
   * 引擎侧记录常开，打开时经 inspect.entries 补拉历史。
   */
  'inspect.event': { sessionId: string; entry: InspectEntrySummary }
  /**
   * 上下文压缩开始（pi 内核接管）：reason =
   * threshold（引擎自动阈值）/ manual（session.compact）/ overflow（引擎溢出
   * 恢复路压缩，发生在 run 生命周期内）。摘要生成是一次 LLM 调用（秒级），
   * 宿主可借此呈现压缩中状态。
   */
  'compaction.started': { sessionId: string; reason: 'threshold' | 'manual' | 'overflow' }
  /**
   * 上下文压缩结束（成功/失败共用，看 error 字段）。
   * - summary = checkpoint 摘要全文（宿主折叠条展开可读）；
   * - summarizedUntil = 保留区首条消息 timestamp —— 宿主据此把本地消息
   *   列表里该时刻及之前的条目原位换成折叠条（历史回查路径天然同形态）；
   * - tokensBefore/After = 前后上下文估算（指示器回落依据）。
   * 失败时 tokens/summary 缺省、error 带原因；自动路失败不拦后续 prompt
   * （尽力语义），手动路失败走 session.compact 的错误响应帧。
   */
  'compaction.completed': {
    sessionId: string
    reason: 'threshold' | 'manual' | 'overflow'
    tokensBefore?: number
    tokensAfter?: number
    summary?: string
    summarizedUntil?: number
    /** 摘要请求的用量（验收后增补）：摘要是一次独立 LLM 调用，其 token/
     *  成本不进 run 分段账 —— 经此显式带给宿主呈现（折叠条小字），端点
     *  未报 usage 时缺省 */
    summaryUsage?: MessageUsage
    error?: string
  }
  /**
   * M0a 重试状态变更（稳定 itemId 原地流转 waiting/retrying/recovered/failed/stopped）。
   * 子会话重试经 subagents.stream 转发，不混用父会话 id。
   */
  'session.retry.changed': RetryState
  /**
   * L1 工具结果裁剪（additive）：检查点内 L2 摘要前的确定性降载 ——
   * 全转录超限（8192 code point）的 toolResult 原位改写为保头 4096 / 保尾
   * 1024 + middle 替换 marker，零 LLM 成本。压缩由 pi 内核接管，
   * 引擎不再发射本事件（合同保留供老宿主；pi 的等价能力是压缩时全转录进摘要）。
   */
  'compaction.pruned': {
    sessionId: string
    entries: Array<{
      toolCallId: string
      /** 裁剪前文本总量（code point，跨全部 text 块） */
      originalChars: number
      /** 裁剪后文本总量（头 + marker + 尾） */
      prunedChars: number
    }>
  }
}
