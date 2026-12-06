/** 设置页摘要不混淆工具三态与模型双键；裸 id 有歧义时保留未知，而非猜一家提供商。 */
import { expect, it } from 'vitest'
import { agentDisplayName, agentToolsLabel, editableAgent, findAgentModel, modelReference } from '@/features/settings/agents/agent-presentation'
import type { ModelSummary } from '@/env.d'

const model = (provider: string, id: string): ModelSummary => ({ provider, id, name: id, reasoning: false, thinkingLevels: ['off'], contextWindow: 128_000, maxTokens: 4_096 })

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
  expect(agentDisplayName({ ...own, source: 'plugin', name: 'local:code-review:review' })).toBe('review')
})
