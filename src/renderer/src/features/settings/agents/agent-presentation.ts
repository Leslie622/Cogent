/** 子智能体设置的纯呈现：来源、工具摘要、目录模型解析与思考档位停靠点。执行与配置优先级仍由 Host 决定。 */
import { THINKING_LEVEL_LABELS } from '@shared/model-presets'
import { thinkingStops, type ThinkingStop } from '@/components/thinking-slider'
import { agentNameLabel } from '@/lib/subagents'
import type { AgentDefinitionSummary, AgentModelOverride, ModelSummary, ThinkingLevelWithOff } from '@/env.d'

/** 可在页内编辑、删除的定义：自有目录里的（用户目录与项目的 .cogent/agents）；.claude、插件与内置只读 */
export function editableAgent(agent: AgentDefinitionSummary): boolean {
  return agent.readonly !== true && agent.origin !== 'claude' && (agent.source === 'user' || agent.source === 'project')
}

export function agentDisplayName(agent: AgentDefinitionSummary): string {
  // 插件定义只露裸名；首字母大写同对话里的类型名（`agentNameLabel`），id 本身不改
  return agentNameLabel(agent.source === 'plugin' ? agent.name.slice(agent.name.lastIndexOf(':') + 1) : agent.name)
}

export function agentSourceLabel(agent: AgentDefinitionSummary): string | undefined {
  if (agent.origin === 'claude') return agent.source === 'project' ? '项目 · .claude' : '生态 · .claude'
  return agent.source === 'project' ? '项目' : undefined
}

export function agentToolsLabel(agent: Pick<AgentDefinitionSummary, 'tools' | 'disallowedTools'>): string {
  if (agent.tools?.length === 0) return '无工具'
  if (agent.tools === undefined || agent.tools.includes('*')) return agent.disallowedTools?.length ? '受限工具' : '全部工具'
  return `${agent.tools.length} 个工具`
}

/** 与 Host 一样接受 provider/id 或无歧义的裸 id，不因目录更新静默换模型。 */
export function findAgentModel(reference: string | undefined, models: readonly ModelSummary[]): ModelSummary | undefined {
  if (reference === undefined || reference === 'inherit') return undefined
  const qualified = models.filter(model => `${model.provider}/${model.id}` === reference)
  if (qualified.length > 0) return qualified.sort((a, b) => a.provider.length - b.provider.length)[0]
  const bare = models.filter(model => model.id === reference)
  return bare.length === 1 ? bare[0] : undefined
}

export function modelReference(model: ModelSummary): string {
  return `${model.provider}/${model.id}`
}

/** 「继承」在思考档位滑杆上的停靠点 id（与任何档位名都不冲突） */
export const AGENT_THOUGHT_INHERIT = '@inherit'

/** 子智能体的思考档位停靠点：最前是「继承」（跟随父会话当前档位），其后是所选模型支持的档位。
 *  定义里的档位不受所选模型支持时原样留在末位并标警示 —— Host 遇到它会让子会话起不来，
 *  不能像输入框那样悄悄换成首个可用档。未选模型（继承父会话模型）时无从对照目录，只把定义里的档位原样列出。 */
export function agentThinkingStops(model: ModelSummary | undefined, thoughtLevel: string | undefined): ThinkingStop[] {
  const stops: ThinkingStop[] = [
    { id: AGENT_THOUGHT_INHERIT, label: '继承', tone: 0 },
    ...(model === undefined
      ? thoughtLevel === undefined ? [] : thinkingStops([thoughtLevel as ThinkingLevelWithOff])
      : thinkingStops(model.thinkingLevels))
  ]
  if (thoughtLevel === undefined || stops.some(stop => stop.id === thoughtLevel)) return stops
  return [...stops, {
    id: thoughtLevel,
    label: (THINKING_LEVEL_LABELS as Partial<Record<string, string>>)[thoughtLevel] ?? thoughtLevel,
    tone: 0,
    invalid: true
  }]
}

/** 「恢复定义默认」行的说明文字：定义自己声明的模型，只声明档位时给档位名；定义没声明则没有这一行——
 *  那时继承主会话就是默认，不必另给入口。 */
export function agentDefinitionModelLabel(definition: AgentModelOverride | undefined): string | undefined {
  if (definition === undefined) return undefined
  if (definition.model !== undefined) return definition.model
  return definition.thoughtLevel === undefined ? undefined : (THINKING_LEVEL_LABELS as Partial<Record<string, string>>)[definition.thoughtLevel] ?? definition.thoughtLevel
}
