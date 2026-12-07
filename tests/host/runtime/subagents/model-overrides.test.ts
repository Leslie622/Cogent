/** 设置页模型覆盖在 Host 求值：来源隔离、升级、清除与持久化失败，不借 renderer 配置参与运行。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'

const roots: string[] = []
const rootOf = () => { const root = mkdtempSync(join(tmpdir(), 'cogent-agent-model-')); roots.push(root); return root }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const place = (dir: string, name: string, fields = '') => {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${name}.md`)
  writeFileSync(file, `---\ndescription: 专职审查\n${fields}---\n\n审查正文\n`)
  return file
}

it('内置覆盖随重启、启停和上限修改保留；列表与回合快照一致，清除后恢复继承', () => {
  const root = rootOf()
  const registry = new AgentRegistry(root)
  registry.setModelOverride({ name: 'explore', model: 'custom/gateway/model-x', thoughtLevel: 'high' })
  expect(registry.list().agents.find(agent => agent.name === 'explore')).toMatchObject({ model: 'custom/gateway/model-x', thoughtLevel: 'high', modelOverride: { model: 'custom/gateway/model-x', thoughtLevel: 'high' } })
  // 内置没声明模型：有覆盖也不下发 definitionModel，设置页不给「恢复定义默认」——继承就是它的默认
  expect(registry.list().agents.find(agent => agent.name === 'explore')).not.toHaveProperty('definitionModel')
  const snapshot = registry.snapshot([])
  registry.setEnabled('general', false)
  registry.updateConfig({ limits: { maxDepth: 2 } })
  const restored = new AgentRegistry(root)
  expect(restored.snapshot([]).agents.find(agent => agent.name === 'explore')).toMatchObject({ model: 'custom/gateway/model-x', thoughtLevel: 'high' })
  restored.setModelOverride({ name: 'explore' })
  expect(restored.snapshot([]).agents.find(agent => agent.name === 'explore')).not.toHaveProperty('model')
  expect(snapshot.agents.find(agent => agent.name === 'explore')).toMatchObject({ model: 'custom/gateway/model-x' })
  expect(restored.list().agents.find(agent => agent.name === 'explore')).not.toHaveProperty('modelOverride')
})

it('未声明模型的只读定义切回 inherit 时清掉冗余覆盖，兼容忽略盘上遗留的 bare inherit', () => {
  const root = rootOf()
  const registry = new AgentRegistry(root)
  registry.setModelOverride({ name: 'general', model: 'custom/gateway/model-x', thoughtLevel: 'high' })
  registry.setModelOverride({ name: 'general', model: 'inherit' })
  expect(registry.getConfig().modelOverrides).toEqual({})
  expect(registry.list().agents.find(agent => agent.name === 'general')).not.toHaveProperty('modelOverride')

  const raw = JSON.parse(readFileSync(join(root, 'agents.json'), 'utf8')) as Record<string, unknown>
  raw.modelOverrides = { '["builtin","explore"]': { model: 'inherit' } }
  writeFileSync(join(root, 'agents.json'), JSON.stringify(raw))
  const reloaded = new AgentRegistry(root)
  expect(reloaded.list().agents.find(agent => agent.name === 'explore')).not.toHaveProperty('modelOverride')
})

it('插件覆盖跟稳定限定名，升级目录不丢；重置恢复文件模型，显式 inherit 不吃原档位', () => {
  const root = rootOf()
  let version = 'v1'
  for (const name of ['v1', 'v2']) place(join(root, name, 'agents'), 'review', 'model: original/llm\nthoughtLevel: low\n')
  const registry = new AgentRegistry(root, { pluginRoots: () => [{ pluginId: 'plugin:code', dir: join(root, version, 'agents') }] })
  const original = readFileSync(join(root, 'v1', 'agents', 'review.md'), 'utf8')
  registry.setModelOverride({ name: 'plugin:code:review', model: 'custom/gateway/reasoner', thoughtLevel: 'max' })
  version = 'v2'
  expect(registry.snapshot([]).agents.find(agent => agent.name === 'plugin:code:review')).toMatchObject({ model: 'custom/gateway/reasoner', thoughtLevel: 'max' })
  registry.setModelOverride({ name: 'plugin:code:review', model: 'inherit' })
  const inherited = registry.snapshot([]).agents.find(agent => agent.name === 'plugin:code:review')
  expect(inherited).not.toHaveProperty('model')
  expect(inherited).not.toHaveProperty('thoughtLevel')
  // 列表在有覆盖时带出定义自己声明的模型，设置页据此给出「恢复定义默认」
  expect(registry.list().agents.find(agent => agent.name === 'plugin:code:review')).toMatchObject({ modelOverride: { model: 'inherit' }, definitionModel: { model: 'original/llm', thoughtLevel: 'low' } })
  registry.setModelOverride({ name: 'plugin:code:review' })
  expect(registry.snapshot([]).agents.find(agent => agent.name === 'plugin:code:review')).toMatchObject({ model: 'original/llm', thoughtLevel: 'low' })
  expect(registry.list().agents.find(agent => agent.name === 'plugin:code:review')).not.toHaveProperty('definitionModel')
  expect(readFileSync(join(root, 'v1', 'agents', 'review.md'), 'utf8')).toBe(original)
})

it('同名用户覆盖内置时不冒用内置模型；两个项目同名也不串', () => {
  const root = rootOf()
  const a = join(root, 'a'), b = join(root, 'b')
  // 项目的 .claude 目录只读，模型只能走用户覆盖；项目 .cogent/agents 里的定义可编辑，在表单里选（另有用例）
  place(join(a, '.claude', 'agents'), 'local')
  place(join(b, '.claude', 'agents'), 'local')
  const registry = new AgentRegistry(root, { projectDirs: cwds => cwds })
  registry.setModelOverride({ name: 'general', model: 'provider/builtin' })
  registry.save({ name: 'general', description: '自有定义', body: '正文' })
  expect(registry.list().agents.find(agent => agent.name === 'general')).not.toHaveProperty('model')
  expect(() => registry.setModelOverride({ name: 'general', model: 'provider/no' })).toThrow(/编辑表单/)
  registry.setModelOverride({ name: 'local', cwd: a, model: 'provider/project-a' })
  expect(registry.list(a).agents.find(agent => agent.name === 'local')).toMatchObject({ model: 'provider/project-a' })
  expect(registry.list(b).agents.find(agent => agent.name === 'local')).not.toHaveProperty('model')
  registry.setEnabled('local', false, a)
  expect(registry.list(a).agents.find(agent => agent.name === 'local')?.enabled).toBe(false)
  expect(registry.list(b).agents.find(agent => agent.name === 'local')?.enabled).toBe(true)
})

it('覆盖写盘失败不发布，损坏覆盖会留诊断且不覆写原件', () => {
  const root = rootOf()
  const registry = new AgentRegistry(root)
  const before = registry.getConfig()
  mkdirSync(join(root, 'agents.json'))
  expect(() => registry.setModelOverride({ name: 'explore', model: 'provider/model' })).toThrow()
  expect(registry.getConfig()).toEqual(before)
  rmSync(join(root, 'agents.json'), { recursive: true })
  registry.updateConfig({})
  const raw = JSON.parse(readFileSync(join(root, 'agents.json'), 'utf8')) as Record<string, unknown>
  raw.modelOverrides = { key: { model: 3 } }
  const text = JSON.stringify(raw)
  writeFileSync(join(root, 'agents.json'), text)
  const damaged = new AgentRegistry(root)
  expect(damaged.list().errors).toHaveLength(1)
  expect(readFileSync(join(root, 'agents.json'), 'utf8')).toBe(text)
})

it('编辑器新增字段往返、清除继承与显式无工具，保留其余 frontmatter', () => {
  const root = rootOf()
  const file = place(join(root, 'agents'), 'review', 'model: p/m\nthoughtLevel: low\nmaxTurns: 5\nbackground: false\ncolor: red\ninjectAgentsMd: false\nmemory: project\n')
  const registry = new AgentRegistry(root)
  expect(registry.read('review')).toMatchObject({ thoughtLevel: 'low', color: 'red', injectAgentsMd: false })
  registry.save({ name: 'review', description: '新说明', body: '新正文', thoughtLevel: 'high', color: 'cyan', injectAgentsMd: true, toolsMode: 'none' })
  expect(registry.read('review')).toMatchObject({ tools: [], thoughtLevel: 'high', color: 'cyan' })
  expect(readFileSync(file, 'utf8')).toContain('memory: "project"')
  registry.save({ name: 'review', description: '新说明', body: '新正文', model: '', thoughtLevel: '', color: '', maxTurns: null, background: null, toolsMode: 'inherit' })
  const read = registry.read('review')
  for (const field of ['tools', 'model', 'thoughtLevel', 'color', 'maxTurns', 'background']) expect(read).not.toHaveProperty(field)
  expect(readFileSync(file, 'utf8')).toContain('memory: "project"')
})
