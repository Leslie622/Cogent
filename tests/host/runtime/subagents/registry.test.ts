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
/** 内置 explore 的身份键（来源 + 名字）；文件定义的键是来源 + 真实路径 */
const EXPLORE_KEY = '["builtin","explore"]'
/** 文件定义身份键的期望值：Windows 下真实路径统一小写（skills/discovery 的 nativeRealpath） */
const fileKey = (source: string, path: string): string => {
  const real = realpathSync.native(path)
  return JSON.stringify([source, process.platform === 'win32' ? real.toLowerCase() : real])
}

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

  it('带 BOM 的文件照常解析；旧版按名字停用的条目照旧生效', () => {
    const root = newRoot()
    writeFileSync(configPath(root), `\uFEFF${JSON.stringify({ version: 1, disabled: ['explore'], defaultBackground: false, limits: DEFAULT_AGENT_LIMITS })}`)
    expect(new AgentRegistry(root).getConfig()).toEqual({ ...DEFAULT_CONFIG, disabled: ['explore'], defaultBackground: false })
    const { agents, errors } = new AgentRegistry(root).list()
    expect(errors).toEqual([])
    expect(agents.find((agent) => agent.name === 'explore')?.enabled).toBe(false)
    expect(agents.find((agent) => agent.name === 'general')?.enabled).toBe(true)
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

  it('兼容旧版 v1 agents.json（缺少 maxDurationMinutes 且含旧上限字段）：平滑补齐默认时长上限，不触发损坏诊断', () => {
    const root = newRoot()
    writeFileSync(configPath(root), JSON.stringify({
      version: 1,
      disabled: ['explore'],
      defaultBackground: true,
      limits: { maxDepth: 2, maxActivePerSession: 8, maxRunningPerSession: 4, maxRunningGlobal: 16, maxTurns: 30 }
    }))
    const registry = new AgentRegistry(root)
    expect(registry.list().errors).toEqual([])
    expect(registry.getConfig().limits).toEqual({ maxDepth: 2, maxRunningPerSession: 4, maxTurns: 30, maxDurationMinutes: 30 })
  })

  it.each<[string, string, RegExp]>([
    ['不是 JSON', '{', /不是合法 JSON（.+），已按默认值运行$/],
    ['版本来自未来', JSON.stringify({ version: 2, disabled: [], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS }), new RegExp(SHAPE_ERROR)],
    ['缺 version', JSON.stringify({ disabled: [], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS }), new RegExp(SHAPE_ERROR)],
    ['顶层是数组', '[]', new RegExp(SHAPE_ERROR)],
    ['上限越界', JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS, maxDepth: 9 } }), new RegExp(SHAPE_ERROR)],
    ['缺一项上限', JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: { maxDepth: 1 } }), new RegExp(SHAPE_ERROR)],
    ['上限不是整数', JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS, maxTurns: 1.5 } }), new RegExp(SHAPE_ERROR)],
    ['时长上限越界', JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS, maxDurationMinutes: 999 } }), new RegExp(SHAPE_ERROR)],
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
    expect(JSON.parse(readFileSync(configPath(root), 'utf8'))).toEqual({ version: 1, disabled: [EXPLORE_KEY], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS })
    expect(registry.list().errors).toEqual([])
    expect(new AgentRegistry(root).getConfig().disabled).toEqual([EXPLORE_KEY])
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
    expect(explore).toMatchObject({ tools: ['read', 'grep', 'find', 'ls', 'tool_search', 'web_fetch', 'web_search'], injectAgentsMd: false, readonly: true, enabled: true })
    expect(extract).toMatchObject({ source: 'plugin', pluginId: 'bundled:pdf', readonly: true, path: join(root, 'plugins', 'pdf', 'agents', 'extract.md') })
    expect(eco).toMatchObject({ source: 'user', origin: 'claude', readonly: true, path: join(root, 'claude', 'agents', 'eco.md') })
    expect(mine).toEqual({
      name: 'mine', description: '我的', source: 'user', origin: 'cogent', path: join(root, 'agents', 'mine.md'), tools: ['read'], maxTurns: 5, enabled: true
    })
    const merged = registry.list(ws)
    expect(merged.agents.map((agent) => agent.name)).toEqual(['general', 'explore', 'bundled:pdf:extract', 'eco', 'mine', 'local'])
    // 项目的 .cogent/agents 可编辑（不亮 readonly）；上面的生态目录 eco 才亮
    expect(merged.agents.at(-1)).toMatchObject({ source: 'project', origin: 'cogent', enabled: true })
    expect(merged.agents.at(-1)?.readonly).toBeUndefined()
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
    expect(new AgentRegistry(root).getConfig().disabled).toEqual([EXPLORE_KEY])
    expect(() => registry.setEnabled('nope', false)).toThrow(/"nope" 不存在或不可启停/)
    expect(registry.getConfig().disabled).toEqual([EXPLORE_KEY])
  })

  it('启停按定义身份记录：两个项目的同名定义互不牵连，插件停用跨升级目录保留；名单里只有身份键', () => {
    const root = newRoot()
    const a = join(root, 'a'), b = join(root, 'b')
    let version = 'v1'
    for (const name of ['v1', 'v2']) placeAgent(join(root, name, 'agents'), 'review.md', AGENT('审查'))
    placeAgent(join(a, '.cogent', 'agents'), 'local.md', AGENT('本地'))
    placeAgent(join(b, '.cogent', 'agents'), 'local.md', AGENT('本地'))
    const registry = new AgentRegistry(root, {
      pluginRoots: () => [{ pluginId: 'plugin:code', dir: join(root, version, 'agents') }],
      projectDirs: (cwds) => cwds
    })
    registry.setEnabled('local', false, a)
    expect(registry.list(a).agents.find((agent) => agent.name === 'local')?.enabled).toBe(false)
    expect(registry.list(b).agents.find((agent) => agent.name === 'local')?.enabled).toBe(true)
    expect(registry.snapshot([a]).agents.map((agent) => agent.name)).not.toContain('local')
    expect(registry.snapshot([b]).agents.map((agent) => agent.name)).toContain('local')
    registry.setEnabled('plugin:code:review', false)
    version = 'v2'
    expect(registry.snapshot([]).agents.map((agent) => agent.name)).not.toContain('plugin:code:review')
    expect(registry.getConfig().disabled).toEqual([fileKey('project', join(a, '.cogent', 'agents', 'local.md')), '["plugin","plugin:code:review"]'])
    // 删掉与内置同名的用户定义：只清它自己的键，内置那一枚的启停不动
    placeAgent(join(root, 'agents'), 'explore.md', AGENT('我的探索'))
    registry.setEnabled('explore', false)
    expect(registry.list().agents.find((agent) => agent.name === 'explore')).toMatchObject({ source: 'user', enabled: false })
    registry.delete('explore')
    expect(registry.list().agents.find((agent) => agent.name === 'explore')).toMatchObject({ source: 'builtin', enabled: true })
    expect(registry.getConfig().disabled).toHaveLength(2)
  })

  it('旧版按名字的条目：各来源照旧生效；对该定义再启停一次即换成身份键，其余条目不动', () => {
    const root = newRoot()
    const ws = join(root, 'ws')
    placeAgent(join(root, 'agents'), 'mine.md', AGENT('我的'))
    placeAgent(join(ws, '.cogent', 'agents'), 'local.md', AGENT('本地'))
    writeFileSync(configPath(root), JSON.stringify({ version: 1, disabled: ['explore', 'mine', 'local'], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS }))
    const registry = new AgentRegistry(root, { projectDirs: (cwds) => cwds })
    expect(registry.snapshot([ws]).agents.map((agent) => agent.name)).toEqual(['general'])
    // 启用用户定义：只去掉它那条裸名字，explore 与 local 的照旧
    registry.setEnabled('mine', true)
    expect(registry.getConfig().disabled).toEqual(['explore', 'local'])
    expect(registry.snapshot([ws]).agents.map((agent) => agent.name)).toEqual(['general', 'mine'])
    registry.setEnabled('explore', true)
    expect(registry.getConfig().disabled).toEqual(['local'])
    // 再停用写的是身份键
    registry.setEnabled('explore', false)
    expect(registry.getConfig().disabled).toEqual(['local', EXPLORE_KEY])
    // 项目级的旧条目同样在表态时换成键；重启后读回一致
    registry.setEnabled('local', false, ws)
    expect(registry.getConfig().disabled).toEqual([EXPLORE_KEY, fileKey('project', join(ws, '.cogent', 'agents', 'local.md'))])
    expect(new AgentRegistry(root, { projectDirs: (cwds) => cwds }).snapshot([ws]).agents.map((agent) => agent.name)).toEqual(['general', 'mine'])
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

  it('save 拒绝：非法名、空描述、空正文、目标文件里定义的是别的名字、既有 frontmatter 无法解析、project 缺 cwd；拒绝不落盘', () => {
    const root = newRoot()
    const registry = new AgentRegistry(root, { projectDirs: (cwds) => cwds })
    // 文件名与声明名不一致：taken.md 里定义的是 other，新建 taken 会把它盖掉
    placeAgent(join(root, 'agents'), 'taken.md', AGENT('d', 'name: other\n'))
    placeAgent(join(root, 'agents'), 'broken.md', '---\ndescription: "未闭合\n---\n\n正文\n')
    const before = readdirSync(join(root, 'agents')).sort()
    const save = (params: Parameters<AgentRegistry['save']>[0]) => registry.save(params)
    expect(() => save({ name: '../escape', description: 'd', body: 'b' })).toThrow(/不合法/)
    expect(() => save({ name: 'UPPER', description: 'd', body: 'b' })).toThrow(/不合法/)
    expect(() => save({ name: 'ok', description: '  ', body: 'b' })).toThrow(/description/)
    expect(() => save({ name: 'ok', description: 'd', body: ' \n ' })).toThrow(/正文不能为空/)
    expect(() => save({ name: 'taken', description: 'd', body: 'b' })).toThrow(/taken\.md 里定义的是 "other"/)
    expect(() => save({ name: 'broken', description: 'd', body: 'b' })).toThrow(/无法解析/)
    expect(() => save({ name: 'helper', description: 'd', body: 'b', scope: 'project' })).toThrow(/scope=project 需要 cwd/)
    expect(readdirSync(join(root, 'agents')).sort()).toEqual(before)
  })

  it('按声明名编辑：文件名与声明名不一致时改原文件，不另起新文件', () => {
    const root = newRoot()
    placeAgent(join(root, 'agents'), 'named.md', AGENT('旧', 'name: alias\n'))
    const registry = new AgentRegistry(root)
    expect(registry.read('alias')).toMatchObject({ name: 'alias', description: '旧' })
    expect(registry.save({ name: 'alias', description: '新', body: '新正文' })).toBe(join(root, 'agents', 'named.md'))
    expect(readdirSync(join(root, 'agents'))).toEqual(['named.md'])
    expect(registry.list().agents.find((agent) => agent.name === 'alias')).toMatchObject({ description: '新', enabled: true })
  })

  it('项目 .cogent/agents 里的定义可编辑、可删除：新建写 <cwd>/.cogent/agents，祖先目录里的那枚原样改写，删除只动胜出的一枚', () => {
    const root = newRoot()
    const ws = join(root, 'ws'), sub = join(ws, 'packages', 'app')
    placeAgent(join(ws, '.cogent', 'agents'), 'reviewer.md', AGENT('审查', 'tools: read\nmaxTurns: 5\n'))
    placeAgent(join(ws, '.claude', 'agents'), 'eco.md', AGENT('生态'))
    placeAgent(join(root, 'agents'), 'mine.md', AGENT('我的'))
    placeAgent(join(ws, '.cogent', 'agents'), 'mine.md', AGENT('项目的'))
    // sub 在仓库里：祖先链远者在前，仓库根的定义对它可见
    const registry = new AgentRegistry(root, { projectDirs: (cwds) => cwds.flatMap((cwd) => cwd === sub ? [ws, sub] : [cwd]) })
    const project = registry.list(sub).agents
    expect(project.find((agent) => agent.name === 'reviewer')).toMatchObject({ source: 'project', origin: 'cogent', enabled: true })
    expect(project.find((agent) => agent.name === 'reviewer')?.readonly).toBeUndefined()
    expect(project.find((agent) => agent.name === 'eco')).toMatchObject({ source: 'project', origin: 'claude', readonly: true })
    expect(registry.read('reviewer', sub)).toEqual({ name: 'reviewer', description: '审查', body: '正文', tools: ['read'], maxTurns: 5 })
    expect(() => registry.read('reviewer')).toThrow(/不可编辑/)
    expect(() => registry.read('eco', sub)).toThrow(/不可编辑/)
    // 编辑改祖先目录里的原文件：未提交的字段原样保留
    expect(registry.save({ name: 'reviewer', description: '新说明', body: '新正文', scope: 'project', cwd: sub })).toBe(join(ws, '.cogent', 'agents', 'reviewer.md'))
    expect(registry.read('reviewer', sub)).toEqual({ name: 'reviewer', description: '新说明', body: '新正文', tools: ['read'], maxTurns: 5 })
    // 新建落在所选项目自己的 .cogent/agents，用户视图看不到
    expect(registry.save({ name: 'helper', description: '项目助手', body: '正文', scope: 'project', cwd: sub })).toBe(join(sub, '.cogent', 'agents', 'helper.md'))
    expect(registry.list(sub).agents.find((agent) => agent.name === 'helper')).toMatchObject({ source: 'project', origin: 'cogent', path: join(sub, '.cogent', 'agents', 'helper.md') })
    expect(registry.list().agents.some((agent) => agent.name === 'helper')).toBe(false)
    // 项目定义压同名的用户定义；用户视图里用户定义照旧
    expect(registry.list(sub).agents.find((agent) => agent.name === 'mine')?.description).toBe('项目的')
    expect(registry.list().agents.find((agent) => agent.name === 'mine')?.description).toBe('我的')
    // 删除：项目里只删胜出的那一枚，用户目录的同名定义不动，启停名单一并清出；.claude 的不可删
    registry.setEnabled('mine', false, sub)
    registry.delete('mine', sub)
    expect(existsSync(join(ws, '.cogent', 'agents', 'mine.md'))).toBe(false)
    expect(existsSync(join(root, 'agents', 'mine.md'))).toBe(true)
    expect(registry.getConfig().disabled).toEqual([])
    expect(() => registry.delete('eco', sub)).toThrow(/不可删除/)
    registry.delete('helper', sub)
    expect(existsSync(join(sub, '.cogent', 'agents', 'helper.md'))).toBe(false)
  })

  it('保存与删除可编辑定义时清掉它名下残留的模型覆盖：项目 .cogent/agents 早期是只读的，可能经行内菜单写过覆盖', () => {
    const root = newRoot()
    const ws = join(root, 'ws')
    placeAgent(join(ws, '.cogent', 'agents'), 'reviewer.md', AGENT('审查'))
    placeAgent(join(ws, '.cogent', 'agents'), 'helper.md', AGENT('助手'))
    const reviewerKey = fileKey('project', join(ws, '.cogent', 'agents', 'reviewer.md'))
    const helperKey = fileKey('project', join(ws, '.cogent', 'agents', 'helper.md'))
    writeFileSync(configPath(root), JSON.stringify({ version: 1, disabled: [], defaultBackground: true, limits: DEFAULT_AGENT_LIMITS, modelOverrides: { [reviewerKey]: { model: 'custom/gateway/old' }, [helperKey]: { model: 'custom/gateway/old' } } }))
    const registry = new AgentRegistry(root, { projectDirs: (cwds) => cwds })
    // 覆盖仍在运行时生效；这枚定义如今可编辑，行内菜单已撤，页面上没有入口清它
    expect(registry.list(ws).agents.find((agent) => agent.name === 'reviewer')).toMatchObject({ model: 'custom/gateway/old' })
    expect(() => registry.setModelOverride({ name: 'reviewer', cwd: ws })).toThrow(/编辑表单/)
    registry.save({ name: 'reviewer', description: '新说明', body: '新正文', scope: 'project', cwd: ws })
    expect(registry.list(ws).agents.find((agent) => agent.name === 'reviewer')).not.toHaveProperty('model')
    expect(new AgentRegistry(root).getConfig().modelOverrides).toEqual({ [helperKey]: { model: 'custom/gateway/old' } })
    // 删除也清：同一位置日后重建的定义不吃旧覆盖
    registry.delete('helper', ws)
    expect(new AgentRegistry(root).getConfig().modelOverrides).toEqual({})
  })

  it('revealUserDir / revealDir：用户目录不存在则建出；项目目录须先存在，否则拒绝并不误建空树', () => {
    const root = newRoot()
    const ws = join(root, 'ws')
    const missing = join(root, 'missing-ws')
    const file = join(root, 'not-a-dir')
    mkdirSync(ws, { recursive: true })
    writeFileSync(file, 'x')
    const registry = new AgentRegistry(root)
    expect(existsSync(join(root, 'agents'))).toBe(false)
    expect(registry.revealUserDir()).toBe(realpathSync.native(join(root, 'agents')))
    expect(existsSync(join(root, 'agents'))).toBe(true)
    expect(registry.revealDir(ws)).toBe(realpathSync.native(join(ws, '.cogent', 'agents')))
    expect(registry.revealDir()).toBe(realpathSync.native(join(root, 'agents')))
    expect(() => registry.revealDir(missing)).toThrow(/项目工作区目录不存在或不是目录/)
    expect(existsSync(missing)).toBe(false)
    expect(() => registry.revealDir(file)).toThrow(/项目工作区目录不存在或不是目录/)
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
})
