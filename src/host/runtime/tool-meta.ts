/**
 * 工具名策略 + 静态元数据表（Cogent 侧投影）。
 *
 * pi 的 AgentTool 不带"风险类别"（内置 8 工具均未设 annotations，决定 28 勘误：
 * ToolAnnotations 作审批分级输入的上游前提不成立）——ToolKind 是 Cogent 的
 * 产品语义 + 协议兼容投影（tool.* 事件与 ToolCallRecord 都带 kind），本表是
 * 唯一 kind 源。静态表而非活工具实例的原因：历史回查投影（toChatMessages）
 * 在未装配内核的惰性会话上也要用（那时没有工具实例可查）。
 *
 * 命名映射：v1 旧转录的 glob → pi find；默认执行工具跨平台统一 Bash。
 * glob 与 powershell 名保留为历史条目，供旧转录投影。
 */
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool
} from '@earendil-works/pi-coding-agent'
import { interactToolDeclarations, summarizeAskUserArgs, summarizeRequestSecretArgs, summarizeTodoWriteArgs } from './interact-tools'
import type { ToolKind } from '../../protocol'
import { browserLabels, HTML_PREVIEW_TOOL_NAME, HTML_RENDER_TOOL_NAME, WORKSPACE_STATUS_TOOL } from '../../protocol'
import { attachmentToolDeclaration } from './attachments/read-tool'
import { outputToolDeclaration } from './outputs/tool'
import {
  delegationToolDeclarations,
  summarizeInterruptAgentArgs,
  summarizeListAgentsArgs,
  summarizeSendMessageArgs,
  summarizeSubagentArgs,
  summarizeWaitAgentArgs
} from './subagents/tools'
import { skillToolDeclaration, summarizeSkillArgs } from './skills/tool'
import { SHELL_LIST_TOOL, SHELL_OUTPUT_TOOL, SHELL_STOP_TOOL, shellToolDeclarations } from './shells/tools'
import { WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from './web/types'
import { sanitizeWebUrl } from './web/redact'

/** 全平台默认 shell 工具名（allowlist 与元数据表共用） */
export const SHELL_TOOL_NAME = 'bash'

/**
 * 会话工具集（pi 内置 8 选 7）：createAgentSession 的 tools allowlist ——
 * 显式列表替换 pi 默认（read/bash/edit/write），七件跨平台同形。
 */
export const COGENT_TOOL_NAMES: string[] = [
  'read',
  SHELL_TOOL_NAME,
  'edit',
  'write',
  'grep',
  'find',
  'ls'
]

/**
 * MCP 工具的 allowlist 追加项（阶段 4a）：pi 的 `tools` 显式列表会过滤
 * 扩展注册的工具 —— 未列名的 direct MCP 工具注册但不激活（agent-session.js
 * `_isActivatable`：allowlist 不匹配的 mcp__ 名只有非 direct 档才可激活）。
 * `mcp__*` 通配放行全部 server 工具；资源三件（pi extensions/mcp/resources
 * 按带资源 server 的 exposure 注册）单独列名 —— 它们不带 mcp__ 前缀。
 */
/** 办公生产工具名；执行归 OfficeRuntimeOwner，候选/证据仍由 Office 领域持有。 */
export const OFFICE_TOOL_NAMES = ['office_convert', 'office_render', 'office_recalculate', 'office_prepare', 'office_review', 'office_print_html', 'office_update_fields'] as const

export const MCP_TOOL_ALLOWLIST: string[] = [
  'mcp__*',
  'tool_search',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  // MCP Apps 页面工具（插件座 §5.4）：握手 tools/list 登记后由 SessionManager 延迟 registerTool；
  // 创建会话时只放行白名单，不预注册（未登记即调用会被 pi 工具查找直接拒绝）
  'app__*',
  // 办公生产工具：白名单先放行，技能加载后 pi.registerTool 延迟注册
  ...OFFICE_TOOL_NAMES
]

/** JSON.stringify 的摘要素写：参数对象 → `k1, k2=v2` 一行（值截断防长路径刷屏） */
export function summarizeArgs(name: string, args: unknown): string {
  if (typeof args !== 'object' || args === null) return `${name}()`
  const parts = Object.values(args).map((value) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text.length > 60 ? `${text.slice(0, 60)}…` : text
  })
  return `${name}(${parts.join(', ')})`
}

/** 可视化工具的参数里是整页 HTML，不进摘要；只留输入方式、宽度与标题。 */
function htmlRenderSummary(name: string, args: unknown, detail: (args: Record<string, unknown>) => string): string {
  const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}
  const extra = detail(record)
  return `${name}(${[typeof record.path === 'string' ? '文件' : '内联', ...(extra === '' ? [] : [extra])].join(', ')})`
}

/**
 * 静态元数据表：工具名 → { kind, 摘要 }。kind 与摘要不随会话变化。
 * 历史条目（glob）只为旧转录投影服务，不在 COGENT_TOOL_NAMES 里。
 */
const TOOL_METAS: Record<string, { kind: ToolKind; summarize: (args: unknown) => string }> = {
  browser_observe: { kind: 'read', summarize: () => browserLabels.browser_observe },
  browser_act: { kind: 'exec', summarize: () => browserLabels.browser_act },
  browser_verify: { kind: 'read', summarize: () => browserLabels.browser_verify },
  browser_evaluate: { kind: 'exec', summarize: () => browserLabels.browser_evaluate },
  [WORKSPACE_STATUS_TOOL]: { kind: 'read', summarize: () => '查看工作区标签' },
  tool_search: { kind: 'read', summarize: (a) => summarizeArgs('tool_search', a) },
  report_outputs: { kind: 'read', summarize: () => 'report_outputs(交付清单)' },
  // 对话内 HTML 可视化：不改用户源文件，文件读取仍走既有来源授权 → read 档（计划模式可用）；
  // 两工具都是 model-only，发布都要经过公开 afterToolCall 的最终确认
  [HTML_PREVIEW_TOOL_NAME]: { kind: 'read', summarize: (a) => htmlRenderSummary('html_preview', a, (args) => typeof args.width === 'number' ? `${args.width}px` : '') },
  [HTML_RENDER_TOOL_NAME]: { kind: 'read', summarize: (a) => htmlRenderSummary('html_render', a, (args) => typeof args.title === 'string' && args.title.trim() !== '' ? args.title : '') },
  read_attachment: { kind: 'read', summarize: (a) => summarizeArgs('read_attachment', a) },
  skill: { kind: 'read', summarize: summarizeSkillArgs },
  read: { kind: 'read', summarize: (a) => summarizeArgs('read', a) },
  grep: { kind: 'read', summarize: (a) => summarizeArgs('grep', a) },
  find: { kind: 'read', summarize: (a) => summarizeArgs('find', a) },
  ls: { kind: 'read', summarize: (a) => summarizeArgs('ls', a) },
  write: { kind: 'write', summarize: (a) => summarizeArgs('write', a) },
  edit: { kind: 'edit', summarize: (a) => summarizeArgs('edit', a) },
  [SHELL_LIST_TOOL]: { kind: 'read', summarize: () => 'shell_list()' },
  [SHELL_OUTPUT_TOOL]: { kind: 'read', summarize: (a) => summarizeArgs(SHELL_OUTPUT_TOOL, a) },
  [SHELL_STOP_TOOL]: { kind: 'exec', summarize: (a) => summarizeArgs(SHELL_STOP_TOOL, a) },
  [WEB_FETCH_TOOL_NAME]: {
    kind: 'read',
    summarize: (a) => {
      const url = typeof a === 'object' && a !== null ? (a as { url?: unknown }).url : undefined
      if (typeof url !== 'string' || url.trim() === '') return `${WEB_FETCH_TOOL_NAME}()`
      const clean = sanitizeWebUrl(url.trim())
      return `${WEB_FETCH_TOOL_NAME}(${clean.length > 80 ? `${clean.slice(0, 80)}…` : clean})`
    }
  },
  [WEB_SEARCH_TOOL_NAME]: {
    kind: 'read',
    summarize: (a) => {
      const queries = typeof a === 'object' && a !== null ? (a as { queries?: unknown }).queries : undefined
      if (!Array.isArray(queries) || queries.length === 0) return `${WEB_SEARCH_TOOL_NAME}()`
      return `${WEB_SEARCH_TOOL_NAME}(${queries.length} 条查询)`
    }
  },
  bash: {
    kind: 'exec',
    summarize: (a) => {
      const record = typeof a === 'object' && a !== null ? (a as Record<string, unknown>) : {}
      if (record.run_in_background === true) {
        const timeout = typeof record.timeout === 'number' ? `, timeout=${record.timeout}s` : ''
        const command = typeof record.command === 'string' ? (record.command.length > 60 ? `${record.command.slice(0, 60)}…` : record.command) : ''
        return `bash[后台运行，可能跨回合存活${timeout}](${command})`
      }
      return summarizeArgs('bash', a)
    }
  },
  powershell: { kind: 'exec', summarize: (a) => summarizeArgs('powershell', a) },
  // MCP 资源三件（pi extensions/mcp/resources.ts，带资源的 server 连上时按其
  // exposure 注册）：只读拉取 server 资源，read 档放行
  list_mcp_resources: { kind: 'read', summarize: (a) => summarizeArgs('list_mcp_resources', a) },
  list_mcp_resource_templates: { kind: 'read', summarize: (a) => summarizeArgs('list_mcp_resource_templates', a) },
  read_mcp_resource: { kind: 'read', summarize: (a) => summarizeArgs('read_mcp_resource', a) },
  // 办公生产三工具（插件座 §6.2）：均只读已授权输入；render 返回 PNG（受像素/字节上限与决定 38
  // 识图模态校验），convert / recalculate 只写 Host 私有临时输出目录、不改写工作区文件 → read 档
  //（计划模式可用；把临时产物写入工作区目标路径仍走既有写/执行审批）
  office_convert: { kind: 'read', summarize: (a) => summarizeArgs('office_convert', a) },
  office_render: { kind: 'read', summarize: (a) => summarizeArgs('office_render', a) },
  office_recalculate: { kind: 'read', summarize: (a) => summarizeArgs('office_recalculate', a) },
  office_update_fields: { kind: 'read', summarize: (a) => summarizeArgs('office_update_fields', a) },
  office_prepare: { kind: 'read', summarize: (a) => summarizeArgs('office_prepare', a) },
  office_print_html: { kind: 'read', summarize: (a) => summarizeArgs('office_print_html', a) },
  office_review: { kind: 'read', summarize: (a) => summarizeArgs('office_review', a) },
  // 交互座（4c）：会话内交互工具，无文件/进程副作用 → read 档（审批链放行，
  // plan 档可用 —— 清单维护/澄清提问/方案提交正是 plan 工作流的组成；挂起
  // 交互的"审批"是工具自身的面板，不走工具执行审批）
  todo_write: { kind: 'read', summarize: summarizeTodoWriteArgs },
  ask_user: { kind: 'read', summarize: summarizeAskUserArgs },
  enter_plan: { kind: 'read', summarize: () => 'enter_plan()' },
  submit_plan: { kind: 'read', summarize: () => 'submit_plan(方案)' },
  request_secret: { kind: 'read', summarize: summarizeRequestSecretArgs },
  // 子会话座（5 件）：委派、发信、中止本身不改文件与进程，风险在各次子调用上逐项过审批
  // → read 档，计划模式下可用（zcode 把 Agent、SendMessage 声明只读，设计 07:650）
  subagent: { kind: 'read', summarize: summarizeSubagentArgs },
  send_message: { kind: 'read', summarize: summarizeSendMessageArgs },
  list_agents: { kind: 'read', summarize: summarizeListAgentsArgs },
  wait_agent: { kind: 'read', summarize: summarizeWaitAgentArgs },
  interrupt_agent: { kind: 'read', summarize: summarizeInterruptAgentArgs },
  // 历史名（v1 旧转录）：glob，kind 同只读
  glob: { kind: 'read', summarize: (a) => summarizeArgs('glob', a) }
}

/** 工具名 → 元数据；未知名字（盘上旧转录的历史名）返回 undefined，调用方按只读兜底。
    MCP 工具（mcp__<server>__<tool>，阶段 4a）不在静态表 —— 名字运行时才知道，
    前缀判别后投影 exec 档（决定 28 审批链：默认 ask，autonomous 下仍逐次询问 ——
    未经用户配置的第三方工具保守起步，见 docs/模块/MCP座.md）。
    annotations 分级（readOnlyHint→低风险，zcode 手法）实施时验证结果：pi 的
    beforeToolCall 载荷（pi-agent-core types.ts BeforeToolCallContext）只有
    assistantMessage/toolCall/args/context，不带工具定义 —— 拿不到 annotations，
    首版统一 exec 档，降级映射列后续（工具注册表查询钩子）。 */
export function toolMeta(name: string): { kind: ToolKind; summarize: (args: unknown) => string } | undefined {
  if (name.startsWith('mcp__')) {
    return { kind: 'exec', summarize: (a) => summarizeArgs(name, a) }
  }
  // MCP Apps 页面工具：保守按 exec 档起步，彻底切断未知页面工具落入 read 兜底放行的路径；
  // 真实分级由 SessionManager.decideApproval 查活实例元信息后决定（§5.4）
  if (name.startsWith('app__')) {
    return { kind: 'exec', summarize: (a) => summarizeArgs(name, a) }
  }
  return TOOL_METAS[name]
}

/** 判定呈现种类时要读的 MCP 工具注解（与 mcpRuntime.getToolMeta 的返回形状相容） */
export interface ToolAnnotationKind {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}

/**
 * 执行事件的工具种类，主会话的事件转译与子会话的过程直播共用：给了 MCP 元信息就看它的注解
 * （readOnlyHint 且非 destructive 才算 read），否则查静态表，未知名字按只读兜底。
 */
export function toolKindOf(name: string, mcp: ToolAnnotationKind | undefined): ToolKind {
  if (mcp === undefined) return toolMeta(name)?.kind ?? 'read'
  return mcp.annotations?.readOnlyHint === true && mcp.annotations.destructiveHint !== true ? 'read' : 'exec'
}

/**
 * 重建会话工具集的模型侧声明（name/description/parameters）—— 供上下文明细
 * 的 toolDefs 段估算：pi 的工具 schema 不进会话树，估算时按同一构造
 * 函数现建（确定性：同版本同 schema），与请求里 toolsAdded 的形状同源。
 * 声明对象不嵌 cwd（cwd 只进执行闭包），无需传根。
 * extra 是按运行环境才有的工具声明（如仅桌面壳注册的可视化工具），由调用方按装配情况给出。
 */
export function toolDeclarations(extra: ReadonlyArray<{ name: string; description: string; parameters: unknown }> = []): Array<{ name: string; description: string; parameters: unknown }> {
  const tools = [createReadTool(''), createBashTool(''), createEditTool(''), createWriteTool(''), createGrepTool(''), createFindTool(''), createLsTool('')]
  return [
    ...tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    ...interactToolDeclarations(),
    ...delegationToolDeclarations(),
    attachmentToolDeclaration(), outputToolDeclaration(), skillToolDeclaration(),
    ...shellToolDeclarations(),
    ...extra
  ]
}
