/**
 * 子会话座的五个模型工具（docs/计划/子会话座实现.md §3.2）：schema、声明镜像与薄封装。
 * 行为全部委托 DelegationToolContext（subagents/service.ts 实现）——这里不持有会话状态，
 * 与 interact-tools.ts 同一手法。产出的是宿主侧的 ChildTool：父会话由 session/kernel-bridge.ts
 * 包成 pi 工具，子会话由 session/child-bridge.ts 包，两处同一份定义，子会话侧看到的是同一个小节。
 *
 * 调用方经取值函数晚绑定：父会话的工具在装配时建一次，每回合的定义快照在执行时才取
 * （回合内固定用这份快照）；子会话的调用方在一次激活内不变。
 *
 * 边界：参数形状由 pi 按 schema 校验（越界即拒绝执行），这里不再二次防御；跨字段与语义
 * 约束（名字占用、类型存在、同树寻址）在服务里判，违规以 isError 结果给模型、让它自查修正。
 */
import { Type } from 'typebox'
import {
  INTERRUPT_AGENT_TOOL_DESCRIPTION,
  LIST_AGENTS_TOOL_DESCRIPTION,
  SEND_MESSAGE_TOOL_DESCRIPTION,
  SUBAGENT_TOOL_DESCRIPTION,
  WAIT_AGENT_TOOL_DESCRIPTION
} from '../prompts/tools'
import {
  INTERRUPT_AGENT_TOOL,
  LIST_AGENTS_TOOL,
  SEND_MESSAGE_TOOL,
  SUBAGENT_TOOL,
  WAIT_AGENT_TOOL,
  type ChildTool,
  type ChildToolResult,
  type DelegationCaller
} from './types'

/** send_message 正文上限（字符，方案 §3.8） */
export const SEND_MESSAGE_MAX_CHARS = 20_000
/** wait_agent 的等待范围与缺省（毫秒） */
export const WAIT_AGENT_MIN_MS = 10_000
export const WAIT_AGENT_MAX_MS = 3_600_000
export const WAIT_AGENT_DEFAULT_MS = 30_000

export interface SubagentArgs {
  description: string
  prompt: string
  subagent_type?: string
  name?: string
  fork?: boolean
  background?: boolean
  office_inputs?: string[]
}
export interface SendMessageArgs {
  to: string
  message: string
  summary?: string
}
export interface WaitAgentArgs {
  timeout_ms?: number
}
export interface InterruptAgentArgs {
  to: string
}

/** 五个工具向服务借用的入口。launch 的前台形态在服务内部等运行落定后返回报告；callId 是发起调用的工具调用 id */
export interface DelegationToolContext {
  launch(caller: DelegationCaller, args: SubagentArgs, signal: AbortSignal | undefined, callId: string): Promise<ChildToolResult>
  send(caller: DelegationCaller, args: SendMessageArgs, callId: string): ChildToolResult
  list(caller: DelegationCaller): ChildToolResult
  wait(caller: DelegationCaller, timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<ChildToolResult>
  interrupt(caller: DelegationCaller, to: string, callId: string): ChildToolResult
}

const SUBAGENT_PARAMS = Type.Object({
  // description 是界面标题（lib/subagents 的 subagentTitle），所以要用户的语言；name 只是模型面的收件地址，不上界面
  description: Type.String({ minLength: 1, maxLength: 200, description: '任务概要，3–5 个词，用用户的语言（界面用它作这个子智能体的标题）' }),
  prompt: Type.String({ minLength: 1, description: '完整的任务说明：目标、范围、约束与要交付的结果' }),
  subagent_type: Type.Optional(Type.String({ minLength: 1, description: '子智能体类型名（见 <cogent_agents> 段）；缺省 general' })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 32, description: '它的收件名字（界面不显示），之后用这个名字给它发消息或中止它；缺省 agent-N' })),
  fork: Type.Optional(Type.Boolean({ description: 'true 时继承当前对话里已完成的部分作为它的上下文' })),
  background: Type.Optional(Type.Boolean({ description: '缺省 true：后台运行，结束时通知你；false 时在本回合内等它完成' })),
  office_inputs: Type.Optional(Type.Array(Type.String(), { maxItems: 4, description: '交给办公子智能体的单文件路径；Host核父授权并固定只读快照，不把表数据预读进父上下文。' }))
})

const SEND_MESSAGE_PARAMS = Type.Object({
  to: Type.String({ minLength: 1, description: '收件人的名字：main 是根会话，子智能体的名字由 subagent 的返回给出或用 list_agents 查看' }),
  message: Type.String({ minLength: 1, maxLength: SEND_MESSAGE_MAX_CHARS, description: '消息正文' }),
  summary: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '一句话摘要，只供界面显示' }))
})

const WAIT_AGENT_PARAMS = Type.Object({
  timeout_ms: Type.Optional(
    Type.Integer({
      minimum: WAIT_AGENT_MIN_MS,
      maximum: WAIT_AGENT_MAX_MS,
      description: `等待上限（毫秒），${WAIT_AGENT_MIN_MS / 1000} 秒到 ${WAIT_AGENT_MAX_MS / 3_600_000} 小时；缺省 ${WAIT_AGENT_DEFAULT_MS / 1000} 秒`
    })
  )
})

const LIST_AGENTS_PARAMS = Type.Object({})

const INTERRUPT_AGENT_PARAMS = Type.Object({
  to: Type.String({ minLength: 1, description: '要停下的子智能体的名字' })
})

/** 模型侧声明（tool-meta.toolDeclarations 消费，上下文估算与请求里 toolsAdded 同源） */
export function delegationToolDeclarations(): Array<{ name: string; description: string; parameters: unknown }> {
  return [
    { name: SUBAGENT_TOOL, description: SUBAGENT_TOOL_DESCRIPTION, parameters: SUBAGENT_PARAMS },
    { name: SEND_MESSAGE_TOOL, description: SEND_MESSAGE_TOOL_DESCRIPTION, parameters: SEND_MESSAGE_PARAMS },
    { name: LIST_AGENTS_TOOL, description: LIST_AGENTS_TOOL_DESCRIPTION, parameters: LIST_AGENTS_PARAMS },
    { name: WAIT_AGENT_TOOL, description: WAIT_AGENT_TOOL_DESCRIPTION, parameters: WAIT_AGENT_PARAMS },
    { name: INTERRUPT_AGENT_TOOL, description: INTERRUPT_AGENT_TOOL_DESCRIPTION, parameters: INTERRUPT_AGENT_PARAMS }
  ]
}

/**
 * 参数已由 pi 按 schema 校验过（越界到不了这里），这里只把 unknown 落到声明的形状
 * （约定 §1.3：边界校验在前，处理方信任类型）
 */
function validated<T>(args: Record<string, unknown>): T {
  return args as T
}

/** 五个工具的实例。caller 晚绑定（见文件头）；参数已过 schema 校验，按声明形状取用 */
export function createDelegationTools(context: DelegationToolContext, caller: () => DelegationCaller): ChildTool[] {
  return [
    {
      name: SUBAGENT_TOOL,
      label: '启动子智能体',
      description: SUBAGENT_TOOL_DESCRIPTION,
      parameters: SUBAGENT_PARAMS,
      execute: (args, signal, callId) => context.launch(caller(), validated<SubagentArgs>(args), signal, callId)
    },
    {
      name: SEND_MESSAGE_TOOL,
      label: '给智能体发消息',
      description: SEND_MESSAGE_TOOL_DESCRIPTION,
      parameters: SEND_MESSAGE_PARAMS,
      execute: (args, _signal, callId) => Promise.resolve(context.send(caller(), validated<SendMessageArgs>(args), callId))
    },
    {
      name: LIST_AGENTS_TOOL,
      label: '列出智能体',
      description: LIST_AGENTS_TOOL_DESCRIPTION,
      parameters: LIST_AGENTS_PARAMS,
      execute: () => Promise.resolve(context.list(caller()))
    },
    {
      name: WAIT_AGENT_TOOL,
      label: '等待新输入',
      description: WAIT_AGENT_TOOL_DESCRIPTION,
      parameters: WAIT_AGENT_PARAMS,
      execute: (args, signal) => context.wait(caller(), validated<WaitAgentArgs>(args).timeout_ms, signal)
    },
    {
      name: INTERRUPT_AGENT_TOOL,
      label: '中止子智能体',
      description: INTERRUPT_AGENT_TOOL_DESCRIPTION,
      parameters: INTERRUPT_AGENT_PARAMS,
      execute: (args, _signal, callId) => Promise.resolve(context.interrupt(caller(), validated<InterruptAgentArgs>(args).to, callId))
    }
  ]
}

// ———— tool-meta 的参数摘要（展示用：一行看出委派了什么）————

function argText(args: unknown, key: string): string | undefined {
  const value = typeof args === 'object' && args !== null ? (args as Record<string, unknown>)[key] : undefined
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function argCount(args: unknown, key: string): number | undefined {
  const value = typeof args === 'object' && args !== null ? (args as Record<string, unknown>)[key] : undefined
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** subagent(type, 任务概要)：对话里的行另有专用配方，这里给通用卡头与搜索索引 */
export function summarizeSubagentArgs(args: unknown): string {
  return `subagent(${argText(args, 'subagent_type') ?? 'general'}, ${argText(args, 'description') ?? ''})`
}

export function summarizeSendMessageArgs(args: unknown): string {
  return `send_message(发给 ${argText(args, 'to') ?? '?'})`
}

export function summarizeListAgentsArgs(): string {
  return 'list_agents()'
}

export function summarizeWaitAgentArgs(args: unknown): string {
  const timeout = argCount(args, 'timeout_ms')
  return timeout === undefined ? 'wait_agent()' : `wait_agent(${Math.round(timeout / 1000)} 秒)`
}

export function summarizeInterruptAgentArgs(args: unknown): string {
  return `interrupt_agent(${argText(args, 'to') ?? '?'})`
}
