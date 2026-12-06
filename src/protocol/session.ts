/** session领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { PermissionMode, ToolKind } from './core'
import type { FileContext, FileReference } from './files'
import type { MessageSource } from './search'
import type { AttachmentRef, DirectoryRef } from './attachments'
import type { McpPromptRef, McpResourceRef } from './mcp'
import type { ThinkingLevelWithOff } from './models'
import type { ProtocolEvents } from './registry'

// ———— 领域类型 ————

/**
 * 会话摘要（列表/创建/置顶返回）。
 * 持久化（2026-11-09，docs/模块/工作区与项目.md）：引擎重启后经
 * StorageDriver 复原，summary 整体落盘 —— 新字段全部 optional（只增不破），
 * 旧宿主/旧盘数据缺字段即走缺省行为。
 */
export interface SessionSummary {
  id: string
  title: string
  /** 用户手动命名后不再由首条消息覆盖；缺省沿用自动命名规则。 */
  titleManual?: boolean
  createdAt: number
  updatedAt: number
  /** 工作区目录（第 6 步接线：无项目也可单绑）；缺省 = 无绑定 */
  cwd?: string
  /** 项目归属（继承项目 cwd，两者可并存）；缺省 = 不属于任何项目 */
  projectId?: string
  /** 置顶时间（毫秒）；缺省 = 未置顶。存时间不存布尔：置顶分区按此倒序 */
  pinnedAt?: number
  /**
   * 归档时间（毫秒）；缺省 = 未归档。归档 = 回收站语义（软删）：session.list
   * 默认滤掉已归档会话，设置页「归档」可查看/恢复/彻底删除。
   */
  archivedAt?: number
  /**
   * 会话级权限模式（工具审批判定矩阵的会话侧输入，docs/模块/审批与权限.md）：
   * ask（缺省）= 写类工具先审批；auto = 全放行（「完全访问」）；autonomous =
   * 文件写放行/exec 询问。缺省按 ask 处理（旧盘数据无此字段即落默认行为）。
   */
  permissionMode?: PermissionMode
  /**
   * 计划模式开关（正交于权限档，docs/模块/审批与权限.md）：true = 只读
   * 约束生效（写/exec 拒绝，优先于档位放行）+ submit_plan 可用。缺省 = 关。
   * permissionMode 永不被 plan 触碰 —— 关闭开关后原档自动恢复，无需记回退档。
   */
  planEnabled?: boolean
}

/**
 * 一次回答的 token 用量（仅 assistant；pi Usage 的投影形状）。
 * 手写而非 import pi 类型 —— 协议零运行时依赖（约定.md §2）。
 * reasoning 是 output 的子集，provider 报告了该细项才有；
 * totalCost = pi cost.total（端点实报优先、目录估价兜底），目录无定价的模型缺省。
 * totalCostFromProvider 区分两者：估价 ≠ 账单（目录单价是汇率/分时快照，
 * 如 DeepSeek 官方分时半价未建模），UI 据此给成本加 ≈ 前缀；多轮全实报才算实报。
 * 工具循环多轮时为各轮之和（计费口径：每轮请求都携带全量上下文，账单即各轮相加）。
 */
export interface MessageUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 思考 token（output 子集）；provider 未报告该细项时缺省 */
  reasoning?: number
  totalTokens: number
  /** 本次总成本 USD；无定价时缺省 */
  totalCost?: number
  /** 成本是否端点实报（OpenRouter 等）；false/缺省 = 目录估价（旧会话数据同按估价处理） */
  totalCostFromProvider?: boolean
  /**
   * 上下文明细估算（2026-11-11 additive；悬浮卡分类区数据源）。粗估口径 =
   * pi estimateContextTokens（3.5 chars/token，与引擎 max_tokens 预算同源），
   * 与末轮端点实报的 input/cache* 有误差 —— UI 据此带 ≈ 标记。
   * 三段：系统提示词 / 系统工具声明 / 对话消息；缺省 = 引擎未算（旧会话投影）。
   */
  contextEstimate?: ContextEstimate
  /**
   * 归到本回合的子会话用量合计（子会话座，additive）：后台子会话记在接收其
   * 结算通知的回合，前台子会话记在发起它的工具调用所在回合。单列而不并入
   * input/output —— 子会话的 token 不进父上下文，contextEstimate 口径不变。
   */
  subagents?: import('./agents').SubagentUsageSummary
}

/** 上下文明细估算（token 数；见 MessageUsage.contextEstimate，兼容既有 3 段并增量细拆） */
export interface ContextEstimate {
  /** leading system message 文本（工作区上下文 + 权限通告 + 技能清单等） */
  systemPrompt: number
  /** 工具 JSON schema 声明总量（内置 + 宿主 + MCP） */
  toolDefs: number
  /** 其余全部消息（user/assistant/toolResult） */
  messages: number
  /** 三段之和（= estimateContextTokens().tokens，即 max_tokens 预算式里的"占用"） */
  total: number
  /** 技能清单 `<skills>` 占用（systemPrompt 子项，缺省 = 旧估算） */
  skills?: number
  /** MCP 工具 schema 占用（toolDefs 子项，缺省 = 旧估算） */
  mcpTools?: number
  /** 工具执行输出 `toolResult` 占用（messages 子项，缺省 = 旧估算） */
  toolResults?: number
}

/**
 * 工具调用投影（工具卡数据形状，docs/模块/审批与权限.md）：
 * 流式（tool.started/completed 事件）与历史回查（ChatMessage.toolCalls）共用。
 * status 三态：ok = 执行成功；error = 执行失败（结果 isError）；blocked =
 * 未执行（审批拒绝 / 计划模式只读拦截 / 中止 —— 模型收到的是 error 结果 + 原因）。
 */
export interface ToolCallRecord {
  mcpResult?: import('./mcp').McpToolPresentation
  fileRefs?: FileReference[]
  /** pi toolCall 块 id（事件流与历史回查的配对键） */
  callId: string
  name: string
  kind: ToolKind
  /** 参数一行摘要（引擎生成，如 read("src/index.ts")）；UI 卡标题 */
  summary: string
  status: 'ok' | 'error' | 'blocked'
  /** 结果一行摘要（截断）；错误/拒绝时为原因 */
  resultSummary?: string
  /** 执行起点毫秒（引擎 tool_execution_start 打点）。UI 聚合「工具时长」用 ——
   *  与 endedAt 构成区间，渲染端做并集（并行工具同拍执行不重复计墙钟）；
   *  blocked（未执行）与旧转录（无 durationMs 可倒推）缺省，聚合时自然跳过 */
  startedAt?: number
  /** 执行终点毫秒（流式 = tool_execution_end 打点；历史回查 = pi toolResult
   *  消息 timestamp —— 转录持久化的单一来源，重启回查数字不漂移） */
  endedAt?: number
  /** edit 工具的展示 diff（带行号的 +-/ 上下文 diff，引擎从工具 details 提取；
   *  定稿进协议 —— 工具卡 diff 呈现的数据源。缺省 = 非
   *  edit 工具或旧转录，UI 自然不渲染 diff 块） */
  diff?: string
  /**
   * subagent 调用绑定的子会话（子会话座，additive；引擎从工具 details 提取）：
   * 对话里的行据此跟随子会话状态，而不是工具调用自身的执行态。非 subagent 调用缺省。
   */
  subagent?: import('./agents').SubagentCallRecord
}

/**
 * 对话消息（协议侧的最小形状）。
 * 刻意不搬 pi 的完整 content blocks / toolCall —— 协议只暴露 UI 渲染所需。
 * thinking：assistant 思考文本（ pi ThinkingContent 块拼接，additive 扩展）；
 * usage/durationMs/model：token 用量/模型耗时/模型名（2026-11-09 additive，
 * 属路线空位 1 的 usage 先行，同 thinking 的 flat 先行模式）；
 * toolCalls：本条 assistant 消息发起的工具调用（2026-11-10 additive，
 * 工具循环落地 —— 段化投影，见 run.completed.messages 注释）；
 * 完整块结构化（phase/签名透传等）仍是路线第 1 项，届时继续以 optional 字段扩展。
 */
/**
 * 用户消息显式携带的技能实体。旧转录只有 `{ name }`（短名按 7 级优先级解析，无损回放）；
 * 插件技能可带 pluginId / 限定引用 ref = `<pluginId>:<name>`（插件座 §4.2，精确命中目标插件技能）。
 */
export interface SubmittedSkillRef {
  name: string
  pluginId?: string
  ref?: string
}

export interface SubmittedCommandRef {
  name: 'init'
}

export interface ChatMessage {
  /** 来源与 UI key 分离；续写合并时区间一同平移。 */
  sources?: MessageSource[]
  turnId?: string
  fileContext?: FileContext
  attachments?: AttachmentRef[]
  directories?: DirectoryRef[]
  /** 本条用户消息显式携带的技能实体（仅呈现元数据，正文不含展开后的 SKILL.md） */
  skills?: SubmittedSkillRef[]
  /** 本条用户消息显式携带的内置 Prompt 命令实体 */
  command?: SubmittedCommandRef
  /**
   * 本回合由子会话结算触发（additive；见 run.started.origin）：合成回合的首条 assistant 消息携带；
   * 回合进行中挂在它的边界条目（下一条 hidden 的用户消息）上，渲染层据此在直播期就标注来源
   */
  origin?: import('./agents').SubagentTurnOrigin
  /**
   * 回合边界条目（additive，子会话座）：合成回合的宿主消息不渲染，但要在消息流里占一个回合边界——
   * 上一回合的回答不能被这次终态替换掉，分组、来源标注与终态归属都靠它。只在回合进行中出现
   * （事件路径的 run.started 与历史快照为进行中的合成回合补的那一条）；不渲染、不进对话索引
   */
  hidden?: boolean
  id: string
  /**
   * role 'compaction'（additive）= 上下文压缩折叠条：
   * content 为 checkpoint 摘要全文（点击展开可读），不参与回合的问答切分。
   * 老宿主按 role switch 渲染时落 default 分支自然忽略，不破。
   */
  role: 'user' | 'assistant' | 'compaction'
  content: string
  /** 思考文本（仅 assistant 且模型开了思考才有）；缺省 = 无思考内容 */
  thinking?: string
  /** token 用量（仅 assistant）；缺省 = 引擎没拿到（如极老会话的投影） */
  usage?: MessageUsage
  /** 模型耗时毫秒（仅 assistant，各轮之和，不含工具执行时间）；pi 未计时则缺省 */
  durationMs?: number
  /** 产生本回答的模型 id（仅 assistant） */
  model?: string
  /** 本条消息发起的工具调用（仅 assistant，按发生序）；缺省 = 无工具轮 */
  toolCalls?: ToolCallRecord[]
  /** 压缩元数据（仅 role 'compaction'）：前后 token 估算，折叠条文案与
   *  指示器回落的数据源；summaryUsage = 摘要调用自身的账（不进 run 统计，
   *  折叠条小字呈现）；缺省 = 非 compaction 消息或旧引擎投影 */
  compaction?: { tokensBefore: number; tokensAfter?: number; summaryUsage?: MessageUsage }
  timestamp: number
}

export interface AgentSubmitParams {
  attachmentIds?: string[]
  mcpResources?: McpResourceRef[]
  mcpPrompts?: McpPromptRef[]
  directories?: DirectoryRef[]
  /** 随消息显式选中的技能实体名列表（按输入序，由 Host 活快照展开） */
  skills?: SubmittedSkillRef[]
  /** 随消息显式选中的内置 Prompt 型命令实体 */
  command?: SubmittedCommandRef
  inputId?: string
  /** 目录能力必须属于正在提交的草稿；单靠 renderer 展示路径不能认领。 */
  draftId?: string
  sessionId: string
  text: string
  /** 本次请求使用的模型（provider 内模型 id）；省略时沿用会话当前模型 */
  model?: string
  /**
   * 模型所属 provider id（如 'deepseek'）：同名模型被多家目录收录时（azure
   * 也收录 deepseek-v4-pro）id 单键全局查找有歧义，UI 选择时的 provider
   * 原样下发、引擎双键限定解析；省略 = 引擎按旧序解析（默认 provider 优先）
   */
  provider?: string
  /**
   * 推理力度（pi ThinkingLevel 原样含 'off' = 关闭思考；方言层会翻成 DeepSeek/
   * anthropic 的 thinking disabled、google 的 enabled:false 或 openai 的省略字段）。
   * 曾把 off 误当"不属于档位"漏出枚举，导致滑杆默认档被入口校验拒收 ——
   * 回归钉见 tests/integration/thinking-off.test.ts。省略时沿用会话当前值
   */
  thinkingLevel?: ThinkingLevelWithOff
}

export interface AgentSubmitResult {
  runId?: string
  turnId?: string
  /** 已受理；执行结果经事件流推送（run.* / message.* / tool.*） */
  accepted: true
}

export interface SessionMessagesParams {
  sessionId: string
}

export interface SessionMessagesResult {
  interactions?: { approvals: ProtocolEvents['approval.request'][]; questions: ProtocolEvents['question.asked'][]; plans: ProtocolEvents['plan.requested'][]; elicitations?: ProtocolEvents['mcp.elicitation.request'][] }
  eventWatermark?: number
  runtime?: { running: boolean; runId?: string; turnId?: string; activeMessageId?: string }
  messages: ChatMessage[]
  /**
   * 当前任务清单（交互座 4c，additive）：todo_write 维护的活清单 —— 打开
   * 会话时会话状态浮窗的种子数据；运行中增量走 todos.updated 事件。缺省 =
   * 无清单（从未写过 todo_write 的会话 / 旧引擎）。
   */
  todos?: TodoItem[]
  /**
   * 父会话的子会话目录（子会话座，additive）：打开会话时会话状态浮窗与
   * 对话里的行的种子数据；运行中增量走 subagents.updated 事件。缺省 = 无子会话。
   */
  subagents?: import('./agents').SubagentState[]
}

/**
 * 任务清单条目（交互座 4c；todo_write 工具参数与 todos.updated 事件共用）。
 * 全量替换语义：每次 todo_write 提交完整清单（zcode/dsh 同款，非增量 patch）。
 */
export interface TodoItem {
  /** 任务简述（一行） */
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** 手动重命名；title 为去首尾空白的非空单行标题，返回落盘后的完整摘要。 */
export interface SessionRenameParams {
  sessionId: string
  title: string
}

export interface SessionRenameResult {
  summary: SessionSummary
}

/** 置顶/取消置顶（同一入口，pinned 二值切换）；返回更新后的完整摘要 */
export interface SessionSetPinnedParams {
  sessionId: string
  pinned: boolean
}

export interface SessionSetPinnedResult {
  summary: SessionSummary
}

/** 归档/取消归档（回收站语义：archive=false = 恢复）；返回更新后的完整摘要 */
export interface SessionArchiveParams {
  sessionId: string
  archived: boolean
}

export interface SessionArchiveResult {
  summary: SessionSummary
}

/**
 * 会话级权限切换（「完全访问」按钮，docs/模块/审批与权限.md）：引擎在
 * beforeToolCall 判定矩阵里消费 permissionMode。返回更新后的完整摘要。
 */
export interface SessionSetPermissionParams {
  sessionId: string
  mode: PermissionMode
}

export interface SessionSetPermissionResult {
  summary: SessionSummary
}

/**
 * 计划模式开关（正交于权限档）：UI 计划钮/菜单开关项的引擎通道。开关变化经
 * session.summaryChanged 事件北向广播（enter_plan 工具与手动 toggle 同路）。
 */
export interface SessionSetPlanModeParams {
  sessionId: string
  enabled: boolean
}

export interface SessionSetPlanModeResult {
  summary: SessionSummary
}

/**
 * 手动压缩（未来 /compact 命令的引擎通道）：
 * 无论阈值直接压缩。会话回复中拒绝（上游手动路会先 abort 再压，我们选择
 * 拒绝 —— 显式让用户等，比静默打断正在生成的回复更可预期）。无可压缩
 * （刚压过/过短）返回错误而非空成功 —— 手动动作要明确反馈。
 */
export interface SessionCompactParams {
  sessionId: string
  /** 可选焦点指令：指定压缩摘要需要重点保留的内容（≤ 2000 字符） */
  instructions?: string
}

export interface SessionCompactResult {
  /** 压缩前上下文估算（与触发判定同源） */
  tokensBefore: number
  /** 压缩后上下文估算（指示器回落依据） */
  tokensAfter: number
}

/**
 * 手动续写（截断动作条「继续生成」的引擎通道）：对末条
 * stopReason=length 的回复注入显式 continue 指令再跑（与自动路同消息同
 * 循环，续写预算重新给满）。会话回复中拒绝；末条非截断拒绝（明确结果）。
 * 事件面 = 新一段 run.started → message.delta… → run.completed。
 */
export interface SessionContinueParams {
  sessionId: string
}

export interface SessionContinueResult {
  runId?: string
  turnId?: string
  ok: true
}

// ———— 会话自动标题 ————

export interface SessionTitleSettings {
  enabled: boolean
  /** @deprecated 仅兼容旧客户端；Host 忽略此字段，标题始终使用首条输入的实际模型。 */
  model?: { provider: string; id: string }
}

export interface SessionTitleMethods {
  'session.titleSettings.get': { params: Record<string, never>; result: SessionTitleSettings }
  'session.titleSettings.set': { params: SessionTitleSettings; result: SessionTitleSettings }
}
