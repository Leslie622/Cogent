/**
 * AgentRegistry 单元测试（docs/模块/子会话座.md）：启停名单与 agents.json 的读取降级、先持久化
 * 再发布、定义文件的无损编辑、按回合快照。发现与解析的细节在 definitions.test.ts。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRegistry, DEFAULT_AGENT_LIMITS } from '../../../../src/host/runtime/subagents/registry'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const newRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), 'cogent-agent-registry-')); roots.push(dir); return dir }

/** 手放一枚定义（不经 save——模拟用户手写或工具生成的文件） */
const placeAgent = (dir: string, file: string, content: string): void => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), content)
}
const AGENT = (description: string, extra = ''): string => `---\n${extra}description: ${description}\n---\n\n正文\n`
const configPath = (root: string): string => join(root, 'agents.json')
const DEFAULT_CONFIG = { disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS } }
const SHAPE_ERROR = '版本或形状不符（期望 { version: 1, disabled, defaultBackground, limits }），已按默认值运行'

describe('AgentRegistry · 配置文件', () => {
  it('缺文件：按默认值运行，只读不写；返回的快照改不到内存', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    expect(registry.getConfig()).toEqual(DEFAULT_CONFIG)
    expect(existsSync(configPath(root))).toBe(false)
    const snapshot = registry.getConfig()
    snapshot.limits.maxDepth = 99
    snapshot.disabled.push('general')
    expect(registry.getConfig()).toEqual(DEFAULT_CONFIG)
  })

  it('带 BOM 的文件照常解析', () => {
    const root = newRoot()
    writeFileSync(configPath(root), `\uFEFF${JSON.stringify({ version: 1, disabled: ['explore'], defaultBackground: false, limits: DEFAULT_AGENT_LIMITS })}`)
    expect(new AgentRegistry(root).getConfig()).toEqual({ ...DEFAULT_CONFIG, disabled: ['explore'], defaultBackground: false })
    expect(new AgentRegistry(root).list().errors).toEqual([])
  })

  it('updateConfig：先持久化再发布，只改带到的项，重启后恢复；返回值与入参都不与内部状态共用引用', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    const input = { disabled: ['explore'], limits: { maxDepth: 2 } }
    const result = registry.updateConfig(input)
    expect(result).toEqual({ ...DEFAULT_CONFIG, disabled: ['explore'], limits: { ...DEFAULT_AGENT_LIMITS, maxDepth: 2 } })
    input.disabled.push('general')
    result.limits.maxTurns = 1
    expect(registry.getConfig()).toEqual({ ...DEFAULT_CONFIG, disabled: ['explore'], limits: { ...DEFAULT_AGENT_LIMITS, maxDepth: 2 } })
    expect(JSON.parse(readFileSync(configPath(root), 'utf8'))).toEqual({
      version: 1, disabled: ['explore'], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS, maxDepth: 2 }
    })
    expect(new AgentRegistry(root).getConfig()).toEqual(registry.getConfig())
  })

  it.each<[string, string, RegExp]>([
    ['不是 JSON', '{', /不是合法 JSON（.+），已按默认值运行$/],
    ['版本来自未来', JSON.stringify({ version: 2, disabled: [], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS }), new RegExp(SHAPE_ERROR)],
    ['缺 version', JSON.stringify({ disabled: [], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS }), new RegExp(SHAPE_ERROR)],
    ['顶层是数组', '[]', new RegExp(SHAPE_ERROR)],
    ['上限越界', JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS, maxDepth: 9 } }), new RegExp(SHAPE_ERROR)],
    ['缺一项上限', JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: { maxDepth: 1 } }), new RegExp(SHAPE_ERROR)],
    ['上限不是整数', JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS, maxTurns: 1.5 } }), new RegExp(SHAPE_ERROR)],
    ['disabled 混入数字', JSON.stringify({ version: 1, disabled: [1], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS }), new RegExp(SHAPE_ERROR)],
    ['defaultBackground 不是布尔', JSON.stringify({ version: 1, disabled: [], defaultBackground: 'yes', limits: DEFAULT_AGENT_LIMITS }), new RegExp(SHAPE_ERROR)]
  ])('坏文件（%s）：带诊断按默认值运行，读取不改原件', (_label, text, pattern) => {
    const root = newRoot()
    writeFileSync(configPath(root), text)
    const registry = new AgentRegistry(root)
    expect(registry.getConfig()).toEqual(DEFAULT_CONFIG)
    const { errors } = registry.list()
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(pattern)
    expect(errors[0]?.startsWith(`${configPath(root)}: `)).toBe(true)
    expect(readFileSync(configPath(root), 'utf8')).toBe(text)
  })

  it('坏文件后的第一次写入：先把坏文件旁置留证，再落新文件；诊断随之清空', () => {
    const root = newRoot()
    writeFileSync(configPath(root), '{')
    const registry = new AgentRegistry(root)
    expect(registry.list().errors).toHaveLength(1)
    registry.setEnabled('explore', false)
    expect(readFileSync(`${configPath(root)}.corrupt`, 'utf8')).toBe('{')
    expect(JSON.parse(readFileSync(configPath(root), 'utf8'))).toEqual({ version: 1, disabled: ['explore'], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS })
    expect(registry.list().errors).toEqual([])
    expect(new AgentRegistry(root).getConfig().disabled).toEqual(['explore'])
  })

  it('写入失败时不发布：内存配置与诊断都保持原样', () => {
    const root = newRoot()
    mkdirSync(configPath(root))
    const registry = new AgentRegistry(root)
    expect(registry.list().errors).toHaveLength(1)
    expect(() => registry.updateConfig({ defaultBackground: false })).toThrow()
    expect(registry.getConfig()).toEqual(DEFAULT_CONFIG)
    expect(registry.list().errors).toHaveLength(1)
  })
})

describe('AgentRegistry · 定义清单与快照', () => {
  it('list：内置 + 插件 + 用户级，带 cwd 才含项目级；摘要只带非缺省字段，只读来源亮 readonly', () => {
    const root = newRoot()
    const ws = join(root, 'ws')
    placeAgent(join(root, 'claude', 'agents'), 'eco.md', AGENT('生态'))
    placeAgent(join(root, 'plugins', 'pdf', 'agents'), 'extract.md', AGENT('抽取'))
    placeAgent(join(root, 'agents'), 'mine.md', AGENT('我的', 'tools: read\nmaxTurns: 5\n'))
    placeAgent(join(ws, '.cogent', 'agents'), 'local.md', AGENT('本地'))
    const registry = new AgentRegistry(root, {
      claudeRoot: join(root, 'claude'),
      pluginRoots: () => [{ pluginId: 'bundled:pdf', dir: join(root, 'plugins', 'pdf', 'agents') }],
      projectDirs: (cwds) => cwds
    })
    const global = registry.list()
    expect(global.errors).toEqual([])
    expect(global.agents.map((agent) => agent.name)).toEqual(['general', 'explore', 'bundled:pdf:extract', 'eco', 'mine'])
    // 摘要只带非缺省字段：general 的 injectAgentsMd（缺省注入）不出现，explore 的 false 出现
    const [general, explore, extract, eco, mine] = global.agents
    expect(Object.keys(general)).toEqual(['name', 'description', 'source', 'origin', 'readonly', 'enabled'])
    expect(general).toMatchObject({ source: 'builtin', origin: 'cogent', readonly: true, enabled: true })
    expect(Object.keys(explore)).toEqual(['name', 'description', 'source', 'origin', 'tools', 'injectAgentsMd', 'readonly', 'enabled'])
    expect(explore).toMatchObject({ tools: ['read', 'grep', 'find', 'ls', 'tool_search'], injectAgentsMd: false, readonly: true, enabled: true })
    expect(extract).toMatchObject({ source: 'plugin', pluginId: 'bundled:pdf', readonly: true, path: join(root, 'plugins', 'pdf', 'agents', 'extract.md') })
    expect(eco).toMatchObject({ source: 'user', origin: 'claude', readonly: true, path: join(root, 'claude', 'agents', 'eco.md') })
    expect(mine).toEqual({
      name: 'mine', description: '我的', source: 'user', origin: 'cogent', path: join(root, 'agents', 'mine.md'), tools: ['read'], maxTurns: 5, enabled: true
    })
    const merged = registry.list(ws)
    expect(merged.agents.map((agent) => agent.name)).toEqual(['general', 'explore', 'bundled:pdf:extract', 'eco', 'mine', 'local'])
    expect(merged.agents.at(-1)).toMatchObject({ source: 'project', readonly: true })
  })

  it('启停：禁用的定义从快照消失、列表亮状态；写盘并跨重启保留；发现无缓存', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    // 构造之后手放的文件下一回合可见（每回合活读，不设缓存）
    placeAgent(join(root, 'agents'), 'mine.md', AGENT('我的'))
    expect(registry.snapshot([]).agents.map((agent) => agent.name)).toEqual(['general', 'explore', 'mine'])
    registry.setEnabled('explore', false)
    registry.setEnabled('mine', false)
    expect(registry.snapshot([]).agents.map((agent) => agent.name)).toEqual(['general'])
    const listed = registry.list()
    expect(listed.agents.find((agent) => agent.name === 'explore')?.enabled).toBe(false)
    expect(listed.agents.find((agent) => agent.name === 'general')?.enabled).toBe(true)
    expect(new AgentRegistry(root).snapshot([]).agents.map((agent) => agent.name)).toEqual(['general'])
    registry.setEnabled('mine', true)
    expect(new AgentRegistry(root).getConfig().disabled).toEqual(['explore'])
    expect(() => registry.setEnabled('nope', false)).toThrow(/"nope" 不存在或不可启停/)
    expect(registry.getConfig().disabled).toEqual(['explore'])
  })

  it('快照与列表都带出配置文件的诊断；项目级定义只在带 cwd 时进入快照', () => {
    const root = newRoot()
    const ws = join(root, 'ws')
    writeFileSync(configPath(root), '{')
    placeAgent(join(ws, '.cogent', 'agents'), 'local.md', AGENT('本地'))
    const registry = new AgentRegistry(root, { projectDirs: (cwds) => cwds })
    expect(registry.snapshot([]).errors).toHaveLength(1)
    expect(registry.snapshot([]).agents.map((agent) => agent.name)).toEqual(['general', 'explore'])
    expect(registry.snapshot([ws]).agents.map((agent) => agent.name)).toEqual(['general', 'explore', 'local'])
  })
})

describe('AgentRegistry · save 与 delete', () => {
  it('save → list 往返：frontmatter 由引擎生成（盘上断言），摘要字段回读一致', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    const path = registry.save({
      name: 'reviewer', description: '审查改动', body: '  你是审查者。\n', tools: ['read', 'grep'], disallowedTools: ['write'],
      model: 'deepseek-v4-pro', maxTurns: 12, background: false
    })
    expect(path).toBe(join(root, 'agents', 'reviewer.md'))
    expect(readFileSync(path, 'utf8')).toBe(
      '---\nname: "reviewer"\ndescription: "审查改动"\ntools:\n  - "read"\n  - "grep"\ndisallowedTools:\n  - "write"\nmodel: "deepseek-v4-pro"\nmaxTurns: 12\nbackground: false\n---\n\n你是审查者。\n'
    )
    expect(registry.list().agents.find((agent) => agent.name === 'reviewer')).toEqual({
      name: 'reviewer', description: '审查改动', source: 'user', origin: 'cogent', path,
      tools: ['read', 'grep'], disallowedTools: ['write'], model: 'deepseek-v4-pro', maxTurns: 12, background: false, enabled: true
    })
  })

  it('save 编辑既有文件：frontmatter 无损合并；空数组、空模型清除；缺省不改（含手写的 tools: []）', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    const path = join(root, 'agents', 'reviewer.md')
    placeAgent(join(root, 'agents'), 'reviewer.md', '---\nname: reviewer\ndescription: 旧描述\ntools: []\ncolor: purple\npermissionMode: ask\nmemory: project\n---\n\n旧正文\n')
    // 不带 tools：手写的「不给工具」原样保住；其余未带字段同样不动
    registry.save({ name: 'reviewer', description: '新描述', body: '新正文' })
    expect(readFileSync(path, 'utf8')).toBe('---\nname: "reviewer"\ndescription: "新描述"\ntools: []\ncolor: "purple"\npermissionMode: "ask"\nmemory: "project"\n---\n\n新正文\n')
    registry.save({ name: 'reviewer', description: '新描述', body: '新正文', tools: [], model: 'inherit' })
    expect(readFileSync(path, 'utf8')).toBe('---\nname: "reviewer"\ndescription: "新描述"\ncolor: "purple"\npermissionMode: "ask"\nmemory: "project"\n---\n\n新正文\n')
    // 空白项剔除；上一轮清掉的键与全新字段按赋值序追加在既有键之后
    registry.save({ name: 'reviewer', description: '再改', body: '新正文', tools: ['read', ' ', 'grep'], model: '  ', maxTurns: 3, background: true })
    expect(readFileSync(path, 'utf8')).toBe(
      '---\nname: "reviewer"\ndescription: "再改"\ncolor: "purple"\npermissionMode: "ask"\nmemory: "project"\ntools:\n  - "read"\n  - "grep"\nmaxTurns: 3\nbackground: true\n---\n\n新正文\n'
    )
    expect(registry.list().agents.find((agent) => agent.name === 'reviewer')).toMatchObject({ color: 'purple', permissionMode: 'ask', unsupportedFields: ['memory'], maxTurns: 3, background: true })
  })

  it('save 可以覆盖内置（用户定义压内置），目标仍是用户目录', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    const path = registry.save({ name: 'explore', description: '我的探索', body: '正文' })
    expect(path).toBe(join(root, 'agents', 'explore.md'))
    const { agents, errors } = registry.list()
    const mine = agents.find((agent) => agent.name === 'explore')
    expect(mine).toMatchObject({ description: '我的探索', source: 'user', enabled: true })
    expect(mine?.readonly).toBeUndefined()
    expect(errors).toHaveLength(1)
  })

  it('save 拒绝：非法名、空描述、空正文、同名被另一个文件占用、既有 frontmatter 无法解析；拒绝不落盘', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    placeAgent(join(root, 'agents'), 'named.md', AGENT('d', 'name: clash\n'))
    placeAgent(join(root, 'agents'), 'broken.md', '---\ndescription: "未闭合\n---\n\n正文\n')
    const save = (params: Parameters<AgentRegistry['save']>[0]) => registry.save(params)
    expect(() => save({ name: '../escape', description: 'd', body: 'b' })).toThrow(/不合法/)
    expect(() => save({ name: 'UPPER', description: 'd', body: 'b' })).toThrow(/不合法/)
    expect(() => save({ name: 'ok', description: '  ', body: 'b' })).toThrow(/description/)
    expect(() => save({ name: 'ok', description: 'd', body: ' \n ' })).toThrow(/正文不能为空/)
    expect(() => save({ name: 'clash', description: 'd', body: 'b' })).toThrow(/已被 .*named\.md 使用/)
    expect(() => save({ name: 'broken', description: 'd', body: 'b' })).toThrow(/无法解析/)
    expect(readdirSync(join(root, 'agents')).sort()).toEqual(['broken.md', 'named.md'])
  })

  it('delete：只能删用户自有目录；按声明名找文件；删后清出启停名单', () => {
    const root = newRoot()
    placeAgent(join(root, 'agents'), 'mine.md', AGENT('我的'))
    placeAgent(join(root, 'agents'), 'named.md', AGENT('d', 'name: alias\n'))
    placeAgent(join(root, 'claude', 'agents'), 'eco.md', AGENT('生态'))
    const registry = new AgentRegistry(root, { claudeRoot: join(root, 'claude') })
    registry.setEnabled('alias', false)
    for (const name of ['general', 'eco', 'nope', '../escape']) expect(() => registry.delete(name), name).toThrow(/不可删除|不合法/)
    expect(existsSync(join(root, 'agents', 'mine.md'))).toBe(true)
    expect(existsSync(join(root, 'claude', 'agents', 'eco.md'))).toBe(true)
    registry.delete('mine')
    expect(existsSync(join(root, 'agents', 'mine.md'))).toBe(false)
    // frontmatter.name 与文件名不一致：按声明名删
    registry.delete('alias')
    expect(existsSync(join(root, 'agents', 'named.md'))).toBe(false)
    expect(registry.getConfig().disabled).toEqual([])
  })

  it('revealUserDir：目录不存在则建出，返回真实路径', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root)
    expect(existsSync(join(root, 'agents'))).toBe(false)
    expect(registry.revealUserDir()).toBe(realpathSync.native(join(root, 'agents')))
    expect(existsSync(join(root, 'agents'))).toBe(true)
  })
})
