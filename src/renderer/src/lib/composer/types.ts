/**
 * 输入区命令与技能实体的共享类型定义。
 * 约束：实体通过编辑器原子节点写入 Draft.entities，纯文本不触发任何命令或技能展开。
 */
import type { McpPromptInfo } from '@shared/mcp'
import type { AgentColor } from '@shared/renderer-contracts'
import type { ComposerEntity } from '@shared/workspace-context'
export { ENTITY_SENTINEL, isComposerEntity, type ComposerEntity, type InsertedCommandName } from '@shared/workspace-context'

export type BuiltinCommandName =
  | 'plan'
  | 'new'
  | 'mode'
  | 'rename'
  | 'settings'
  | 'compact'
  | 'continue'
  | 'init'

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
  | { kind: 'action'; action: 'plan' | 'new' | 'mode-ask' | 'mode-auto' | 'mode-autonomous' | 'rename' | 'settings' | 'im' }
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

/** 复制和纯文字降级保留可读标签。 */
export function composerEntityText(entity: ComposerEntity): string {
  switch (entity.kind) {
    case 'skill': return '$' + entity.name
    case 'command': return '/' + entity.name
    case 'mcp-resource': return '@' + entity.server + ':' + entity.name
    case 'mcp-prompt': return '/mcp:' + entity.server + ':' + entity.name
    case 'context-ref': return '「' + entity.label + '」'
    case 'workspace-reference': return '「' + entity.reference.label + '」'
  }
}
