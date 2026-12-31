/**
 * 子会话座（docs/模块/子会话座.md）的 Host 侧契约：定义形状、工具名与注册表选项，
 * 一次激活（子会话的一次运行）在宿主侧的事件与规格，以及服务经端口向会话运行时借用的能力。
 * wire 形状在 protocol/agents.ts（AgentDefinitionSummary 是定义的投影）。本目录零 pi 依赖：
 * 碰 pi 的装配在 session/child-bridge.ts，经这里的类型与端口对接（host/kernel/contract.ts 的南缝纪律）。
 */
import type {
  AgentColor,
  AgentDefinitionSource,
  AgentEvents,
  ChatMessage,
  HtmlRenderReference,
  McpToolPresentation,
  MessageUsage,
  PermissionMode,
  SubagentCallRecord,
  SubagentState,
  SubagentStopReason,
  SubagentOrigin,
  SubagentTurnOrigin,
  SubagentUsageSummary,
  ToolKind
} from '../../../protocol'
import type { FileReference } from '../../../shared/files'
import type { PluginAgentRoot } from '../plugins/manifest'

/** 目录族：cogent = 自有目录（内置、插件、用户与项目的 .cogent）；claude = 生态兼容目录（~/.claude、项目 .claude，只读） */
export type AgentDefinitionOrigin = 'cogent' | 'claude'

/** 一枚解析后的子智能体定义：Markdown 正文即 system prompt，frontmatter 是它的约束 */
export interface AgentDefinition {
  /** 定义名；插件定义是限定名 <pluginId>:<name> */
  name: string
  /** 进父会话 cogent_agents 段，是主智能体选类型的依据 */
  description: string
  source: AgentDefinitionSource
  origin: AgentDefinitionOrigin
  /** 定义文件绝对路径；内置定义缺省 */
  path?: string
  pluginId?: string
  /** 非空：正文即该类型的 system prompt */
  systemPrompt: string
  /** 工具白名单；缺省 = 继承父工具面 */
  tools?: string[]
  disallowedTools?: string[]
  /** 模型引用；缺省 = 继承父会话当前模型 */
  model?: string
  thoughtLevel?: string
  color?: AgentColor
  /** 声明的权限档位，生效时只能收紧父档位；项目级定义在解析时剥离 */
  permissionMode?: PermissionMode
  /** 声明 plan：子会话强制只读。与 permissionMode 同规则——项目级剥离、只收紧 */
  planOnly: boolean
  /** 缺省 = agents.json 的 limits.maxTurns */
  maxTurns?: number
  /** 非空时子会话的技能清单按名单过滤 */
  skills?: string[]
  /** 该类型的缺省运行形态；缺省 = agents.json 的 defaultBackground */
  background?: boolean
  /** 是否把父会话已解析的 AGENTS.md 快照注入子会话 */
  injectAgentsMd: boolean
  /** 非空时限定子会话可用的 MCP 服务（只能收窄） */
  mcpServers?: string[]
  /** frontmatter 里声明但本座不消费的字段（memory、hooks 等），设置页提示用 */
  unsupportedFields: string[]
  /** 定义级诊断（覆盖了低优先级定义、字段被忽略或钳制） */
  diagnostics: string[]
  /** 不可在设置页编辑或删除：内置、插件与 .claude 生态兼容目录；用户目录与项目 .cogent/agents 里的可写 */
  readonly: boolean
}

export interface AgentRegistryOptions {
  /** 用户级 ~/.claude 根（传根而非 agents 子目录，与技能座对称）；缺省则不扫生态兼容目录 */
  claudeRoot?: string
  /** 已启用插件的 agents 目录（PluginStore 按工作区根活算；缺省则无插件层） */
  pluginRoots?: (cwds: readonly string[]) => readonly PluginAgentRoot[]
  /**
   * 项目祖先目录，远祖先在前、近者胜；缺省则不扫项目级定义。祖先扫描由 host-main
   * 注入，本座不重写（与 pluginRoots 同一模式）。
   */
  projectDirs?: (cwds: readonly string[]) => readonly string[]
}

// ———— 模型面工具名 ————

/** 五个委派工具（参数名取 zcode，工具名取 deepseek-harness 的小写风格，与 todo_write、ask_user 一致） */
export const SUBAGENT_TOOL = 'subagent'
export const SEND_MESSAGE_TOOL = 'send_message'
export const LIST_AGENTS_TOOL = 'list_agents'
export const WAIT_AGENT_TOOL = 'wait_agent'
export const INTERRUPT_AGENT_TOOL = 'interrupt_agent'
export const DELEGATION_TOOLS = [SUBAGENT_TOOL, SEND_MESSAGE_TOOL, LIST_AGENTS_TOOL, WAIT_AGENT_TOOL, INTERRUPT_AGENT_TOOL] as const

// ———— 激活：子会话的一次运行 ————

/**
 * child-bridge 把 pi 事件折叠后的形状；activation.ts 只消费这些，不含 pi 类型。
 * settled 一定最后到且只到一次。带「直播」注释的字段只给过程页的 subagents.stream 用（服务原样转发），
 * 账本不读它们——放在同一个联合里，是为了让直播与账本吃同一条有序事件流，不另设第二条通道。
 */
export type ChildEvent =
  /** 运行即将开始（bridge 在发出首条消息之前）：服务据此先发 run.started，并带上此前历史的快照 */
  | { type: 'runStart' }
  /** 一条输入进了子转录（首条任务、steer 投递）；直播：过程页据此追加用户气泡 */
  | { type: 'inputDelivered'; text: string; timestamp: number }
  | { type: 'turnStart' }
  | { type: 'textDelta'; delta: string }
  | { type: 'thinkingDelta'; delta: string }
  | {
      type: 'turnEnd'
      /** 本轮助手正文（工具轮通常为空） */
      text: string
      toolCalls: number
      /** pi 的停止原因（length = 输出被 token 上限截断） */
      stopReason: string
      /** 本次激活累计到本轮的用量（bridge 逐轮累加后的值） */
      usage: MessageUsage | undefined
    }
  | { type: 'toolStart'; callId: string; name: string; summary: string; kind: ToolKind }
  /** 工具有新输出（bash 的流式快照）：只让前台看门狗重新起算，不算停滞意义上的进展（卡死的命令也会一直发心跳）；直播：text 是尾部快照 */
  | { type: 'toolProgress'; callId: string; text: string }
  | {
      type: 'toolEnd'
      callId: string
      name: string
      isError: boolean
      /** 直播：与主会话 tool.completed 事件同一组字段（结果摘要、diff、文件引用、MCP 富内容、嵌套子会话的绑定） */
      summary: string
      diff: string | undefined
      fileRefs: FileReference[]
      mcpResult: McpToolPresentation | undefined
      subagent: SubagentCallRecord | undefined
      /** 子会话发布的可视化引用：子转录提交确认后才带它发出，展示在子会话自己的过程页 */
      htmlRender?: HtmlRenderReference
      /** 原生联网工具的有界脱敏结果投影（实时与历史回查同形） */
      webResult?: import('../../../protocol').WebToolResult
    }
  /** 审批或提问上浮到父会话面板：等待期间不算进展（不提醒、不看门狗），结束才算 */
  | { type: 'interactionStart'; kind: 'approval' | 'question' }
  | { type: 'interactionEnd' }
  /** M0a：子会话对话或压缩重试状态（与主会话同形，经 subagents.stream 透出） */
  | { type: 'retryChanged'; state: import('../../../protocol').RetryState }
  | { type: 'settled'; aborted: boolean; error?: string; guardrailReason?: import('../../../protocol').GuardrailReason }

/** 中止的发起方，决定激活的结束原因（completed 与 error 不经中止，不在这里） */
export type ChildStopRequest = Extract<SubagentStopReason, 'max_turns' | 'inactivity' | 'timeout' | 'cancelled' | 'host_restart'>

/** cancelled 中止的操作方（zcode SubagentStopOptions.initiator）：用户界面操作或智能体调用 interrupt_agent */
export type StopInitiator = 'user' | 'model'

export interface ActivationLimits {
  /** 轮数上限；缺省或 <= 0 表示不限轮数 */
  maxTurns?: number
  /** 前台运行才启用无活动看门狗：父回合被它阻塞，必须兜底；后台长任务靠运行时长上限兜底、停滞只提醒不停止 */
  foreground: boolean
  /** 看门狗时长（毫秒）；缺省取 activation.ts 的 FOREGROUND_INACTIVITY_MS，测试注入用 */
  inactivityMs?: number
  /** 单次激活最长运行时长（毫秒，不含等待审批/提问）；缺省取 activation.ts 的 DEFAULT_MAX_DURATION_MS，<= 0 表示不限时 */
  maxDurationMs?: number
}

/** 宿主侧的委派工具形状：child-bridge 把它包成 pi 工具，subagents/ 不碰 pi */
export interface ChildTool {
  name: string
  label: string
  description: string
  /** JSON Schema（TypeBox 对象序列化后的形状） */
  parameters: object
  /** callId = 发起这次调用的工具调用 id（SubagentOrigin.parentCallId 的来源） */
  execute: (args: Record<string, unknown>, signal: AbortSignal | undefined, callId: string) => Promise<ChildToolResult>
}

export interface ChildToolResult {
  text: string
  isError?: boolean
  details?: Record<string, unknown>
}

/** 一次激活的改动回合（sub-<子会话 id>-<序号>，受管存储认的安全 id）；owner 是该次激活独有的对象身份（改动服务的预约键） */
export interface ChildChangeTurn {
  turnId: string
  owner: object
}

/** 子会话的工具调用上浮父会话裁决时附带的来源与本次生效档位（档位由 bridge 每次裁决现算） */
export interface ChildApprovalSource {
  origin: SubagentOrigin
  mode: PermissionMode
  planOnly: boolean
  /** 该激活的改动回合：子调用的写前快照记入这里，不记父会话当前回合 */
  changeTurn: ChildChangeTurn
}

/** 一次激活的启动规格：服务按定义、深度与上限备好，child-bridge 负责装配 */
export interface ChildRunSpec {
  childId: string
  parentSessionId: string
  origin: SubagentOrigin
  definition: AgentDefinition
  /**
   * 子转录的目录锚点：首次激活取父会话当时的工作目录，之后不变——父会话换工作区后
   * 仍能按同一锚点找到并打开子转录（与主会话的 transcriptCwd 同一语义）
   */
  transcriptCwd: string
  /** 本次激活所在的深度与上限：深度未到上限才给 subagent 工具 */
  depth: number
  maxDepth: number
  /** 委派工具（服务建好；bridge 只装进工具面允许的那些） */
  tools: readonly ChildTool[]
  /** 这次激活看到的类型清单快照：子会话里的技能 fork 点名 agent 时按它解析（与它自己的委派工具同一份） */
  definitions: readonly AgentDefinition[]
  /** 子智能体类型清单段（父会话同一份回合快照的投影）；本激活不能再委派时为 null */
  agentsSection: string | null
  /** 启动方在模型面的名字（根会话 = main） */
  launchedBy: string
  /** 首条消息（已按 prompts/subagent.ts 的模板包装） */
  prompt: string
  /** 新建子会话时是否从父转录分叉；已有转录时忽略（续聊回放自己的转录，不重新分叉） */
  fork: boolean
  /** 本次激活的改动回合及其预约身份：子调用的写前快照记入这里（上浮裁决时带给父会话） */
  changeTurn: ChildChangeTurn
  limits: ActivationLimits
  /** 父模型仅声明路径，实际授权由 Host 装配端口复核并签发激活级单文件能力。 */
  officeInputs?: readonly string[]
  /** 含排队/装配的激活取消，不能等拿到子 pi 句柄才回收转授。 */
  signal?: AbortSignal
}

/** 一次激活的运行句柄：服务经它投递、中止与等待 */
export interface ChildRun {
  childId: string
  /** 子转录文件绝对路径（pi 落盘后才有） */
  transcriptFile: string | undefined
  /** 往正在跑的子会话投递：进 pi 的 steer 队列，下一步模型请求前送达；运行已结束则拒收 */
  steer(text: string): Promise<boolean>
  /** 中止当前运行；done 随后落定，收件箱与转录保留 */
  abort(): Promise<void>
  /**
   * 运行落定（成功、失败、中止都 resolve；之后 pi 实例已释放）。
   * delivered = 首条消息已进入子转录：false 表示激活没跑起来（被拒或鉴权失败），调用方把消息放回收件箱。
   * undelivered = 已被 steer 接收、却没来得及在本次运行里消费的消息：同样放回收件箱，
   * 下次激活首先送达——发信方得到过的「已接收」不许丢。
   */
  done: Promise<{ aborted: boolean; error?: string; guardrailReason?: import('../../../protocol').GuardrailReason; delivered: boolean; undelivered: string[]; officeCandidates?: string[] }>
}

// ———— 服务端口（由 SessionManager 实现）————

/** 发起一次激活：session/child-bridge.ts 的 SessionChildBridge.start */
export type ChildStarter = (spec: ChildRunSpec, sink: (event: ChildEvent) => void) => Promise<ChildRun>

/** 一条宿主消息投到父会话的结果：起了合成回合 / 并入了在跑的回合 / 父会话在忙（稍后合流）/ 挂起（归档）/ 丢弃（已删或退出中） */
export type Delivery = 'started' | 'steered' | 'busy' | 'held' | 'dropped'

/**
 * 合流进父回合的宿主消息的来源（steer 合流与前缀代送两路，子会话座）：随那条用户条目落盘
 * （cogent.subagent-origin.v1），历史投影据它还原这一回合的子会话用量。合成回合自己的首条消息
 * 不经它——那是 RunCoordinator.deliver 的 origin 与 usage
 */
export interface HostMessageOrigin {
  /** 触发这条消息的子会话名字 */
  names: string[]
  status?: SubagentState['status']
  summary?: string
  usage?: SubagentUsageSummary
}

/** 父会话下一次运行在首次模型请求前代送的宿主消息；失联说明没有来源 */
export interface HostPrefixMessage {
  text: string
  origin?: HostMessageOrigin
}

/** 子会话用量进入父回合的两条路：前台报告随工具结果回来；其余随宿主消息（结算合流、前缀代送） */
export type SubagentUsageSource = 'tool' | 'host'

/** 改动追踪端口（WorkspaceChangesService 的子集）：每次激活是一个独立的改动回合 */
export interface ChangeTrackingPort {
  /** 预约回合；零 I/O，首个写类工具调用之前不碰磁盘 */
  begin(parentSessionId: string, turnId: string, owner: object, roots: readonly string[]): void
  /** 纯只读激活：零磁盘扫描与落盘，立即结束并返回 true；false = 有改动或仍在收尾，要走 finalize */
  finishEmpty(parentSessionId: string, turnId: string, owner: object): boolean
  finalize(parentSessionId: string, turnId: string, owner: object, outcome: 'completed' | 'aborted' | 'error'): Promise<void>
}

/** 服务向会话运行时借用的能力。全部以 sessionId 为键——本座不依赖 session/ 的类型 */
export interface SubagentServicePorts {
  readonly notify: (method: 'subagents.updated', params: { sessionId: string; subagents: SubagentState[] }) => void
  readonly notifyActivity: (params: AgentEvents['subagents.activity']) => void
  /** 子会话过程直播（过程页逐字直播）：每次激活一条 run.started … run.completed / run.failed 的有序事件流 */
  readonly notifyStream: (params: AgentEvents['subagents.stream']) => void
  /** 父会话现状：missing = 已删除，或 Host 退出中（会话表已清） */
  readonly parentState: (parentSessionId: string) => 'active' | 'archived' | 'missing'
  /** 父会话此刻在回合中（流式回复或手动压缩） */
  readonly parentBusy: (parentSessionId: string) => boolean
  /** 父会话正在回退对话：子会话暂停准入与自动续跑，防回退窗口内唤醒被丢弃子会话 */
  readonly isParentRewinding?: (parentSessionId: string) => boolean
  /**
   * 父会话当前回合的身份：同一回合内恒为同一个对象，空闲时 undefined。定义快照按它刷新
   * （回合内固定用一份快照）；本座只比较对象身份，不关心它是什么
   */
  readonly parentRun: (parentSessionId: string) => object | undefined
  /**
   * 往在跑的父回合投递，下一步模型请求前与当前工具结果合流。不在跑、运行已进入收尾或被扩展
   * 吃掉返回 false。父会话回合内已有待送达的宿主消息时 pendingInput 为真（wait_agent 据此立即返回）。
   * origin 随这条消息落盘：历史投影据它还原这一回合的子会话用量
   */
  readonly steerParent: (parentSessionId: string, text: string, origin: HostMessageOrigin) => Promise<boolean>
  readonly pendingInput: (parentSessionId: string) => boolean
  /** 父会话空闲时起合成回合（RunCoordinator.deliver） */
  readonly deliver: (
    parentSessionId: string,
    text: string,
    origin: SubagentTurnOrigin,
    usage: SubagentUsageSummary | undefined
  ) => Delivery
  /** 子会话用量记到当前父回合：前台报告归工具调用所在的轮，宿主消息带来的归读到那条消息的轮 */
  readonly noteUsage: (parentSessionId: string, usage: SubagentUsageSummary, source: SubagentUsageSource) => void
  readonly startChild: ChildStarter
  readonly changes: ChangeTrackingPort
  /** 父会话当前绑定的工作区；未加载或已删除时 undefined */
  readonly workspaceOf: (parentSessionId: string) => { cwd: string; roots: string[] } | undefined
  /** 子会话转录的呈现投影（过程页与再次激活前的回看） */
  readonly readChildMessages: (parentSessionId: string, childId: string, transcriptCwd: string) => ChatMessage[]
  /** 观测（子会话座）：激活开始/收尾记进父会话的运行时控制台，来源标在条目键值位 */
  readonly noteStarted: (parentSessionId: string, origin: SubagentOrigin, info: { background: boolean; model?: string }) => void
  readonly noteSettled: (parentSessionId: string, origin: SubagentOrigin, info: { status: string; turns: number; durationMs: number; totalTokens?: number }) => void
}

// ———— 工具调用方 ————

/**
 * 调用委派工具的那一个：根会话（名字 main、深度 0）或某个在跑的子会话。
 * 名字解析、同树判定与深度都从它出发；它不是授权，只决定工具面与寻址范围。
 * definitions 是它看到的类型清单快照：根会话每回合一份，子会话在一次激活内固定用启动时那份
 * ——与 cogent_agents 段同一份，回合内改定义文件下一回合生效。
 */
export interface DelegationCaller {
  readonly parentSessionId: string
  /** 自己在模型面的名字 */
  readonly selfName: string
  /** 自己的委派深度：根 = 0 */
  readonly depth: number
  /** 根会话没有 childId */
  readonly childId?: string
  readonly definitions: readonly AgentDefinition[]
}
