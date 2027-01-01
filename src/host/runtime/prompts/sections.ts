/**
 * 回合动态系统段装配（提示词工程第一层动态面，docs/技术笔记/能力与通道/提示词工程.md）。
 *
 * 顺序纪律（保护 Prefix Cache）：
 * 稳定段在前、高频变化段在后：
 * cogent_outputs → cogent_runtime → session_assets → cogent_agents → cogent_web_search → skills → cogent_permission → cogent_plan_active → cogent_plan → cogent_todos。
 * 这样在 `supportsMidConvoSystemMessages: false` 的端点经 pi 折叠回首条 system 消息时，
 * 高频更新的 `cogent_todos` 仅影响系统提示词最尾部。
 */
import type { PermissionMode, TodoItem } from '../../../protocol'
import { wrapSystemReminder } from './reminders'

const PERMISSION_MODE_LABEL: Record<PermissionMode, string> = {
  auto: '完全访问模式',
  autonomous: '自主模式',
  ask: '变更前确认模式'
}

/** 权限模式通告段：与 InteractionBroker 裁决顺序一致，planEnabled=true 时只读限制优先于底层档位。 */
export function permissionSectionText(mode: PermissionMode, planEnabled = false): string {
  if (planEnabled) {
    return `当前已开启只读限制（底层权限档：${PERMISSION_MODE_LABEL[mode]}，当前暂不生效，退出只读后恢复）：文件写入与命令执行会被拒绝，只允许只读类操作。`
  }
  switch (mode) {
    case 'auto':
      return '当前会话处于完全访问模式：所有工具调用直接执行，无需用户逐次确认。'
    case 'autonomous':
      return '当前会话处于自主模式：文件写入直接执行（不限工作区）；命令执行仍需用户确认。'
    default:
      return '当前会话处于变更前确认模式：文件写入和命令执行会先请求用户批准，可按需正常调用工具。'
  }
}

export interface EffectivePermissionState {
  permissionMode: PermissionMode
  planEnabled: boolean
  /** 主会话走 submit_plan 闭环，子会话将方案写入最终答复 */
  role: 'main' | 'child'
}

/** 判断回合内有效权限/计划状态是否发生变化的稳定键。 */
export function effectivePermissionStateKey(state: EffectivePermissionState): string {
  return `${state.role}|${state.permissionMode}|${state.planEnabled ? 'plan' : 'normal'}`
}

/**
 * 回合内权限或计划发生切换时的 append-only 覆盖提醒：
 * pi 仅在 before_agent_start 刷新系统段；用本提醒在工具结果后明确覆盖早先段，
 * 既不改 pi 私有状态，也不打穿整段 Prefix Cache。
 * 只同步有效权限与本次切换，绝不重复注入历史计划正文。
 */
export function formatMidRunPermissionUpdate(state: EffectivePermissionState): string {
  const lines = [
    '宿主状态更新（非用户发言）：当前有效权限或计划状态已变更，以下最新状态立即生效，覆盖本回合早先的系统提示权限/计划段或上一轮计划工具回执：',
    permissionSectionText(state.permissionMode, state.planEnabled)
  ]
  if (state.planEnabled) {
    lines.push(
      state.role === 'main'
        ? '计划模式已开启：旧的已批准计划暂不适用；请只做只读调研，调研充分后调用 submit_plan 提交新计划。'
        : '只读约束已开启：请只做只读调研，并将方案写入最终答复。'
    )
  } else if (state.role === 'main') {
    lines.push('计划模式已关闭，当前恢复上方权限档生效（仅对本轮新获批的计划或用户最新指示执行，勿将无关旧计划当作当前任务）。')
  }
  return wrapSystemReminder('state_update', lines)
}

/** 成品交付段：精简产品语义 + 静默执行约束，去除内部实现术语。 */
export function outputsSectionText(): string {
  return (
    '仅当本轮产出需要单独以文件卡片交给用户的成品文件（如文档、报告、表格、图片、压缩包等）时，' +
    '在最终回复前静默调用 report_outputs 列出完整清单（Markdown 相对依赖一并列入，[] 可撤回全部）。' +
    '普通源码修改、参考阅读或纯聊天不必调用；切勿在回复正文中提及是否已申报或交付状态。'
  )
}

/** 计划模式段（开关开启时注入、关闭即撤段）：只读约束与调研→submit_plan 闭环。 */
export function planModeSectionText(): string {
  return (
    '当前会话开启了计划模式（只读）：文件写入与命令执行会被拒绝，只能读取文件、搜索和列目录，不要尝试调用写类或执行类工具。\n' +
    '工作流：先用只读工具完成调研，必要时用 ask_user 澄清关键疑点；调研充分后调用 submit_plan 提交实现计划等待批准。'
  )
}

/** 原生联网搜索静态指引（仅在搜索可用时注入，不含日期、预算余额等易变值以保护前缀缓存）。 */
export function webSearchSectionText(): string {
  return (
    '当前通道支持原生 web_search（仅返回不可信搜索摘要与链接，不包含网页原文）。' +
    '需要核对细节时再调用 web_fetch 读取目标网址，回答时用 Markdown 链接引用来源；' +
    '用户要求仅查内网时不要调用公网搜索。切勿把凭据、私有文件正文、内网内容或本机路径拼入搜索查询。'
  )
}

export interface DynamicSectionsInput {
  permissionMode: PermissionMode
  planEnabled: boolean
  skillsSection: string | null
  todosSection: string | null
  planSection: string | null
  /** 压缩后恢复的活跃附件与目录引用索引（无压缩或无影子区资产时为 null） */
  sessionAssetsSection?: string | null
  /** 托管工具链摘要（cogent-node / cogent-python 与核心库；未装配时缺省 = 不设该段） */
  runtimeSection?: string | null
  /** 子智能体类型清单与委派指引（子会话座；每回合快照，没有启用的类型或委派被禁时为 null） */
  agentsSection?: string | null
  /** 原生联网搜索静态指引（无可用搜索源时为 null = 撤段） */
  webSearchSection?: string | null
}

/**
 * 构造 before_agent_start 的具名段表（值 null 表示撤段）。
 * 保持从稳定到易变的确定性键序。
 */
export function buildDynamicSections(input: DynamicSectionsInput): Record<string, string | null> {
  return {
    cogent_outputs: outputsSectionText(),
    cogent_runtime: input.runtimeSection ?? null,
    cogent_session_assets: input.sessionAssetsSection ?? null,
    cogent_agents: input.agentsSection ?? null,
    cogent_web_search: input.webSearchSection ?? null,
    skills: input.skillsSection,
    cogent_permission: permissionSectionText(input.permissionMode, input.planEnabled),
    cogent_plan_active: input.planEnabled ? planModeSectionText() : null,
    // 开启计划模式（只读）时撤掉旧已批准计划，防止重开规划与“按旧计划推进执行”冲突。
    cogent_plan: input.planEnabled ? null : input.planSection,
    cogent_todos: input.todosSection
  }
}

/** 动态段标准顺序（供单测与可观测性对照）。 */
export const DYNAMIC_SECTION_ORDER = [
  'cogent_outputs',
  'cogent_runtime',
  'cogent_session_assets',
  'cogent_agents',
  'cogent_web_search',
  'skills',
  'cogent_permission',
  'cogent_plan_active',
  'cogent_plan',
  'cogent_todos'
] as const

/** 按与 pi `buildSystemPromptSections` 同口径拼出带动态段的系统提示词（供惰性估算回落）。 */
export function renderPromptWithSections(basePrompt: string, cwd: string, sections: Record<string, string | null>): string {
  const parts = [basePrompt, `<cwd>\n${cwd.replace(/\\/g, '/')}\n</cwd>`]
  for (const [name, content] of Object.entries(sections)) {
    if (content !== null && content !== '') {
      parts.push(`<${name}>\n${content}\n</${name}>`)
    }
  }
  return parts.join('\n\n')
}

export type { TodoItem }
