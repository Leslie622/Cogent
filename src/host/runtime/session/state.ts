/** 会话与运行账本形状；实现按存储、运行、交互和扩展职责分离。 */
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type {
  AgentSession
} from '@earendil-works/pi-coding-agent'
import type {
  ChatMessage, McpPromptRef, McpResourceRef, MessageUsage, SessionSummary, SubagentUsageSummary, SubmittedSkillRef, TodoItem,
  ToolCallRecord
} from '../../../protocol'
import type { AttachmentRef, DirectoryRef } from '../../../shared/attachments'
import type { FileContext, FileReference } from '../../../shared/files'
import type { KernelNotifier } from '../../kernel/contract'
import { SessionInspector } from '../inspector'
import type { HostMessageOrigin } from '../subagents/types'
import type { ShellTurnOrigin } from '../../../protocol'

export type RecordedHostOrigin = HostMessageOrigin | ShellTurnOrigin
import {
  type PlanRecord
} from '../interact-tools'

/** 引擎事件出口的类型别名：runtime 通过它上报事件，不关心传输层（形状住在南缝合同） */
export type Notify = KernelNotifier

/** 内存态会话：pi 内核惰性 —— 恢复的会话在首次 submit/compact 时才装配 */
export interface WorkspaceSnapshot { cwd: string; roots: string[] }

export interface Session {
  appliedSelection?: import('../../../protocol').AppliedSessionSelection
  /** 装配/运行共享的根快照，只有空闲项目交接会使其失效。 */
  workspace?: WorkspaceSnapshot
  /** 缺省为历史会话，不补发；消费标记在辅助 API 前落盘，崩溃恢复也不重复计费。 */
  autoTitle?: 'ready' | 'attempted'
  /** pi 转录目录锚点独立于可变项目根；不把新项目配置当旧工具 cwd。 */
  piCwd?: string
  /** 首次创建的幂等身份，独立于工作目录；项目与默认目录首发失败都沿原会话重试。 */
  creationDraftId?: string
  summary: SessionSummary
  /** 任务清单（交互座 4c）：todo_write 全量替换维护；随会话文档持久化（todo_write 落笔即 persist） */
  todos: TodoItem[]
  /** 已批准计划（交互座 4c-3）：plan.respond(approved) 落账，cogent_plan 段每回合注入 */
  plan?: PlanRecord
  /** v1 旧盘的转录（pi 内核装配时一次性导入 pi 树，随后清引用；v2 会话无此字段 */
  legacyTranscript?: AgentMessage[]
  /** pi AgentSession；undefined = 尚未建 —— 惰性装配的落点 */
  pi?: AgentSession
  /** 装配 in-flight 去重（双 submit 并发各建一个会话树会分叉） */
  piBuilding?: Promise<AgentSession>
  /**
   * 运行时控制台记录器；undefined = 尚未使用 —— 惰性（同 pi 内核）：构造要读
   * inspect/<id>.jsonl 尾部（含详情，可达 MB 级），启动期全量恢复会话会白吃内存；
   * 首次 submit / inspect 读取时才建，seq/run 从落盘尾部接续
   */
  inspector?: SessionInspector
  /** 系统提示词缓存（首用现算；会话生命周期内不变 —— AGENTS.md 改动不热更） */
  systemPrompt?: string
  /** 最近一次用户回合是否由受信桌面发起（stdio）；桌面续写时才可延续后台 Shell 能力。 */
  lastTurnFromDesktop?: boolean
  /** 最近一次用户回合的原生联网调用方身份（与 lastTurnFromDesktop 独立，防普通 stdio 冒充桌面）。 */
  lastWebCallerKind?: import('../web/types').WebCallerKind
}

/**
 * 续写注入消息(R6③,Claude Code 的 append 式续写取向):显式 user 消息让
 * 模型明确「从截断处接着写」—— pi 的无痕 finishTurn{continue} 续跑可能开
 * 新话题。带 [cogent:continue] 前缀:投影层据此跳过成泡并把相邻 assistant
 * 段合并(保真在转录,聚合在投影);LLM 侧原样可见(它是引出续文的正当
 * 提示)。上限 3 次 —— 连环 length 时闸住,升级 UI 动作条交还用户。
 * pi 内核对贴线 maxTokens 截断不做恢复（recoverableLength 只收输出被夹的
 * 场景），本机制与之互补不重叠。
 */
export const AUTO_CONTINUE_LIMIT = 3

/**
 * 会话内 run 的流式累积状态（工具循环段化）。
 * 一个 run 在 pi 里是多轮循环：assistant(text/toolCall) → toolResult →
 * assistant(text)…。段化模型：**轮内缓冲**（delta 累积 + 本轮工具记录）在
 * turn_end 封存成一段 ChatMessage；`segments` 按发生序收集全部段 ——
 * run.completed 的 messages 即它（text 段与工具卡交错保真），message 是
 * 全段聚合（老宿主兼容）。
 * 生命周期：streaming 在 submit 受理时置位、**agent_settled**
 * 终态时清位 —— 覆盖 pi 内聚恢复（provider 重试/溢出压缩重试）与 AUTO_CONTINUE
 * 续写链的全窗口，也是 submit 忙判定的单一账本（见 submit）。
 */
export interface StreamingState {
  workspaceObservation?: import('../workspace-context/status').WorkspaceObservation
  referenceInput?: import('../../../protocol').ReferenceInput
  referenceImages?: Map<string, import('@earendil-works/pi-ai').ImageContent>
  referencePicturesOmitted?: true
  selection?: import('../../../protocol').SessionSelection
  workspace: WorkspaceSnapshot
  runId: string
  titleInput?: { text: string }
  finalization?: Promise<void>
  turnId?: string
  fileContext?: FileContext
  fileReferences: Map<string, FileReference[]>
  /** 当前工具执行窗口的文件引用（与整回合 fileReferences 授权集合分离，防同回合复用 toolCallId 串文件）。 */
  executionFileReferences?: Map<string, FileReference[]>
  attachmentInput?: { inputId: string; text: string; attachments: AttachmentRef[]; directories?: DirectoryRef[]; bound: boolean }
  skillInput?: { text: string; skills?: SubmittedSkillRef[]; command?: { name: 'init' }; bound: boolean }
  mcpInput?: { text: string; resources: McpResourceRef[]; prompts: McpPromptRef[]; bound: boolean }
  /**
   * 键入式点名（`/agent:<类型> <任务>`，子会话座）：受理段已解析并归一的类型与任务；模型收到的是改写后的
   * 回合指令，原文经 cogent.agent-input.v1 随首条用户条目落盘（bound = 已落）。缺省 = 普通输入
   */
  namedAgent?: { type: string; task: string; bound: boolean }
  /** 本轮用户显式点名的技能集（`$skill` 实体或 `/skill:` 命令）：放行 `disable-model-invocation` 技能走 `skill` 工具 */
  /** 用户显式携带技能的稳定身份集（SkillStore.skillIdentity），模型调 skill 工具命中即免 manualOnly 限制 */
  explicitSkills?: Set<string>
  images?: import('@earendil-works/pi-ai').ImageContent[]
  attachmentPreparation?: AbortController
  messageId: string
  /** Host从受理起持有取消意图，早于pi建立自己的run控制器。 */
  stopRequested: boolean
  /** 手动续写保留旧回答；新增计费仍只进入segments/usage。 */
  baseSegments: ChatMessage[]
  /** 原始输入只在submit存在；尚未交付pi的早停仍须落入转录。 */
  input: { text: string; timestamp: number } | null
  inputDelivered: boolean
  /** 已记录首字的请求打开时刻（多轮工具循环各记一档；仅观测） */
  firstTokenRequest?: number
  disposition: 'handled' | 'queued' | 'started' | undefined
  /** 已封存的段（turn_end 时 push） */
  segments: ChatMessage[]
  /** 当前轮正文缓冲（text_delta 累积；turn_end 清空） */
  text: string
  /** 当前轮思考缓冲（thinking_delta 累积；正文与思考是同一轮的两路） */
  thinking: string
  /** 当前轮的工具调用记录（tool_execution_start 建条，end 时补结果；turn_end 随段带走） */
  tools: ToolCallRecord[]
  /** pi 停止原因（turn_end 时记录；length = 输出被 token 上限截断） */
  stopReason?: string
  /** token 用量（turn_end 各轮累加；见 accumulateUsage 的口径注释） */
  usage?: MessageUsage
  /** 模型耗时毫秒（各轮 durationMs 之和；pi 未计时的轮次按缺省跳过，不含工具执行时间） */
  durationMs?: number
  /** 模型 id（末轮记录） */
  model?: string
  /**
   * 合成回合的来源（子会话座或后台 Shell 的宿主消息起的回合，run.started.origin 同值）；用户回合缺省。
   * 本回合首段 assistant 携带它（ChatMessage.origin）
   */
  origin?: import('../../../protocol').TurnOrigin
  /** 本轮是否由受信桌面主会话发起（stdio）；网络/Guest/子会话一律为 false，防复用 pi 实例越权。 */
  desktopOrigin?: boolean
  /** 本轮原生联网调用主体（desktop / headless-stdio / restricted）；缺省按 restricted 处理。 */
  webCallerKind?: import('../web/types').WebCallerKind
  /** 回合首次请求前绑定的凭据授权，跨异步只比较身份，不保存 Key。 */
  webSearchGrant?: symbol
  /** 本次合成回合携带的后台 Shell 作业 ID（未拿到回答就失败时交还 pending）。 */
  shellDeliveryIds?: string[]
  /** 本回合工具结果已返回终态、等待转录提交确认的 Shell 作业（callId -> jobIds）。 */
  pendingShellCalls?: Map<string, string[]>
  /** 合成回合首条宿主消息自身携带的子会话用量（与 run 级 subagentUsage 分离，防止首条入库前后续合流 steer 到来时被双记） */
  originUsage?: SubagentUsageSummary
  /** 本回合归集到的子会话用量合计（MessageUsage.subagents，run 级）；父自己的 input/output 口径不变 */
  subagentUsage?: SubagentUsageSummary
  /**
   * 当前轮内由前台报告带来的子会话用量（subagent / skill 工具的结果）：封段时挂到该段——
   * 用量在工具调用所在的那条消息上，与历史投影同则；随后清零
   */
  turnToolUsage?: SubagentUsageSummary
  /**
   * 还没挂出去的、宿主消息带来的子会话用量（结算经 steer 合流、前缀代送）：挂到读到那条消息的那一段。
   * 合流的消息在下一步模型请求前才送达——被它打断前就在途的应答那一轮看不到它，用量留到下一段
   * （与历史投影同则：转录里用量记在宿主消息之后的首条 assistant 上）
   */
  turnHostUsage?: SubagentUsageSummary
  /** M1a：本回合的循环防呆软提醒状态（随用户 submit 新建、auto-continue 复用，不触发硬熔断）。 */
  loopGuard?: import('./guardrails').LoopSoftReminderGuard
  /** M1b：本回合的压缩硬熔断状态（随运行新建、auto-continue 复用；熔断后阻止后续模型请求与子通知唤醒）。 */
  compactionGuard?: import('./guardrails').CompactionCircuitBreaker
  /**
   * 宿主消息在本回合的投递账（子会话座经 steer 合流进来的消息；没有就缺省）。
   * delivered = 已合流条数；seen 在每个 turn_start 对齐 delivered——turn_start 即上一步的 steering
   * 已被消费，两者不等 = 有待送达的输入（wait_agent 据此立即返回）。steered = 本轮以宿主消息开头，
   * 其段序号进 barriers：续写合并不得跨过它（它回答的是另一条消息），与历史投影的隔断同则
   */
  hostInputs?: { delivered: number; seen: number; steered: boolean; barriers: Set<number> }
  /**
   * 本回合里「不是回合输入」的宿主消息（按正文 FIFO 队列登记，子会话座）：值是它的来源——steer 合流与前缀代送进来的
   * 结算通知带来源，内核在落盘那条用户条目时写来源条目（cogent.subagent-origin.v1），历史投影据它还原
   * 子会话用量；前缀代送的失联说明没有来源（null）。同文两条消息按入队顺序各自消费，不互相覆盖。
   */
  hostOrigins?: Map<string, Array<RecordedHostOrigin | null>>
}

/** 登记一条将要落盘的宿主消息的来源（同文正文按队列排在尾部，落盘按 FIFO 消费） */
export function noteHostOrigin(run: StreamingState, text: string, origin: RecordedHostOrigin | null): void {
  run.hostOrigins ??= new Map()
  const queue = run.hostOrigins.get(text)
  if (queue === undefined) run.hostOrigins.set(text, [origin])
  else queue.push(origin)
}

/** 读取（不消费）最先登记的同文宿主消息来源，用于在正文落盘前原子挂载结构化标识。 */
export function peekHostOrigin(run: StreamingState, text: string): { found: boolean; origin?: RecordedHostOrigin } {
  const queue = run.hostOrigins?.get(text)
  if (queue === undefined || queue.length === 0) return { found: false }
  const origin = queue[0] ?? undefined
  return { found: true, ...(origin !== undefined && { origin }) }
}

/** 消费最先登记的同文宿主消息来源；found 为真表示确属已登记的宿主消息（origin 可能为空） */
export function consumeHostOrigin(run: StreamingState, text: string): { found: boolean; origin?: RecordedHostOrigin } {
  const queue = run.hostOrigins?.get(text)
  if (queue === undefined || queue.length === 0) return { found: false }
  const origin = queue.shift() ?? undefined
  if (queue.length === 0) run.hostOrigins?.delete(text)
  return { found: true, ...(origin !== undefined && { origin }) }
}

/** 撤回最近一次同文宿主消息登记（steer 被拒绝时只退最后这条，不影响队列里前一条同文消息） */
export function unnoteHostOrigin(run: StreamingState, text: string): void {
  const queue = run.hostOrigins?.get(text)
  if (queue === undefined || queue.length === 0) return
  queue.pop()
  if (queue.length === 0) run.hostOrigins?.delete(text)
}

/** 内置 /init 命令展开提示词：引导 Agent 检查当前工作区并生成或更新 AGENTS.md */
export const INIT_COMMAND_PROMPT = [
  '请检查当前工作区根目录的目录结构、技术栈、依赖配置、构建/测试命令和核心代码约定，在工作区根目录创建或更新 `AGENTS.md`。',
  '要求：',
  '1. 内容基于实际读取到的文件事实，不编造不存在的命令或路径。',
  '2. 保持精炼、结构清晰，重点包含：项目概览、目录入口、常用开发/检查/测试命令、代码与协作约定。',
  '3. 若 `AGENTS.md` 已存在，在保留原有有效约定的基础上做增量更新与纠偏。'
].join('\n')

/** 首条消息截断为会话标题的长度上限 */
export const TITLE_MAX_CHARS = 24

/** 拒绝附言截断上限（防长附言打爆工具结果，与截断纪律同源） */
export const APPROVAL_MESSAGE_MAX_CHARS = 2_000

export const DEFAULT_MODEL = 'claude-sonnet-4-6'

export const DEFAULT_PROVIDER = 'anthropic'
