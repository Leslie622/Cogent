/** 设置页摘要不混淆工具三态与模型双键；裸 id 有歧义时保留未知，而非猜一家提供商。 */
import { expect, it } from 'vitest'
import { AGENT_THOUGHT_INHERIT, agentDefinitionModelLabel, agentDisplayName, agentToolsLabel, agentThinkingStops, editableAgent, findAgentModel, modelReference } from '@/features/settings/agents/agent-presentation'
import type { ModelSummary } from '@/env.d'

const model = (provider: string, id: string): ModelSummary => ({ provider, id, name: id, reasoning: false, thinkingLevels: ['off'], contextWindow: 128_000, maxTokens: 4_096 })

it('「恢复定义默认」的说明文字取定义自己声明的模型，只声明档位时给档位名，没声明就没有这一行', () => {
  expect(agentDefinitionModelLabel(undefined)).toBeUndefined()
  expect(agentDefinitionModelLabel({ model: 'original/llm', thoughtLevel: 'low' })).toBe('original/llm')
  expect(agentDefinitionModelLabel({ thoughtLevel: 'low' })).toBe('Low')
  expect(agentDefinitionModelLabel({ thoughtLevel: 'ultra' })).toBe('ultra')
})

it('思考档位停靠点以「继承」打头；定义里的档位不受模型支持时原样留在末位并标不可用', () => {
  const reasoner = { ...model('custom/gateway', 'reasoner'), reasoning: true, thinkingLevels: ['off', 'low', 'high', 'max'] as ModelSummary['thinkingLevels'] }
  expect(agentThinkingStops(reasoner, 'high').map(stop => stop.id)).toEqual([AGENT_THOUGHT_INHERIT, 'off', 'low', 'high', 'max'])
  expect(agentThinkingStops(reasoner, 'high').some(stop => stop.invalid)).toBe(false)
  const unsupported = agentThinkingStops(reasoner, 'medium')
  expect(unsupported.map(stop => stop.id)).toEqual([AGENT_THOUGHT_INHERIT, 'off', 'low', 'high', 'max', 'medium'])
  expect(unsupported.at(-1)).toMatchObject({ label: 'Medium', invalid: true })
  expect(agentThinkingStops(reasoner, undefined).map(stop => stop.id)).toEqual([AGENT_THOUGHT_INHERIT, 'off', 'low', 'high', 'max'])
})

it('继承父会话模型时无从对照目录：没有档位只剩「继承」，有档位原样列出且不标不可用；不认识的档位名照样保留', () => {
  expect(agentThinkingStops(undefined, undefined).map(stop => stop.id)).toEqual([AGENT_THOUGHT_INHERIT])
  expect(agentThinkingStops(undefined, 'high').map(stop => [stop.id, stop.invalid])).toEqual([[AGENT_THOUGHT_INHERIT, undefined], ['high', undefined]])
  expect(agentThinkingStops(undefined, 'ultra').map(stop => [stop.id, stop.label, stop.invalid])).toEqual([[AGENT_THOUGHT_INHERIT, '继承', undefined], ['ultra', 'ultra', true]])
})

it('模型限定引用保住 provider 与模型 id 内部的斜杠，裸名只认唯一匹配', () => {
  const gateway = model('custom/gateway', 'org/reasoner')
  const other = model('other', 'org/reasoner')
  expect(modelReference(gateway)).toBe('custom/gateway/org/reasoner')
  expect(findAgentModel(modelReference(gateway), [other, gateway])).toBe(gateway)
  expect(findAgentModel('org/reasoner', [gateway])).toBe(gateway)
  expect(findAgentModel('org/reasoner', [other, gateway])).toBeUndefined()
  expect(findAgentModel('missing', [gateway])).toBeUndefined()
  expect(findAgentModel('inherit', [gateway])).toBeUndefined()
})

it('工具摘要区分继承、显式无工具、有限工具与扣除项', () => {
  expect(agentToolsLabel({})).toBe('全部工具')
  expect(agentToolsLabel({ tools: [] })).toBe('无工具')
  expect(agentToolsLabel({ tools: ['*'] })).toBe('全部工具')
  expect(agentToolsLabel({ tools: ['read', 'grep'] })).toBe('2 个工具')
  expect(agentToolsLabel({ disallowedTools: ['bash'] })).toBe('受限工具')
})

it('插件行显示末段名字，但编辑能力只给自有定义，不给同名只读来源', () => {
  const own = { name: 'review', description: '审查', source: 'user' as const, enabled: true }
  expect(editableAgent(own)).toBe(true)
  expect(editableAgent({ ...own, origin: 'claude' })).toBe(false)
  expect(editableAgent({ ...own, source: 'builtin' })).toBe(false)
  // 项目 .cogent/agents 里的可编辑删除；项目 .claude 的与 Host 明确标了 readonly 的不行
  expect(editableAgent({ ...own, source: 'project' })).toBe(true)
  expect(editableAgent({ ...own, source: 'project', origin: 'claude' })).toBe(false)
  expect(editableAgent({ ...own, source: 'project', readonly: true })).toBe(false)
  expect(agentDisplayName({ ...own, source: 'plugin', name: 'local:code-review:review' })).toBe('Review')
})
