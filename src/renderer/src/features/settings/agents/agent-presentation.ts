/** 子智能体设置的纯呈现：来源、工具摘要与目录模型解析。执行与配置优先级仍由 Host 决定。 */
import type { AgentDefinitionSummary, ModelSummary } from '@/env.d'

export function editableAgent(agent: AgentDefinitionSummary): boolean {
  return agent.source === 'user' && agent.origin !== 'claude' && agent.readonly !== true
}

export function agentDisplayName(agent: AgentDefinitionSummary): string {
  return agent.source === 'plugin' ? agent.name.slice(agent.name.lastIndexOf(':') + 1) : agent.name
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
