/**
 * 子会话座的策略纯函数（docs/模块/子会话座.md）：工具面求交、档位求值、命名与类型解析、
 * 深度与容量的判定语。零 I/O、零 pi 依赖；service.ts 与 tools.ts 只委托，不在这里重算。
 *
 * 一条不变量贯穿全文件：定义、名字解析与工具白名单都不是授权。子会话的工具面永远是父工具面
 * 的子集（恒定禁用集再扣一层），档位永远是相关方里最严的。
 */
import {
  AGENT_INSTANCE_NAME_PATTERN,
  AGENT_ROOT_NAME,
  type PermissionMode,
  type SubagentStatus,
  type SubagentStopReason
} from '../../../protocol'
import { SUBAGENT_TOOL, type AgentDefinition } from './types'

/**
 * 恒定禁用集，`tools: ['*']` 也不解除：计划是用户与主智能体的契约，子会话没有独立的计划确认面
 * （zcode a4b4445141eb core/subagent/tool-policy.ts:21-26）；产物、附件与清单按父会话登记；
 * app__* 只认活的面板实例。ask_user 不在其中——子会话的提问上浮到父会话面板。
 */
export const FORCED_DISALLOWED_TOOLS: readonly string[] = ['enter_plan', 'submit_plan', 'report_outputs', 'read_attachment', 'todo_write', 'app__*']

/** 工具名匹配：不分大小写；`*` 匹配全部，尾随 `*` 是前缀选择器（mcp__服务__*） */
export function matchesToolPattern(tool: string, pattern: string): boolean {
  const name = tool.toLowerCase()
  const spec = pattern.toLowerCase()
  return spec === '*' || (spec.endsWith('*') ? name.startsWith(spec.slice(0, -1)) : name === spec)
}

export interface ResolveChildToolsInput {
  /** 父会话当前可见的工具名（含委派工具） */
  parentTools: readonly string[]
  definition: Pick<AgentDefinition, 'tools' | 'disallowedTools'>
  /** 深度未到上限才给 subagent；其余四个委派工具不受深度限制（给父会话与同树成员发消息） */
  includeSubagent: boolean
}

/**
 * 子会话工具面 = 父工具面 − 恒定禁用集 − 深度闸门，再过定义的白名单与扣除项。
 * 子会话永远拿不到父没有的工具：白名单里对不上的条目原样返回（unknownTools），由调用方决定是否报错。
 */
export function resolveChildTools(input: ResolveChildToolsInput): { tools: string[]; unknownTools: string[] } {
  const base = input.parentTools.filter((tool) => !FORCED_DISALLOWED_TOOLS.some((pattern) => matchesToolPattern(tool, pattern)))
  const inheritable = input.includeSubagent ? base : base.filter((tool) => tool !== SUBAGENT_TOOL)
  const { tools: whitelist, disallowedTools } = input.definition
  const allowed = (tool: string): boolean => disallowedTools?.every((pattern) => !matchesToolPattern(tool, pattern)) ?? true
  if (whitelist === undefined || whitelist.includes('*')) return { tools: inheritable.filter(allowed), unknownTools: [] }
  return {
    tools: inheritable.filter((tool) => whitelist.some((pattern) => matchesToolPattern(tool, pattern)) && allowed(tool)),
    unknownTools: whitelist.filter((pattern) => pattern !== '*' && !inheritable.some((tool) => matchesToolPattern(tool, pattern)))
  }
}

const STRICTNESS: Record<PermissionMode, number> = { auto: 0, autonomous: 1, ask: 2 }

/** MCP 资源三件：不带 mcp__ 前缀，但能触达任意已连接的服务 */
const MCP_RESOURCE_TOOLS: readonly string[] = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']
const TOOL_SEARCH = 'tool_search'
const isMcpTool = (name: string): boolean => name.startsWith('mcp__')
/**
 * 白名单里可以缺席的工具：在不在取决于运行态而非配置——tool_search 只在父会话有延迟工具时
 * 才注册（cogent-mcp-extension 的 needsSearch）。定义点了名而父会话此刻没有，静默去掉，
 * 不算 unknown；内置 explore 就带着它，没连 MCP 的父会话里也得能启动。
 */
const OPTIONAL_TOOLS: readonly string[] = [TOOL_SEARCH, 'web_fetch', 'web_search']

export interface ChildToolSurfaceInput {
  /** 父会话当前可见的工具名：活动工具 + 已注册的 MCP 工具（MCP 以创建时为准，之后出现的对子会话不可见） */
  parentTools: readonly string[]
  /** 父会话当前可见的 MCP 服务名；mcpServers 收窄时据此报未连接、求要剔除的服务 */
  mcpServers: readonly string[]
  definition: Pick<AgentDefinition, 'tools' | 'disallowedTools' | 'mcpServers'>
  /** 深度未到上限才给 subagent */
  includeSubagent: boolean
}

export interface ChildToolSurface {
  /** 子会话最终可用的工具名（MCP 为精确名）：已扣除恒定禁用集与被收窄的服务，交给 pi 作显式白名单 */
  tools: string[]
  /**
   * 交给 pi 的整体剔除模式（在白名单之前生效）。tools 已经扣干净，这里防的是之后才注册进来的工具：
   * 页面工具只认活的面板实例，没列到的 MCP 服务可能在子会话运行期间才连上
   */
  excludeTools: string[]
  /** 定义点名了、父会话却没有的工具或服务；非空 = 不该启动这次激活（拼错的名单静默生效比报错更糟） */
  unknown: string[]
  /** MCP 面被收窄（mcpServers 限定，或白名单没点到任何 MCP 工具） */
  mcpNarrowed: boolean
}

/**
 * 子会话的完整工具面：resolveChildTools 的求交结果，再补上 MCP 这一层的两条规矩。
 * - pi 的白名单只要不含 mcp__ 条目，MCP 工具就会留在注册表里经 tool_search 可达
 *   （agent-session.ts 的 _isActivatable，2026-12 实读）——白名单没点到 MCP 时整体剔除 mcp__*，
 *   否则「只读探索」能借 tool_search 摸到会写东西的 MCP 工具；
 * - mcpServers 只能收窄：没列到的服务逐个剔除；资源三件能触达任意服务，限定时一并撤下。
 */
export function resolveChildToolSurface(input: ChildToolSurfaceInput): ChildToolSurface {
  const base = resolveChildTools(input)
  const { mcpServers } = input.definition
  const serverExcludes =
    mcpServers === undefined
      ? []
      : input.mcpServers.filter((server) => !mcpServers.includes(server)).map((server) => `mcp__${server}__*`)
  const hasMcp = base.tools.some(
    (tool) => isMcpTool(tool) && !serverExcludes.some((pattern) => matchesToolPattern(tool, pattern))
  )
  const mcpNarrowed = mcpServers !== undefined || !hasMcp
  const excludeTools = hasMcp ? ['app__*', ...serverExcludes] : ['app__*', 'mcp__*']
  const tools = base.tools.filter(
    (tool) =>
      !excludeTools.some((pattern) => matchesToolPattern(tool, pattern)) &&
      !(mcpServers !== undefined && MCP_RESOURCE_TOOLS.includes(tool)) &&
      !(!hasMcp && tool === TOOL_SEARCH)
  )
  return {
    tools,
    excludeTools,
    unknown: [
      ...base.unknownTools.filter((tool) => !OPTIONAL_TOOLS.some((optional) => matchesToolPattern(tool, optional))),
      ...(mcpServers ?? []).filter((server) => !input.mcpServers.includes(server))
    ],
    mcpNarrowed
  }
}

/** 两个档位里较严的一个（auto < autonomous < ask） */
export function strictestMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b
}

export interface ChildPermissionInput {
  /** 激活开始时的父档位与计划开关 */
  parentAtStart: PermissionMode
  planAtStart: boolean
  /** 裁决时的父档位与计划开关 */
  parentNow: PermissionMode
  planNow: boolean
  /** 定义声明的档位与 plan（项目级定义在解析时已剥离） */
  declared?: PermissionMode
  declaredPlan: boolean
}

/**
 * 生效档位 = 激活开始时的父档位、父当前档位、定义声明三者里最严的；计划开关取三者的或。
 * 收紧即时（父调严，下一次裁决就生效）、放宽不追溯（父调宽，在跑的子会话不跟着变）。
 * 两参照都只固定了启动时的值（deepseek 841f76d3c519 subagent/child-agent.ts:236-239 在首个
 * await 前捕获后不追溯），Cogent 把「用户中途收紧」这一向补上。
 */
export function resolveChildPermission(input: ChildPermissionInput): { mode: PermissionMode; planOnly: boolean } {
  const parentBound = strictestMode(input.parentAtStart, input.parentNow)
  return {
    mode: input.declared === undefined ? parentBound : strictestMode(parentBound, input.declared),
    planOnly: input.planAtStart || input.planNow || input.declaredPlan
  }
}

export type AgentNameAllocation = { ok: true; name: string } | { ok: false; error: string }

/**
 * 面向模型的名字在父会话内唯一且永久占用，重名直接拒绝、不自动加后缀（deepseek subagent/names.ts:70-101）：
 * 名字结束后不回收，否则模型可能把消息发给后来同名的新子会话。缺省 agent-<序号>，该序号被
 * 显式占用时顺延。输入先归一（去空白、转小写），模型给 Code-Reviewer 也落在合法形状里。
 */
export function allocateAgentName(requested: string | undefined, taken: ReadonlySet<string>, seq: number): AgentNameAllocation {
  if (requested === undefined) {
    let index = seq
    while (taken.has(`agent-${index}`)) index++
    return { ok: true, name: `agent-${index}` }
  }
  const name = requested.trim().toLowerCase()
  if (name === AGENT_ROOT_NAME) return { ok: false, error: `"${AGENT_ROOT_NAME}" 是主智能体的名字，换一个` }
  if (!AGENT_INSTANCE_NAME_PATTERN.test(name)) {
    return { ok: false, error: `名字 "${requested}" 不合法：小写字母开头，只含小写字母、数字与连字符，最长 32 字符` }
  }
  if (taken.has(name)) return { ok: false, error: `名字 "${name}" 已被现有子会话占用。要接着用它就 send_message，否则换一个名字` }
  return { ok: true, name }
}

/** 缺省类型；subagent 调用不带 subagent_type 时用它 */
export const DEFAULT_AGENT_TYPE = 'general'

export type AgentTypeResolution = { ok: true; definition: AgentDefinition } | { ok: false; error: string }

/**
 * 类型解析（在建会话前，失败即拒绝、不回落）：先按全名精确匹配；插件定义的裸名只在已启用的
 * 插件定义里唯一时作为别名，有歧义时要求限定名。解析不分大小写。
 */
export function resolveAgentType(requested: string | undefined, agents: readonly AgentDefinition[]): AgentTypeResolution {
  const wanted = (requested ?? DEFAULT_AGENT_TYPE).trim().toLowerCase()
  const exact = agents.find((agent) => agent.name.toLowerCase() === wanted)
  if (exact !== undefined) return { ok: true, definition: exact }
  const aliases = wanted.includes(':')
    ? []
    : agents.filter((agent) => agent.source === 'plugin' && agent.name.slice(agent.name.lastIndexOf(':') + 1) === wanted)
  if (aliases.length === 1) return { ok: true, definition: aliases[0] }
  if (aliases.length > 1) {
    return { ok: false, error: `子智能体类型 "${wanted}" 有歧义，请用限定名：${aliases.map((agent) => agent.name).join('、')}` }
  }
  const available = agents.map((agent) => agent.name)
  return { ok: false, error: `未知的子智能体类型 "${wanted}"。可用类型：${available.length > 0 ? available.join('、') : '（无）'}` }
}

/** 准入超限的拒绝语：直接拒绝、不排队，并给出两条出路（deepseek subagent/activation.ts:29-36） */
export function activeLimitMessage(limit: number): string {
  return `子会话数量已达上限 ${limit}，等现有子会话结束，或用现有子会话完成这项工作`
}

/** 深度闸门：当前深度小于上限才能再委派；上限 0 = 禁止委派 */
export function canDelegate(depth: number, maxDepth: number): boolean {
  return depth < maxDepth
}

/**
 * 每次激活是一个独立的改动回合，回合 id 带上激活序号。字符集必须是受管存储与 RPC 认的安全 id
 * （`^[a-zA-Z0-9_-]+$`，见 changes / outputs 的 storage 与 handlers）：早先的 `sub:<id>:<序号>` 带冒号，
 * 改动回合一收尾就被存储拒收，改动清单从未落盘。
 */
export function changeTurnId(childId: string, seq: number): string {
  return `sub-${childId}-${seq}`
}

/** 改动回合 id 里的子会话 id（changeTurnId 的逆运算）；不是子会话的改动回合返回 undefined */
export function childOfChangeTurn(turnId: string): string | undefined {
  return /^sub-(.+)-\d+$/.exec(turnId)?.[1]
}

/** 结束原因 → 子会话状态。看门狗判定的无活动归 failed（没做完，也不是谁主动停的）；Host 退出归 interrupted */
export function statusForStopReason(reason: SubagentStopReason): SubagentStatus {
  switch (reason) {
    case 'completed': return 'completed'
    case 'error': return 'failed'
    case 'inactivity': return 'failed'
    case 'timeout': return 'failed'
    case 'max_turns': return 'max_turns'
    case 'cancelled': return 'interrupted'
    case 'host_restart': return 'interrupted'
  }
}
