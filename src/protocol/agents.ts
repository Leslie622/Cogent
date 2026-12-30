/**
 * 子会话座契约（docs/模块/子会话座.md）：子智能体定义、子会话运行状态、控制方法与事件。
 * 不依赖协议 SDK 或 Electron。
 *
 * 三个概念不要混：定义（AgentDefinitionSummary，磁盘上的 Markdown 类型）、子会话
 * （SubagentState，父会话目录里一条持久的运行记录）与激活（子会话的一次运行纪元，
 * 只活在 Host 进程内，经 activationSeq 体现在 wire 上）。
 */
import type { PermissionMode } from './core'
import type { ChatMessage } from './session'
import type { ProtocolEvents } from './registry'

// ———— 定义 ————

/** 定义来源。project 含生态兼容目录（项目 .claude/agents），user 含 ~/.claude/agents。 */
export type AgentDefinitionSource = 'builtin' | 'plugin' | 'user' | 'project'

/** 定义名：小写字母、数字、连字符，1–64 字符。插件定义在 wire 上是限定名 <pluginId>:<name>。 */
export const AGENT_DEFINITION_NAME_PATTERN = /^[a-z0-9-]{1,64}$/

/** 实例名（模型在 subagent 调用里给子会话起的名字）：字母开头，小写字母、数字、连字符，最长 32。 */
export const AGENT_INSTANCE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** 根会话在模型面的名字；子会话向它回话用。 */
export const AGENT_ROOT_NAME = 'main'

/**
 * 技能 fork 在 wire 上的类型前缀（SubagentState.type 与 SubagentCallRecord.type 都是 `skill:<技能名>`）：
 * 技能座声明 `context: fork` 的技能由子会话座在一次性子会话里执行。呈现层据此标「技能」，
 * 与插件限定名（<pluginId>:<name>）不会混淆——技能名不含冒号。
 */
export const SKILL_TYPE_PREFIX = 'skill:'

/** maxTurns 的封顶值：定义与配置都不能超过它。失控成本的上限由 Host 决定，不由模型文件决定。 */
export const AGENT_MAX_TURNS_CAP = 100

/** color 的八种预设（zcode a4b4445141eb packages/shared/src/subagent-profile-parser.ts:11-20 同集）；未识别的取值在解析时忽略 */
export const AGENT_COLORS = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan'] as const
export type AgentColor = (typeof AGENT_COLORS)[number]

/** 子智能体定义摘要（agents.list；设置页列表与父会话的 cogent_agents 段共用） */
export interface AgentDefinitionSummary {
  name: string
  description: string
  source: AgentDefinitionSource
  /** 目录族：claude = 生态兼容目录（~/.claude/agents、项目 .claude/agents，只读）；缺省 = cogent 自有目录、插件或内置 */
  origin?: 'cogent' | 'claude'
  /** 定义文件绝对路径；内置定义缺省 */
  path?: string
  /** 插件定义的来源插件 id（名字已是限定名 <pluginId>:<name>；设置页标出处用） */
  pluginId?: string
  /** 工具白名单；缺省 = 继承父工具面，空数组 = 不给工具 */
  tools?: string[]
  disallowedTools?: string[]
  /** 模型 id；缺省 = 继承父会话当前模型 */
  model?: string
  thoughtLevel?: string
  /** 用户级模型覆盖本身；model / thoughtLevel 是应用覆盖后的有效值，定义文件不变。 */
  modelOverride?: AgentModelOverride
  /** 定义文件自己声明的模型与档位（应用覆盖前）。只在有用户覆盖时随 agents.list 下发：设置页据此区分
   *  「继承主会话」与「恢复定义默认」——定义没声明模型时两者是同一件事。 */
  definitionModel?: AgentModelOverride
  color?: AgentColor
  /** 声明的权限档位。项目级定义在解析时剥离，恒为缺省；其余来源只能收紧父会话档位。 */
  permissionMode?: PermissionMode
  /** 声明 plan：子会话强制只读。与 permissionMode 同规则——项目级剥离、其余只收紧 */
  planOnly?: boolean
  maxTurns?: number
  skills?: string[]
  background?: boolean
  injectAgentsMd?: boolean
  mcpServers?: string[]
  /** 只读来源（内置、插件、.claude 生态兼容目录）：不可在设置页编辑或删除；可写的只有自有目录（用户目录与项目的 .cogent/agents） */
  readonly?: boolean
  enabled: boolean
  /** frontmatter 里声明但本座不消费的字段（设置页提示用） */
  unsupportedFields?: string[]
  /** 定义级诊断；有 error 级诊断的定义不进清单 */
  diagnostics?: string[]
}

/** 运行上限（<hostRoot>/agents.json；语义 owner = Host） */
export interface AgentLimits {
  /** 委派深度上限：0 = 禁止委派，1 = 子会话不能再派子会话 */
  maxDepth: number
  /** 单个父会话同时执行的激活数；其余置 queued，先到先起。Host 内部按它派生队列上限与全局并发上限，避免多套静态数字互相卡死 */
  maxRunningPerSession: number
  /** maxTurns 缺省值（0 = 不限）；定义可单独覆盖，封顶 AGENT_MAX_TURNS_CAP */
  maxTurns: number
  /** 单次激活最长运行时长（分钟，不含等待审批/提问；0 = 不限） */
  maxDurationMinutes: number
}

/** 运行上限的取值范围。Host 在写入口与磁盘读取两处校验，设置页据此渲染控件——范围只在协议里写一次 */
export const AGENT_LIMIT_BOUNDS: Readonly<Record<keyof AgentLimits, { readonly min: number; readonly max: number }>> = {
  maxDepth: { min: 0, max: 3 },
  maxRunningPerSession: { min: 1, max: 16 },
  maxTurns: { min: 0, max: AGENT_MAX_TURNS_CAP },
  maxDurationMinutes: { min: 0, max: 480 }
}

/** 只读定义的用户级模型覆盖；inherit 显式继承父会话，缺省字段沿用定义文件。 */
export interface AgentModelOverride {
  model?: string
  thoughtLevel?: string
}

export interface AgentConfig {
  /** 停用的定义：按 Host 生成的身份键记录（与 modelOverrides 同一把键，两个项目里的同名定义互不牵连）；
   *  旧版按名字写下的条目照旧生效，对那一枚定义再启停一次即换成键。 */
  disabled: string[]
  /** subagent 调用未指明 background 且定义也未声明时的缺省形态 */
  defaultBackground: boolean
  limits: AgentLimits
  /** 按 Host 生成的来源身份键存储；旧 v1 文件可缺省，不经 config.set 整表改写。 */
  modelOverrides?: Record<string, AgentModelOverride>
}

/** 两个选择字段都省略 = 删除覆盖、恢复定义默认。 */
export interface AgentSetModelOverrideParams extends AgentModelOverride {
  name: string
  /** 项目视图的工作目录，用于解析真正被该行代表的定义。 */
  cwd?: string
}

// ———— 运行状态 ————

/**
 * 子会话状态。queued → running → completed / failed / interrupted / max_turns；
 * lost = Host 异常退出时索引里残留的 running，重启对账时标注。除 queued、running
 * 外都可用 send_message 再次激活；技能 fork（skill 有值）是一次性的，结束后不可续聊。
 */
export type SubagentStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted' | 'max_turns' | 'lost'

/** 子会话的累计用量（口径同 MessageUsage；跨激活累加） */
export interface SubagentUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning?: number
  totalTokens: number
  totalCost?: number
  totalCostFromProvider?: boolean
}

/** 归到某个父回合的子会话用量合计（MessageUsage.subagents）；calls = 该回合结算的激活次数 */
export interface SubagentUsageSummary extends SubagentUsage {
  calls: number
}

/**
 * 子会话用量（含合计）的形状校验：Host 读回磁盘上的索引与父转录的自定义条目时用，
 * 多出来的字段（合计的 calls）不参与判定。五项计数必须是有限数，可选项给了就必须是对的类型。
 */
export function isSubagentUsage(value: unknown): value is SubagentUsage {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  const numeric = (field: string): boolean => {
    const raw = record[field]
    return raw === undefined || (typeof raw === 'number' && Number.isFinite(raw))
  }
  return (
    ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].every((key) => typeof record[key] === 'number' && Number.isFinite(record[key])) &&
    numeric('reasoning') &&
    numeric('totalCost') &&
    (record.totalCostFromProvider === undefined || typeof record.totalCostFromProvider === 'boolean')
  )
}

/** 子会话的当前活动（实时镜像；Host 节流后下发） */
export interface SubagentActivity {
  /** 已完成的回合数 */
  turn: number
  /** 正在执行的工具 */
  tool?: { name: string; summary?: string }
  /** 最近一段助手正文的尾部 */
  textTail?: string
}

/** 最近一次激活的结束原因 */
export type SubagentStopReason = 'completed' | 'error' | 'max_turns' | 'cancelled' | 'inactivity' | 'timeout' | 'host_restart'

/** 父会话视角的子会话快照行 */
export interface SubagentState {
  /** 子会话 id（= pi 会话 id = 转录文件名主干） */
  id: string
  parentSessionId: string
  /** 模型面名字；父会话内唯一且永久占用 */
  name: string
  /** 定义名 */
  type: string
  /** 首次激活的任务概要（模型给的 description；缺省取类型名） */
  description: string
  status: SubagentStatus
  /** 委派深度：直接子会话 = 1 */
  depth: number
  fork: boolean
  /** 首次激活的运行形态 */
  background: boolean
  /** 累计激活次数 */
  activations: number
  createdAt: number
  startedAt?: number
  endedAt?: number
  lastActivityAt?: number
  stopReason?: SubagentStopReason
  /** 挂起等待：审批或提问上浮到父会话面板期间 */
  waitingFor?: 'approval' | 'question'
  activity?: SubagentActivity
  usage?: SubagentUsage
  /** 最近一次激活的改动回合 id（sub-<id>-<seq>，对客户端是不透明串）；只读激活缺省 */
  changeTurnId?: string
  /** 呈现色：定义声明的预设色，缺省由呈现层按名字哈希 */
  color?: AgentColor
  /** 技能 fork（技能座 `context: fork`）：技能名。有值 = 一次性的子会话，结束后不能续聊 */
  skill?: string
  /**
   * 最近一次激活由哪个父工具调用发起（不是工具调用发起的激活沿用首次的那一个）。
   * 渲染层在工具结果返回前据它把运行中的调用行绑到子会话：前台的技能 fork 要等子会话结束，`skill` 调用才返回
   */
  parentCallId?: string
  /** M0a：当前活跃的重试状态（对话或压缩；供重载恢复父会话目录、子会话过程页与状态条） */
  retries?: import('./guardrails').RetryState[]
  /** M1b：硬熔断收尾原因（与 stopReason: 'error' 配套；不含原始错误正文）。 */
  guardrailReason?: import('./guardrails').GuardrailReason
  /** M1b：脱敏后的硬熔断说明（仅在 guardrailReason 在场时写入，供过程页历史回看与 RunTrace 对齐）。 */
  lastError?: string
}

/**
 * 来源标注：子会话发起的审批、提问与实时镜像都带上它。面板据此显示
 * 「来自子智能体」；同一次激活的审批、提问、结算共用同一个 activationSeq。
 */
export interface SubagentOrigin {
  kind: 'subagent'
  name: string
  type: string
  childSessionId: string
  parentSessionId: string
  /** 启动本次激活的父工具调用 id；不是由工具调用发起的激活（被下级的结算唤醒）沿用首次启动的那一次 */
  parentCallId: string
  activationSeq: number
}

/** subagent 调用留在父转录里的结构化事实（ToolCallRecord.subagent）：把对话里的行绑到子会话 */
export interface SubagentCallRecord {
  childSessionId: string
  name: string
  type: string
}

/** 由子会话结算触发的父回合（run.started.origin 与 ChatMessage.origin 共用） */
export interface SubagentTurnOrigin {
  kind: 'subagent'
  /** 触发本回合的子会话名字 */
  names: string[]
  /** 触发结算时的状态快照（历史通知头稳定呈现，不随后续重激活改写） */
  status?: SubagentStatus
  /** 触发结算时的子会话结果一行预览（来自结果正文或错误，供通知头呈现） */
  summary?: string
}

// ———— 方法映射 ————

export interface AgentListResult {
  agents: AgentDefinitionSummary[]
  /** 发现与状态文件诊断（坏 frontmatter、损坏 JSON）；不炸列表，逐条带回 */
  errors: string[]
}

/** 自有定义的存放位置：用户目录，或某项目的 .cogent/agents（zcode 的 workspace 作用域同义） */
export type AgentDefinitionScope = 'user' | 'project'

/**
 * 新建或编辑自有目录里的一枚定义：用户目录，或 <cwd>/.cogent/agents。编辑既有文件时 frontmatter 无损合并：
 * 没有提交的字段原样保留；按 scope 与 cwd 在当前视图里找到同名的那一枚原样改写。
 */
export interface AgentSaveParams {
  /** 定义名，同时是文件名主干（AGENT_DEFINITION_NAME_PATTERN） */
  name: string
  /** 1–1024 字符 */
  description: string
  /** system prompt 正文（不含 frontmatter），非空 */
  body: string
  /** 工具白名单；缺省 = 不改，空数组 = 清除（回到继承父工具面）。 */
  tools?: string[]
  /** 显式工具策略；省略保留旧 tools 合同，none 写 tools: []，custom 要求非空 tools。 */
  toolsMode?: 'inherit' | 'custom' | 'none'
  disallowedTools?: string[]
  /** 模型 id；缺省 = 不改，空串或 inherit = 清除（回到继承父会话模型） */
  model?: string
  /** 思考档位；缺省 = 不改，空串清除。 */
  thoughtLevel?: string
  /** 颜色标记；空串清除，缺省不改。 */
  color?: AgentColor | ''
  injectAgentsMd?: boolean
  /** 1 到 AGENT_MAX_TURNS_CAP 的整数；null 恢复全局默认，缺省 = 不改。 */
  maxTurns?: number | null
  /** 该类型的缺省运行形态；null 恢复全局默认，缺省 = 不改。 */
  background?: boolean | null
  /** 存到哪里：缺省 user = 用户目录；project = <cwd>/.cogent/agents，须带 cwd */
  scope?: AgentDefinitionScope
  /** 当前查看的项目（作用域菜单选中的那个）；scope=project 必带 */
  cwd?: string
}

/**
 * 读自有定义的文件内容（设置页编辑器用）。只有用户目录与项目 .cogent/agents 里的定义可编辑；
 * 内置、插件与 .claude 在列表里标 readonly，不经本方法。
 */
export interface AgentReadResult {
  name: string
  description: string
  /** 正文（不含 frontmatter） */
  body: string
  tools?: string[]
  disallowedTools?: string[]
  model?: string
  thoughtLevel?: string
  color?: AgentColor
  injectAgentsMd?: boolean
  maxTurns?: number
  background?: boolean
}

/** 写 agents.json：只带需要改的字段；disabled 整表替换（条目是 Host 生成的身份键），limits 只改带到的项（取值范围见 AGENT_LIMIT_BOUNDS） */
export interface AgentConfigSetParams {
  disabled?: string[]
  defaultBackground?: boolean
  limits?: Partial<AgentLimits>
}

export interface SubagentMessagesResult {
  subagent: SubagentState
  messages: ChatMessage[]
}

export interface AgentMethods {
  /** 子会话座：定义摘要 + 发现诊断（带 cwd = 含项目级定义的合并视图） */
  'agents.list': { params: { cwd?: string }; result: AgentListResult }
  /** 子会话座：写启停名单（用户级配置，按定义身份记录；含项目级定义的视图带 cwd） */
  'agents.setEnabled': { params: { name: string; enabled: boolean; cwd?: string }; result: { ok: true } }
  /** 子会话座：只读定义的用户模型覆盖；省略两个选择字段即恢复定义默认，不修改原文件。 */
  'agents.setModelOverride': { params: AgentSetModelOverrideParams; result: { ok: true } }
  /** 子会话座：在自有目录新建或编辑一枚定义（frontmatter 引擎生成）；scope=project 存进 <cwd>/.cogent/agents */
  'agents.save': { params: AgentSaveParams; result: { ok: true; path: string } }
  /** 读自有目录里一枚定义的文件内容（设置页编辑器）；带 cwd = 在该项目的合并视图里找；不可写来源拒绝 */
  'agents.read': { params: { name: string; cwd?: string }; result: AgentReadResult }
  /** 子会话座：删除自有目录里的一枚定义；带 cwd 时项目定义只删当前视图里胜出的那一枚 */
  'agents.delete': { params: { name: string; cwd?: string }; result: { ok: true } }
  /** 子会话座：核验定义目录的真实路径，供主进程 shell.openPath 打开目录（仅壳内）；带 cwd = 该项目的 .cogent/agents */
  'agents.revealTarget': { params: { cwd?: string }; result: { dir: string } }
  'agents.config.get': { params: Record<string, never>; result: AgentConfig }
  'agents.config.set': { params: AgentConfigSetParams; result: AgentConfig }
  /** 父会话的子会话目录（当前状态） */
  'session.subagents': { params: { sessionId: string }; result: { subagents: SubagentState[] } }
  /** 子会话的转录投影（过程页）；子会话不属于该父会话时 InvalidParams */
  'session.subagentMessages': { params: { sessionId: string; subagentId: string }; result: SubagentMessagesResult }
  /** 中断子会话的当前激活（过程页与会话状态浮窗的停止钮） */
  'session.subagentInterrupt': { params: { sessionId: string; subagentId: string }; result: { ok: true } }
}

// ———— 事件映射 ————

/**
 * 子会话过程直播里的一个事件（`subagents.stream` 的 event）：载荷与对话流的同名事件同形，只去掉
 * sessionId——子会话的身份在信封上。对话流的渲染件与增量 reducer 因此原样复用，不为子会话另写一套。
 *
 * 三处 messages 是子转录的权威投影（与 session.subagentMessages 同一投影器）：**在场 = 整段替换**宿主手里
 * 这个子会话的消息流；**缺省 = Host 读不出转录**（损坏等），宿主保留已有内容。直播项只是缓存，
 * 每次激活以转录投影收口，所以「刚跑完」与「重开标签」看到的是同一份。
 */
export type SubagentStreamEvent =
  /** 激活开始：messages 是此前历史的快照（新激活的首条消息此刻还没进转录），此后的直播项接在它后面 */
  | { method: 'run.started'; params: { runId: string; messages?: ChatMessage[] } }
  /** 一条输入进了子转录（首条任务、steer 投递）：宿主据此追加用户气泡，与转录同序 */
  | { method: 'input.delivered'; params: { messageId: string; text: string; timestamp: number } }
  | { method: 'message.delta'; params: Omit<ProtocolEvents['message.delta'], 'sessionId'> }
  | { method: 'tool.started'; params: Omit<ProtocolEvents['tool.started'], 'sessionId'> }
  | { method: 'tool.progress'; params: Omit<ProtocolEvents['tool.progress'], 'sessionId'> }
  | { method: 'tool.completed'; params: Omit<ProtocolEvents['tool.completed'], 'sessionId'> }
  | { method: 'run.completed'; params: { runId: string; messages?: ChatMessage[] } }
  /** reason 与主会话的 run.failed 同义：error 带失败说明；aborted 是被停下（用户停止、轮数上限、运行时长上限、无活动看门狗） */
  | { method: 'run.failed'; params: { runId: string; reason: 'aborted' | 'error'; guardrailReason?: import('./guardrails').GuardrailReason; message: string; messages?: ChatMessage[] } }
  /** 子会话重试或压缩重试状态（与主会话 session.retry.changed 同形，仅去 sessionId） */
  | { method: 'retry.changed'; params: Omit<import('./guardrails').RetryState, 'sessionId'> }

export interface AgentEvents {
  /**
   * 子会话快照（语义同 todos.updated）：目录增删或任一子会话的状态、用量变化时
   * 推父会话全量，宿主整段替换。打开会话的种子走 session.messages 的 subagents 字段。
   */
  'subagents.updated': { sessionId: string; subagents: SubagentState[] }
  /**
   * 实时镜像（Host 节流）：子会话的当前活动。只发给订阅者，不进父转录 ——
   * 完整过程在子会话自己的转录里，经 session.subagentMessages 回查。
   */
  'subagents.activity': {
    sessionId: string
    subagentId: string
    origin: Pick<SubagentOrigin, 'parentSessionId' | 'parentCallId'>
    activity: SubagentActivity
  }
  /**
   * 过程直播（子会话座）：子会话一次激活里的对话流事件，按父会话 + 子会话 id 寻址，给过程页逐字直播。
   * 只发给订阅者，不进父转录；每次激活恰好以一个 run.started 开始、以一个 run.completed / run.failed 收尾。
   */
  'subagents.stream': { sessionId: string; subagentId: string; event: SubagentStreamEvent }
  /**
   * 合成回合运行时合流了后续到达的子智能体结算/消息：增量同步更新回合来源快照
   * （例如首个子会话起合成回合后、第二个子会话在回合收尾前经 steer 并入同一回合）。
   */
  'subagents.originUpdated': { sessionId: string; turnId?: string; origin: SubagentTurnOrigin }
}
