/**
 * plugin-manifest.ts 单元测试（docs/模块/插件座.md）：多格式识别顺序与不降级、
 * Agent Plugins 1.0.0 分级失败隔离（fatal vs 组件级）、三类兼容入口适配（变量别名、
 * inline/path mcpServers、server 级 isolation、ui.surfaces）、身份与缓存键规则。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  detectManifestFormat, parsePluginManifest, parseQualifiedSkillRef, pluginStorageKey,
  qualifiedSkillRef, safePluginId, stripMarketplaceSuffix, validatePluginName, isInsideDirectory
} from '../../../../src/host/runtime/plugins/manifest'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const newRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), 'cogent-plugin-manifest-')); roots.push(dir); return dir }
it.skipIf(process.platform !== 'win32')('Windows 盘符与目录大小写不导致错误逃逸，前缀相似目录仍拒绝', () => {
  const root = newRoot(), child = join(root, 'Child'); mkdirSync(child)
  expect(isInsideDirectory(root.toLowerCase(), child.toUpperCase())).toBe(true)
  expect(isInsideDirectory(root, root + '-other/file')).toBe(false)
})
const writeJson = (path: string, value: unknown): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2)) }
const placeSkill = (root: string, dir: string, name: string, description = '示例'): void => {
  mkdirSync(join(root, dir, name), { recursive: true })
  writeFileSync(join(root, dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n正文\n`)
}

describe('plugin-manifest · 识别与身份', () => {
  it('识别顺序：根 plugin.json > .claude-plugin > .codex-plugin > .zcode-plugin；并存取首个', () => {
    const root = newRoot()
    expect(detectManifestFormat(root)).toBeUndefined()
    writeJson(join(root, '.zcode-plugin', 'plugin.json'), { name: 'z' })
    expect(detectManifestFormat(root)?.format).toBe('zcode-compat')
    writeJson(join(root, '.claude-plugin', 'plugin.json'), { name: 'c' })
    expect(detectManifestFormat(root)?.format).toBe('claude-compat')
    writeJson(join(root, 'plugin.json'), { $schema: 'x', name: 'core' })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.resolution.format).toBe('agent-plugins-1.0')
      expect(parsed.resolution.diagnostics.some((d) => d.code === 'manifest_multiple_formats')).toBe(true)
    }
  })

  it('name 规则与缓存键：rawVersion 只用于展示 slug，绝不直接拼路径', () => {
    expect(validatePluginName('pdf')).toEqual([])
    expect(validatePluginName('PDF')).not.toEqual([])
    expect(validatePluginName('a--b')).not.toEqual([])
    expect(validatePluginName('-a')).not.toEqual([])
    expect(validatePluginName('a'.repeat(65))).not.toEqual([])
    expect(stripMarketplaceSuffix('pdf@zcode-plugins-official')).toBe('pdf')
    const sha = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'
    expect(pluginStorageKey(undefined, sha)).toBe('v-unversioned-abcdef012345')
    expect(pluginStorageKey('1.2.3', sha)).toBe('v-1-2-3-abcdef012345')
    expect(pluginStorageKey('../evil/x y', sha)).toMatch(/^v-[a-z0-9-]+-abcdef012345$/)
    expect(pluginStorageKey('v1.0 (beta)', sha)).toBe('v-v1-0-beta-abcdef012345')
    expect(safePluginId('dev:0123ABCD:My-Plugin')).toBe('dev-0123abcd-my-plugin')
    expect(qualifiedSkillRef('bundled:pdf', 'pdf')).toBe('bundled:pdf:pdf')
    expect(parseQualifiedSkillRef('bundled:pdf:pdf')).toEqual({ pluginId: 'bundled:pdf', name: 'pdf' })
    expect(parseQualifiedSkillRef('dev:0123abcd:plug:skill')).toEqual({ pluginId: 'dev:0123abcd:plug', name: 'skill' })
    expect(parseQualifiedSkillRef('pdf')).toBeUndefined()
    expect(parseQualifiedSkillRef('bundled:pdf:')).toBeUndefined()
  })
})

describe('plugin-manifest · Agent Plugins 1.0.0 分级失败隔离', () => {
  it('缺 $schema / name 非法 → 整包拒绝（fatal）', () => {
    const root = newRoot()
    writeJson(join(root, 'plugin.json'), { name: 'no-schema' })
    const noSchema = parsePluginManifest(root)
    expect(noSchema.ok).toBe(false)
    if (!noSchema.ok) expect(noSchema.diagnostics[0].code).toBe('manifest_missing_schema')
    writeJson(join(root, 'plugin.json'), { $schema: 'x', name: 'Bad Name' })
    const badName = parsePluginManifest(root)
    expect(badName.ok).toBe(false)
    if (!badName.ok) expect(badName.diagnostics[0].code).toBe('manifest_invalid_name')
  })

  it('未知顶层键 warn 不阻塞；extensions 非对象 warn；skills 缺省目录；mcp.json 显式 type', () => {
    const root = newRoot()
    placeSkill(root, 'skills', 'alpha')
    writeJson(join(root, 'plugin.json'), { $schema: 's', name: 'core', version: '0.1.0', description: 'd', author: { name: 'Z' }, license: 'Apache-2.0', homepage: 'x', weird: true, extensions: [] })
    writeJson(join(root, 'mcp.json'), { $schema: 'm', mcpServers: {
      ok: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/dist/server.mjs'], cwd: '${PLUGIN_DATA}/tmp' },
      remote: { type: 'streamable-http', url: 'https://example.test/mcp', headers: { 'X-Key': '${UNKNOWN}' } },
      notype: { command: 'node' }
    } })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = parsed.resolution
    expect(r).toMatchObject({ name: 'core', version: '0.1.0', description: 'd', author: 'Z', license: 'Apache-2.0', format: 'agent-plugins-1.0' })
    expect(r.skillDirs).toEqual([join(r.root, 'skills')])
    expect(r.variableAliases).toEqual({ root: ['PLUGIN_ROOT'], data: ['PLUGIN_DATA'], project: [] })
    expect(r.snapshotFiles.sort()).toEqual(['mcp.json', 'plugin.json'])
    const codes = r.diagnostics.map((d) => d.code)
    expect(codes).toContain('manifest_unknown_key')
    expect(codes).toContain('extensions_invalid')
    // notype 在 core 格式缺显式 type：manifest 层保留原样，由 store 隔离
    expect(Object.keys(r.mcpSources[0].servers).sort()).toEqual(['notype', 'ok', 'remote'])
    expect(r.mcpSources[0].servers.ok).toMatchObject({ type: 'stdio' })
    expect(r.mcpSources[0].servers.remote).toMatchObject({ type: 'streamable-http', url: 'https://example.test/mcp' })
  })

  it('skills 字段支持 string / 数组；逃逸或绝对路径记诊断并忽略；显式缺失目录提示', () => {
    const root = newRoot()
    mkdirSync(join(root, 'skills'))
    writeJson(join(root, 'plugin.json'), { $schema: 's', name: 'core', skills: ['./skills', '../outside', '/abs', 'missing'] })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.resolution.skillDirs).toEqual([join(parsed.resolution.root, 'skills')])
    const codes = parsed.resolution.diagnostics.map((d) => d.code)
    expect(codes.filter((c) => c === 'skill_dir_invalid')).toHaveLength(2)
    expect(codes).toContain('skill_dir_missing')
  })
})

describe('plugin-manifest · 兼容入口适配', () => {
  it('.claude-plugin：根 .mcp.json + inline mcpServers、CLAUDE_PLUGIN_ROOT 别名、不支持组件 warn', () => {
    const root = newRoot()
    placeSkill(root, 'skills', 'review')
    writeJson(join(root, '.claude-plugin', 'plugin.json'), {
      name: 'review@acme', version: '1.0.0', description: 'Code review', commands: './commands', hooks: {},
      mcpServers: { inline: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/s.js'] } }
    })
    writeJson(join(root, '.mcp.json'), { mcpServers: { fromFile: { url: 'https://example.test/sse' } } })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = parsed.resolution
    expect(r.format).toBe('claude-compat')
    expect(r.name).toBe('review')
    expect(r.variableAliases).toEqual({ root: ['CLAUDE_PLUGIN_ROOT'], data: ['CLAUDE_PLUGIN_DATA'], project: [] })
    expect(r.snapshotFiles.sort()).toEqual(['.claude-plugin/plugin.json', '.mcp.json'])
    expect(r.mcpSources[0].servers).toMatchObject({
      fromFile: { type: 'sse', url: 'https://example.test/sse' },
      inline: { type: 'stdio', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/s.js'] }
    })
    const codes = r.diagnostics.map((d) => d.code)
    expect(codes).toContain('component_unsupported')
    expect(r.diagnostics.filter((d) => d.code === 'component_unsupported').map((d) => d.message).join()).toContain('commands')
    expect(r.diagnostics.filter((d) => d.code === 'component_unsupported').map((d) => d.message).join()).toContain('hooks')
  })

  it('.zcode-plugin：ui.surfaces → 面板、server 级 isolation、ZCODE_PROJECT_DIR 别名、字符串 mcpServers 路径', () => {
    const root = newRoot()
    writeJson(join(root, '.zcode-plugin', 'plugin.json'), {
      name: 'pdf', version: '0.2.11', mcpServers: './mcp/servers.json',
      ui: { surfaces: [{ id: 'pdf', title: { 'zh-CN': 'PDF', 'en-US': 'PDF' }, server: 'pdf', resourceUri: 'ui://pdf/panel.html' }, { id: 'orphan', server: 'ghost', resourceUri: 'ui://x' }] }
    })
    writeJson(join(root, 'mcp', 'servers.json'), { mcpServers: {
      pdf: { type: 'stdio', command: 'node', args: ['${ZCODE_PLUGIN_ROOT}/dist/server.mjs'], cwd: '${ZCODE_PROJECT_DIR}', env: { ROOT: '${ZCODE_PLUGIN_DATA}' }, isolation: 'workspace' },
      bad: { type: 'stdio', command: 'node', isolation: 'sometimes' }
    } })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = parsed.resolution
    expect(r.format).toBe('zcode-compat')
    expect(r.variableAliases).toEqual({ root: ['ZCODE_PLUGIN_ROOT'], data: ['ZCODE_PLUGIN_DATA'], project: ['ZCODE_PROJECT_DIR'] })
    expect(r.mcpIsolation).toEqual({ pdf: 'workspace' })
    expect(r.mcpSources[0].servers.pdf).not.toHaveProperty('isolation')
    expect(r.surfaces).toEqual([{ id: 'pdf', title: 'PDF', serverName: 'pdf', resourceUri: 'ui://pdf/panel.html' }])
    const codes = r.diagnostics.map((d) => d.code)
    expect(codes).toContain('surface_server_unknown')
    expect(codes).toContain('mcp_isolation_invalid')
    expect(r.snapshotFiles.sort()).toEqual(['.zcode-plugin/plugin.json', 'mcp/servers.json'])
  })

  it('com.cogent 扩展：mcpPolicy 与 surfaces；extensions["com.cogent"] 非对象 warn', () => {
    const root = newRoot()
    writeJson(join(root, 'plugin.json'), {
      $schema: 's', name: 'office',
      extensions: { 'com.cogent': { mcpPolicy: { srv: { isolation: 'workspace' } }, surfaces: [{ id: 'panel', title: '面板', server: 'srv', resourceUri: 'ui://srv/index.html', extensions: ['pdf'] }] } }
    })
    writeJson(join(root, 'mcp.json'), { mcpServers: { srv: { type: 'stdio', command: 'node' } } })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.resolution.mcpIsolation).toEqual({ srv: 'workspace' })
    expect(parsed.resolution.surfaces).toEqual([{ id: 'panel', title: '面板', serverName: 'srv', resourceUri: 'ui://srv/index.html', extensions: ['pdf'] }])
  })

  it('损坏的已选格式 manifest 直接报错，绝不降级读次选 manifest', () => {
    const root = newRoot()
    writeJson(join(root, '.claude-plugin', 'plugin.json'), { name: 'fallback' })
    writeFileSync(join(root, 'plugin.json'), '{ not json')
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.format).toBe('agent-plugins-1.0')
      expect(parsed.diagnostics[0].code).toBe('manifest_unparsable')
    }
  })
})

describe('plugin-manifest · 子智能体组件', () => {
  const placeAgent = (root: string, dir: string): void => {
    mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, dir, 'reviewer.md'), '---\nname: reviewer\ndescription: 审查改动\n---\n\n你是审查者。\n')
  }

  it('四种格式都接受 agents：约定目录不必声明，声明了也不报未知键或不支持', () => {
    const manifests: Array<[string, Record<string, unknown>]> = [
      ['plugin.json', { $schema: 's', name: 'core' }],
      ['plugin.json', { $schema: 's', name: 'core', agents: './agents' }],
      ['.claude-plugin/plugin.json', { name: 'claude', agents: './agents' }],
      ['.codex-plugin/plugin.json', { name: 'codex', agents: ['./agents', 'team'] }],
      ['.zcode-plugin/plugin.json', { name: 'zcode', agents: './agents' }]
    ]
    for (const [manifest, value] of manifests) {
      const root = newRoot()
      placeAgent(root, 'agents')
      placeAgent(root, 'team')
      writeJson(join(root, manifest), value)
      const parsed = parsePluginManifest(root)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) continue
      const declared = Array.isArray(value.agents) ? value.agents : [value.agents ?? 'agents']
      expect(parsed.resolution.agentDirs).toEqual(declared.map((dir) => join(parsed.resolution.root, dir as string)))
      const codes = parsed.resolution.diagnostics.map((d) => d.code)
      expect(codes).not.toContain('manifest_unknown_key')
      expect(codes).not.toContain('component_unsupported')
    }
  })

  it('缺省目录不存在不算错；显式声明取代约定目录，逃逸、绝对路径与缺失按子智能体的诊断码记下并被忽略', () => {
    const root = newRoot()
    writeJson(join(root, 'plugin.json'), { $schema: 's', name: 'core' })
    expect(parsePluginManifest(root)).toMatchObject({ ok: true, resolution: { agentDirs: [], diagnostics: [] } })
    placeAgent(root, 'agents')
    writeJson(join(root, 'plugin.json'), { $schema: 's', name: 'core', agents: ['../outside', '/abs', 'missing'] })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.resolution.agentDirs).toEqual([])
    expect(parsed.resolution.diagnostics).toEqual([
      { level: 'warn', component: 'agents', code: 'agent_dir_invalid', message: '子智能体目录逃逸包根，已忽略：../outside' },
      { level: 'warn', component: 'agents', code: 'agent_dir_invalid', message: '子智能体目录须为包内相对路径，已忽略：/abs' },
      { level: 'warn', component: 'agents', code: 'agent_dir_missing', message: '声明的子智能体目录不存在：missing' }
    ])
  })

  it('agents 不是字符串或字符串数组：记诊断并回落约定目录', () => {
    const root = newRoot()
    placeAgent(root, 'agents')
    writeJson(join(root, '.claude-plugin', 'plugin.json'), { name: 'claude', agents: { reviewer: { description: '内联声明不支持' } } })
    const parsed = parsePluginManifest(root)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.resolution.agentDirs).toEqual([join(parsed.resolution.root, 'agents')])
    expect(parsed.resolution.diagnostics).toEqual([
      { level: 'warn', component: 'agents', code: 'agents_field_invalid', message: 'agents 字段须为字符串或字符串数组，已忽略并回落默认 agents/' }
    ])
  })
})
