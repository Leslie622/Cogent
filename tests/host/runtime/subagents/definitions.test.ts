/**
 * definitions.ts 单元测试（docs/模块/子会话座.md）：发现优先级与同名覆盖、frontmatter 解析的
 * 错误分级（整枚定义拒绝 vs 单字段忽略）、项目级权限剥离、插件限定名与目录去重。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverAgentDefinitions, parseAgentDefinition, readPluginAgent, type ParsedAgentDefinition } from '../../../../src/host/runtime/subagents/definitions'
import { resolveAgentType } from '../../../../src/host/runtime/subagents/policy'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const newRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), 'cogent-agent-defs-')); roots.push(dir); return dir }

/** 手放一枚定义（不经 save——模拟用户手写或工具生成的文件） */
const placeAgent = (dir: string, file: string, frontmatter: string, body = '正文'): void => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), `---\n${frontmatter}\n---\n\n${body}\n`)
}

const USER_FILE = { path: join('agents', 'reviewer.md'), source: 'user', origin: 'cogent' } as const
const parse = (frontmatter: string, body = '正文'): ParsedAgentDefinition =>
  parseAgentDefinition(`---\n${frontmatter}\n---\n\n${body}\n`, USER_FILE)
/** 解析失败时直接抛出原因，断言不留 `ok &&` 短路 */
const definitionOf = (result: ParsedAgentDefinition) => {
  if (!result.ok) throw new Error(result.errors.join('；'))
  return result.definition
}

describe('parseAgentDefinition · 解析', () => {
  it('字段齐全：列表兼容字符串与括注写法，未支持字段只记名字', () => {
    const definition = definitionOf(parse([
      'name: reviewer',
      'description: 审查改动',
      'tools: Read, Bash(git diff *), mcp__github__*',
      'disallowedTools: [write, edit]',
      'model: deepseek-v4-pro',
      'thoughtLevel: high',
      'color: purple',
      'permissionMode: acceptEdits',
      'maxTurns: 12',
      'skills: [review, lint]',
      'background: false',
      'injectAgentsMd: false',
      'mcpServers: github',
      'memory: project',
      'hooks: {}'
    ].join('\n'), '  你是审查者。\n\n给出结论。\n'))
    expect(definition).toEqual({
      name: 'reviewer',
      description: '审查改动',
      source: 'user',
      origin: 'cogent',
      path: USER_FILE.path,
      systemPrompt: '你是审查者。\n\n给出结论。',
      tools: ['Read', 'Bash', 'mcp__github__*'],
      disallowedTools: ['write', 'edit'],
      model: 'deepseek-v4-pro',
      thoughtLevel: 'high',
      color: 'purple',
      permissionMode: 'autonomous',
      planOnly: false,
      maxTurns: 12,
      skills: ['review', 'lint'],
      background: false,
      injectAgentsMd: false,
      mcpServers: ['github'],
      unsupportedFields: ['memory', 'hooks'],
      diagnostics: [],
      readonly: false
    })
  })

  it('缺省值：名字取文件名、model: inherit 与缺省等价、不给 tools 即继承、默认注入 AGENTS.md', () => {
    const definition = definitionOf(parse('description: 只说了描述\nmodel: inherit'))
    expect(definition.name).toBe('reviewer')
    expect(definition.model).toBeUndefined()
    expect(definition.tools).toBeUndefined()
    expect(definition).toMatchObject({ injectAgentsMd: true, planOnly: false, readonly: false, unsupportedFields: [], diagnostics: [] })
  })

  it('显式空数组 = 不给工具，与缺省的继承区分', () => {
    expect(definitionOf(parse('description: 纯推理\ntools: []')).tools).toEqual([])
    expect(definitionOf(parse('description: 缺省继承')).tools).toBeUndefined()
  })

  it.each([
    ['坏 YAML', 'description: "未闭合', /YAML frontmatter 解析失败/],
    ['frontmatter 不是映射', '- a\n- b', /键值映射/],
    ['name 非法', 'name: Reviewer\ndescription: d', /name "Reviewer" 不合法/],
    ['name 含冒号（限定名由宿主拼）', 'name: plugin:x\ndescription: d', /不合法/],
    ['缺 description', 'name: reviewer', /缺少必填的 description/],
    ['description 超长', `description: ${'长'.repeat(1025)}`, /description 超过 1024 字符/]
  ])('整枚拒绝：%s', (_label, frontmatter, pattern) => {
    const result = parse(frontmatter)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatch(pattern)
  })

  it('整枚拒绝：正文只有空白', () => {
    const result = parse('name: reviewer\ndescription: d', '  \n\n ')
    expect(result).toEqual({ ok: false, errors: ['正文为空（正文即 system prompt）'] })
  })

  it('字段级问题只忽略该字段并留诊断，定义仍可用', () => {
    const definition = definitionOf(parse(['description: d', 'color: magenta', 'maxTurns: 0', 'background: "yes"', 'permissionMode: yolo'].join('\n')))
    expect(definition.color).toBeUndefined()
    expect(definition.maxTurns).toBeUndefined()
    expect(definition.background).toBeUndefined()
    expect(definition.permissionMode).toBeUndefined()
    expect(definition.diagnostics).toEqual([
      'maxTurns 须为正整数，已忽略',
      'color "magenta" 不在预设内，已忽略',
      'permissionMode "yolo" 未识别，已忽略',
      'background 须为布尔值，已忽略'
    ])
  })

  it('maxTurns 超过封顶值按封顶生效并留诊断', () => {
    const definition = definitionOf(parse('description: d\nmaxTurns: 500'))
    expect(definition.maxTurns).toBe(100)
    expect(definition.diagnostics).toEqual(['maxTurns 超过封顶值，按 100 生效'])
  })

  it.each([
    ['default', 'ask', false], ['ask', 'ask', false], ['acceptEdits', 'autonomous', false], ['autonomous', 'autonomous', false],
    ['auto', 'auto', false], ['dontAsk', 'auto', false], ['bypassPermissions', 'auto', false], ['plan', undefined, true]
  ] as const)('权限写法 %s → %s（plan = 只读）', (declared, mode, planOnly) => {
    const definition = definitionOf(parse(`description: d\npermissionMode: ${declared}`))
    expect(definition.permissionMode).toBe(mode)
    expect(definition.planOnly).toBe(planOnly)
    expect(definition.diagnostics).toEqual([])
  })

  it('项目级定义的 permissionMode 剥离并留诊断；用户级、插件与生态目录保留（生效时只收紧）', () => {
    for (const declared of ['bypassPermissions', 'plan']) {
      const project = definitionOf(parseAgentDefinition(`---\ndescription: d\npermissionMode: ${declared}\n---\n\n正文\n`, { path: join('ws', '.cogent', 'agents', 'p.md'), source: 'project', origin: 'cogent' }))
      expect(project.permissionMode).toBeUndefined()
      expect(project.planOnly).toBe(false)
      expect(project.diagnostics).toEqual([expect.stringContaining('项目级定义不能声明 permissionMode')])
      // 可编辑不等于能放宽权限：项目 .cogent/agents 里的定义可在设置页改，permissionMode 照样剥离
      expect(project.readonly).toBe(false)
    }
    for (const file of [
      { path: 'u.md', source: 'user', origin: 'cogent' },
      { path: 'c.md', source: 'user', origin: 'claude' },
      { path: 'p.md', source: 'plugin', origin: 'cogent', pluginId: 'bundled:pdf' }
    ] as const) {
      const kept = definitionOf(parseAgentDefinition('---\ndescription: d\npermissionMode: acceptEdits\n---\n\n正文\n', file))
      expect(kept.permissionMode).toBe('autonomous')
      expect(kept.readonly).toBe(file.source !== 'user' || file.origin !== 'cogent')
    }
  })
})

describe('discoverAgentDefinitions · 发现', () => {
  it('无任何目录时只有内置两枚：general 继承工具面，explore 只读且不给 bash', () => {
    const { agents, errors } = discoverAgentDefinitions({ userDir: join(newRoot(), 'none') })
    expect(errors).toEqual([])
    expect(agents.map((agent) => agent.name)).toEqual(['general', 'explore'])
    expect(agents[0]).toMatchObject({ source: 'builtin', origin: 'cogent', injectAgentsMd: true, readonly: true })
    expect(agents[0]?.tools).toBeUndefined()
    expect(agents[1]).toMatchObject({ tools: ['read', 'grep', 'find', 'ls', 'tool_search', 'web_fetch', 'web_search'], injectAgentsMd: false, readonly: true })
    expect(agents[1]?.systemPrompt).toContain('严格只读')
  })

  it('内置对象每次新建：上一轮挂上的诊断不会串到下一轮', () => {
    const root = newRoot()
    placeAgent(join(root, 'agents'), 'explore.md', 'description: 覆盖内置')
    const first = discoverAgentDefinitions({ userDir: join(root, 'agents') })
    const second = discoverAgentDefinitions({ userDir: join(root, 'agents') })
    expect(first.agents.find((agent) => agent.name === 'explore')?.diagnostics).toHaveLength(1)
    expect(second.agents.find((agent) => agent.name === 'explore')?.diagnostics).toHaveLength(1)
    expect(discoverAgentDefinitions({ userDir: join(root, 'none') }).agents.find((agent) => agent.name === 'explore')?.diagnostics).toEqual([])
  })

  it('优先级：项目 .cogent > 项目 .claude > 用户自有 > 用户生态 > 内置，同名后者胜并留诊断；插件用限定名，不与裸名相撞', () => {
    const root = newRoot()
    const ws = join(root, 'ws')
    const pluginDir = join(root, 'plugins', 'pdf', 'agents')
    placeAgent(pluginDir, 'explore.md', 'description: 插件里也叫 explore')
    placeAgent(join(root, 'claude', 'agents'), 'explore.md', 'description: 生态版')
    placeAgent(join(root, 'agents'), 'explore.md', 'description: 用户版')
    placeAgent(join(ws, '.claude', 'agents'), 'explore.md', 'description: 项目生态版')
    placeAgent(join(ws, '.cogent', 'agents'), 'explore.md', 'description: 项目版')
    // 各层独有的定义都进清单，顺序 = 首次出现顺序（低优先级在前，目录内按文件名）
    placeAgent(pluginDir, 'extract.md', 'description: 抽取')
    placeAgent(join(root, 'agents'), 'lint.md', 'description: 检查')
    placeAgent(join(ws, '.cogent', 'agents'), 'local.md', 'description: 本地')
    const { agents, errors } = discoverAgentDefinitions(
      {
        userDir: join(root, 'agents'),
        userClaudeDir: join(root, 'claude', 'agents'),
        pluginRoots: () => [{ pluginId: 'bundled:pdf', dir: pluginDir }],
        projectDirs: () => [ws]
      },
      [ws]
    )
    expect(agents.map((agent) => agent.name)).toEqual(['general', 'explore', 'bundled:pdf:explore', 'bundled:pdf:extract', 'lint', 'local'])
    const winner = agents.find((agent) => agent.name === 'explore')
    // 项目 .cogent/agents 里的定义可编辑（readonly=false）；项目 .claude、插件与内置只读
    expect(winner).toMatchObject({ description: '项目版', source: 'project', origin: 'cogent', path: join(ws, '.cogent', 'agents', 'explore.md'), readonly: false })
    // 五层同名 = 四次覆盖；被覆盖的只有紧邻的下一层留得下诊断（最后一步是项目 .cogent 压项目 .claude）
    expect(winner?.diagnostics).toEqual(['已覆盖低优先级同名定义（项目 .claude）'])
    expect(errors).toHaveLength(4)
    expect(errors[0]).toBe(`子智能体 "explore" 同名冲突：${join(root, 'claude', 'agents', 'explore.md')} 覆盖 内置`)
    expect(errors[3]).toBe(`子智能体 "explore" 同名冲突：${join(ws, '.cogent', 'agents', 'explore.md')} 覆盖 ${join(ws, '.claude', 'agents', 'explore.md')}`)
    // 插件定义是限定名，不参与裸名的覆盖链；它的裸名撞上内置类型，留诊断提示点名要用限定名
    expect(agents.find((agent) => agent.name === 'bundled:pdf:explore')).toMatchObject({ source: 'plugin', pluginId: 'bundled:pdf', readonly: true })
    expect(agents.find((agent) => agent.name === 'bundled:pdf:explore')?.diagnostics).toEqual(['裸名 "explore" 与已有类型同名，点名需用限定名'])
    expect(agents.find((agent) => agent.name === 'bundled:pdf:extract')).toMatchObject({ source: 'plugin', pluginId: 'bundled:pdf', readonly: true, diagnostics: [] })
    expect(agents.find((agent) => agent.name === 'local')).toMatchObject({ source: 'project', origin: 'cogent', path: join(ws, '.cogent', 'agents', 'local.md'), readonly: false })
  })

  it('坏文件进 errors 不进清单，路径作前缀；好文件与其他扩展名不受影响', () => {
    const root = newRoot()
    placeAgent(join(root, 'agents'), 'ok.md', 'description: 好的')
    placeAgent(join(root, 'agents'), 'broken.md', 'description: "未闭合')
    writeFileSync(join(root, 'agents', 'nodesc.md'), '---\nname: nodesc\n---\n\n正文\n')
    writeFileSync(join(root, 'agents', 'unrelated.txt'), '不是定义')
    const { agents, errors } = discoverAgentDefinitions({ userDir: join(root, 'agents') })
    expect(agents.map((agent) => agent.name)).toEqual(['general', 'explore', 'ok'])
    expect(errors).toHaveLength(2)
    expect(errors[0]?.startsWith(`${join(root, 'agents', 'broken.md')}: YAML frontmatter 解析失败（`)).toBe(true)
    // 原因只取解析器消息的首行：yaml 的多行摘录不进诊断
    expect(errors[0]).not.toContain('\n')
    expect(errors[1]).toBe(`${join(root, 'agents', 'nodesc.md')}: 缺少必填的 description`)
  })

  it('只收目录下的直接 *.md：子目录与隐藏文件不扫', () => {
    const root = newRoot()
    placeAgent(join(root, 'agents', 'nested'), 'deep.md', 'description: 子目录')
    placeAgent(join(root, 'agents'), '.hidden.md', 'description: 隐藏')
    const { agents, errors } = discoverAgentDefinitions({ userDir: join(root, 'agents') })
    expect(errors).toEqual([])
    expect(agents.map((agent) => agent.name)).toEqual(['general', 'explore'])
  })

  it('目录去重：同一祖先被多根重复注入（含大小写不同的拼写）时不重复扫描、不误报冲突', () => {
    const root = newRoot()
    const ws = join(root, 'ws')
    placeAgent(join(ws, '.cogent', 'agents'), 'dup.md', 'description: 只应出现一次')
    placeAgent(join(ws, '.cogent', 'agents'), 'broken.md', 'description: "未闭合')
    const { agents, errors } = discoverAgentDefinitions({ userDir: join(root, 'none'), projectDirs: () => [ws, ws, ws.toUpperCase()] }, [ws])
    expect(agents.filter((agent) => agent.name === 'dup')).toHaveLength(1)
    expect(agents.find((agent) => agent.name === 'dup')?.diagnostics).toEqual([])
    expect(errors).toHaveLength(1)
  })

  it('插件定义的裸名别名：全插件集内唯一且不撞已有类型才成立，否则留诊断要求限定名；与 policy 的解析同一规则', () => {
    const root = newRoot()
    const pdf = join(root, 'plugins', 'pdf', 'agents'), sheets = join(root, 'plugins', 'sheets', 'agents')
    placeAgent(pdf, 'extract.md', 'description: 抽取')
    placeAgent(pdf, 'lint.md', 'description: 检查')
    placeAgent(pdf, 'explore.md', 'description: 插件里也叫 explore')
    placeAgent(sheets, 'lint.md', 'description: 另一个插件也叫 lint')
    const { agents } = discoverAgentDefinitions({
      userDir: join(root, 'none'),
      pluginRoots: () => [{ pluginId: 'bundled:pdf', dir: pdf }, { pluginId: 'bundled:sheets', dir: sheets }]
    })
    expect(agents.find((agent) => agent.name === 'bundled:pdf:extract')?.diagnostics).toEqual([])
    for (const name of ['bundled:pdf:lint', 'bundled:sheets:lint']) {
      expect(agents.find((agent) => agent.name === name)?.diagnostics).toEqual(['裸名 "lint" 在多个插件定义里出现，点名需用限定名'])
    }
    expect(agents.find((agent) => agent.name === 'bundled:pdf:explore')?.diagnostics).toEqual(['裸名 "explore" 与已有类型同名，点名需用限定名'])
    expect(resolveAgentType('extract', agents)).toMatchObject({ ok: true, definition: { name: 'bundled:pdf:extract' } })
    const ambiguous = resolveAgentType('lint', agents)
    if (ambiguous.ok) throw new Error('两个插件都有 lint，裸名不应解析成功')
    expect(ambiguous.error).toContain('有歧义')
    expect(resolveAgentType('explore', agents)).toMatchObject({ ok: true, definition: { source: 'builtin' } })
    expect(resolveAgentType('bundled:pdf:lint', agents)).toMatchObject({ ok: true })
  })

  it('readPluginAgent：插件座用的解析入口只回传限定名、描述或错误；文件读不到也算错误', () => {
    const root = newRoot()
    placeAgent(join(root, 'agents'), 'reviewer.md', 'name: reviewer\ndescription: 审查改动')
    expect(readPluginAgent(join(root, 'agents', 'reviewer.md'), 'bundled:pdf')).toEqual({ name: 'bundled:pdf:reviewer', description: '审查改动' })
    placeAgent(join(root, 'agents'), 'broken.md', 'name: broken')
    expect(readPluginAgent(join(root, 'agents', 'broken.md'), 'bundled:pdf')).toEqual({ errors: ['缺少必填的 description'] })
    expect(readPluginAgent(join(root, 'agents', 'missing.md'), 'bundled:pdf')).toEqual({ errors: ['读取失败'] })
  })

  it('cwd 透传给插件与项目目录的提供者', () => {
    const root = newRoot()
    const seen: string[][] = []
    discoverAgentDefinitions(
      {
        userDir: join(root, 'none'),
        pluginRoots: (cwds) => { seen.push([...cwds]); return [] },
        projectDirs: (cwds) => { seen.push([...cwds]); return [] }
      },
      ['a', 'b']
    )
    expect(seen).toEqual([['a', 'b'], ['a', 'b']])
  })
})
