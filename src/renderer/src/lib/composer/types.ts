/**
 * 输入区命令与技能实体的共享类型定义。
 * 约束：实体通过编辑器原子节点写入 Draft.entities，纯文本不触发任何命令或技能展开。
 */
import type { McpPromptInfo } from '@shared/mcp'
import type { AgentColor } from '@shared/renderer-contracts'

/** 编辑器与草稿中占位哨兵字符（与 entities 数组按出现序一一对应） */
export const ENTITY_SENTINEL = '\uFFFC'

export type BuiltinCommandName =
  | 'plan'
  | 'new'
  | 'mode'
  | 'rename'
  | 'settings'
  | 'compact'
  | 'continue'
  | 'init'

export type InsertedCommandName = 'compact' | 'continue' | 'init'

export type ComposerEntity =
  | {
      id: string
      kind: 'skill'
      name: string
      scope: 'user' | 'project' | 'bundled'
      eco?: boolean
      /** 插件技能：来源插件身份与限定引用（提交时透传给 agent.submit.skills） */
      pluginId?: string
      ref?: string
    }
  | {
      id: string
      kind: 'command'
      name: InsertedCommandName
      mode: 'standalone' | 'prompt'
    }
  | { id: string; kind: 'mcp-resource'; name: string; server: string; uri: string }
  | { id: string; kind: 'mcp-prompt'; name: string; server: string; arguments?: Record<string, string> }
  /** MCP Apps 面板划词/选区引用（ui/update-model-context）：可见、可删、带来源/锚点；提交时以 <context> 块附在正文后 */
  | { id: string; kind: 'context-ref'; label: string; server: string; resourceUri: string; anchor?: string; content: string }

export type TriggerKind = '/' | '$' | '@'

export interface ActiveTrigger {
  kind: TriggerKind
  /** 去掉前导触发符后的查询文本 */
  query: string
  /** 触发符在当前文本节点中的起始偏移 */
  start: number
  /** 查询串在当前文本节点中的结束偏移（光标位置） */
  end: number
  /** 触发词所在文本节点的 key；Esc 抑制签名用它区分重新输入的新触发词实例，避免同形签名永久拦截 */
  anchorKey?: string
}

export type SlashCommandExecution =
  /** 选中即执行 UI/会话动作：删除触发词，保留已有正文、技能与附件，不自动发送 */
  | { kind: 'action'; action: 'plan' | 'new' | 'mode-ask' | 'mode-auto' | 'mode-autonomous' | 'rename' | 'settings' }
  /** 只能单独发送的会话控制命令：在输入区插入独占命令实体，提交时走专用控制 RPC */
  | { kind: 'standalone'; name: 'compact' | 'continue'; acceptsArgs: boolean }
  /** 可随正文/技能一起发送的 Prompt 型命令：在输入区插入命令实体，提交时随 agent.submit 展开 */
  | { kind: 'prompt'; name: 'init' }

export interface SlashCommandDef {
  id: string
  /** 展示标签，如 /compact、/mode auto */
  label: string
  /** 简短中文说明 */
  description: string
  /** 模糊搜索关键词（含中英文别名） */
  keywords: readonly string[]
  /** 可选参数提示，仅用于面板展示 */
  argumentHint?: string
  /** 标记是否仅支持单独发送，用于在面板中给出明确徽标 */
  standaloneOnly?: boolean
  execution: SlashCommandExecution
}

export interface ComposerSuggestionItem {
  id: string
  group: 'command' | 'agent' | 'skill' | 'mcp-prompt' | 'mcp-resource'
  label: string
  description: string
  /** 右侧来源或行为徽标（如「项目」「用户」「生态」「仅单独发送」「快捷操作」） */
  badge?: string
  argumentHint?: string
  keywords: readonly string[]
  payload:
    | { kind: 'command'; command: SlashCommandDef }
    /** 子智能体类型：color 是定义声明的身份色（候选行的脸谱用它，缺省色由呈现侧按 name 求值） */
    | { kind: 'agent'; name: string; color?: AgentColor }
    | { kind: 'skill'; name: string; scope: 'user' | 'project' | 'bundled'; eco?: boolean; pluginId?: string; ref?: string }
    | { kind: 'mcp-resource'; name: string; server: string; uri: string }
    | { kind: 'mcp-prompt'; prompt: McpPromptInfo }
}

/**
 * 候选面板的分组：键的书写序即展示序，值是分组标题。键集必须覆盖 ComposerSuggestionItem['group']
 * （漏登记在编译期报错，不会等到面板按组归并时才炸）；面板的分组表与过滤排序都从这里取。
 */
export const SUGGESTION_GROUPS = {
  command: '命令',
  agent: '子智能体',
  skill: '技能',
  'mcp-prompt': 'MCP 提示词',
  'mcp-resource': 'MCP 资源'
} satisfies Record<ComposerSuggestionItem['group'], string>

// Object.keys 的返回类型是 string[]（TS 的已知盲点），键集由上面的 satisfies 钉死，断言收窄
export const SUGGESTION_GROUP_ORDER = Object.keys(SUGGESTION_GROUPS) as ComposerSuggestionItem['group'][]

export function isComposerEntity(value: unknown): value is ComposerEntity {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<ComposerEntity>
  if (typeof item.id !== 'string' || item.id.length === 0) return false
  if (item.kind === 'skill') {
    return (
      typeof item.name === 'string' &&
      item.name.length > 0 &&
      (item.scope === 'user' || item.scope === 'project' || item.scope === 'bundled') &&
      (item.eco === undefined || typeof item.eco === 'boolean') &&
      (item.pluginId === undefined || typeof item.pluginId === 'string') &&
      (item.ref === undefined || typeof item.ref === 'string')
    )
  }
  if (item.kind === 'command') {
    return (
      (item.name === 'compact' || item.name === 'continue' || item.name === 'init') &&
      (item.mode === 'standalone' || item.mode === 'prompt')
    )
  }
  if (item.kind === 'mcp-resource') return typeof item.name === 'string' && item.name !== '' &&
    typeof item.server === 'string' && item.server !== '' && typeof item.uri === 'string' && item.uri !== ''
  if (item.kind === 'context-ref') return typeof item.label === 'string' && typeof item.server === 'string' && typeof item.resourceUri === 'string' && typeof item.content === 'string' && (item.anchor === undefined || typeof item.anchor === 'string')
  if (item.kind === 'mcp-prompt') {
    const args: unknown = item.arguments
    return typeof item.name === 'string' && item.name !== '' && typeof item.server === 'string' && item.server !== '' &&
      (args === undefined || (typeof args === 'object' && args !== null &&
        !Array.isArray(args) && Object.values(args).every(value => typeof value === 'string')))
  }
  return false
}

/** 原始输入与复制文本保留可读标签，真正的资源/提示词由结构化引用决定。 */
export function composerEntityText(entity: ComposerEntity): string {
  switch (entity.kind) {
    case 'skill': return `$${entity.name}`
    case 'command': return `/${entity.name}`
    case 'mcp-resource': return `@${entity.server}:${entity.name}`
    case 'mcp-prompt': return `/mcp:${entity.server}:${entity.name}`
    case 'context-ref': return `「${entity.label}」`
  }
}
