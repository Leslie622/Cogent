/** MCP 配置解析回归：单遍展开、环境隔离和连接参数保持原定义。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { McpServerDef } from '../../../src/protocol'
import { contextForEntry, dependsOnProject, expandMcpValue, expandPluginValue, resolveMcpEntryForRuntime, resolveMcpEnvironment, sanitizeMcpHostEnvironment } from '../../../src/host/runtime/mcp-env'

describe('MCP configuration environment', () => {
  it('展开环境别名与项目根，默认值为空/缺失语义与 shell 一致', () => {
    const context = { projectDir: '/project', env: { NAME: 'value', EMPTY: '' } }
    expect(expandMcpValue('${NAME}/${env:NAME}/${workspaceFolder}/${COGENT_PROJECT_DIR}', context))
      .toBe('value/value//project//project')
    expect(expandMcpValue('${EMPTY:-empty}/${MISSING:-fallback}', context)).toBe('empty/fallback')
    expect(expandMcpValue('${EMPTY}', context)).toBe('')
  })

  it('替换值和默认值不递归展开，避免密钥内容成为二次模板', () => {
    expect(expandMcpValue('${VALUE}/${OTHER}/${MISSING:-${VALUE}}', {
      env: { VALUE: '${OTHER}', OTHER: '${VALUE}' }
    })).toBe('${OTHER}/${VALUE}/${VALUE}')
  })

  it('缺失环境、移除的密钥语法与缺项目上下文及未闭合语法在建连前明确失败', () => {
    expect(() => expandMcpValue('${MISSING}', { env: {} })).toThrow('MCP_MISSING_ENV:MISSING')
    expect(() => expandMcpValue('${secret:missing}', { env: {} })).toThrow('请改用 ${env:ENV_VAR}')
    expect(() => expandMcpValue('${workspaceFolder}', {})).toThrow('MCP_MISSING_PROJECT')
    expect(() => expandMcpValue('${unterminated', {})).toThrow('MCP_INVALID_TEMPLATE')
    expect(() => expandMcpValue('${input:password}', {})).toThrow('MCP_INVALID_TEMPLATE')
  })

  it('清洗敏感宿主环境，显式声明值可以重注入，且不修改原配置', () => {
    const definition: McpServerDef = { name: 'local', type: 'stdio', command: '${COMMAND}', args: ['${workspaceFolder}'], env: { SERVER_TOKEN: '${env:SERVER_KEY}' }, cwd: '.' }
    const actual = resolveMcpEnvironment(definition, { projectDir: '/workspace', env: {
      COMMAND: 'node', SERVER_KEY: 'explicit-server-key', PATH: '/bin', MODEL_API_KEY: 'hidden', OTHER_SECRET: 'hidden', ACCESS_TOKEN: 'hidden', password: 'hidden', PRIVATE_KEY: 'hidden'
    } })
    expect(actual).toMatchObject({ command: 'node', args: ['/workspace'], env: { COMMAND: 'node', SERVER_KEY: 'explicit-server-key', PATH: '/bin', SERVER_TOKEN: 'explicit-server-key' } })
    if (actual.type !== 'stdio') throw new Error('stdio expected')
    expect(actual.env).not.toHaveProperty('MODEL_API_KEY')
    expect(actual.env).not.toHaveProperty('OTHER_SECRET')
    expect(actual.env).not.toHaveProperty('ACCESS_TOKEN')
    expect(actual.env).not.toHaveProperty('password')
    expect(actual.env).not.toHaveProperty('PRIVATE_KEY')
    expect(definition.command).toBe('${COMMAND}')
    expect(definition.env).toEqual({ SERVER_TOKEN: '${env:SERVER_KEY}' })
    expect(sanitizeMcpHostEnvironment({ API_KEY: 'explicit-opt-out' }, false)).toEqual({ API_KEY: 'explicit-opt-out' })
    expect(sanitizeMcpHostEnvironment({ AWS_ACCESS_KEY_ID: 'identifier', AWS_SECRET_ACCESS_KEY: 'secret', GOOGLE_APPLICATION_CREDENTIALS: 'credentials.json', SESSION_COOKIE: 'session', PATH: '/bin' })).toEqual({ PATH: '/bin' })
  })

  it('HTTP/SSE 展开地址、headers 与 OAuth secret，拒绝解析后的危险协议', () => {
    const definition: McpServerDef = { name: 'remote', type: 'sse', url: '${BASE}/sse', headers: { Authorization: 'Bearer ${env:SERVER_KEY}' }, oauth: { clientSecret: '${env:SERVER_KEY}' } }
    expect(resolveMcpEnvironment(definition, { env: { BASE: 'https://example.com', SERVER_KEY: 'token' } }))
      .toMatchObject({ url: 'https://example.com/sse', headers: { Authorization: 'Bearer token' }, oauth: { clientSecret: 'token' } })
    expect(() => resolveMcpEnvironment(definition, { env: { BASE: 'file:///private', SERVER_KEY: 'token' } })).toThrow('MCP_INVALID_URL')
  })

  it('项目依赖检测覆盖各连接字段与相对 cwd', () => {
    expect(dependsOnProject({ name: 'a', type: 'stdio', command: 'node', cwd: '.' })).toBe(true)
    expect(dependsOnProject({ name: 'a', type: 'stdio', command: 'node', args: ['${COGENT_PROJECT_DIR}'] })).toBe(true)
    expect(dependsOnProject({ name: 'a', type: 'http', url: 'https://example.com', headers: { Project: '${workspaceFolder}' } })).toBe(true)
    expect(dependsOnProject({ name: 'a', type: 'stdio', command: 'node' })).toBe(false)
  })
})

describe('MCP configuration · 插件来源分流（插件座 §3.1）', () => {
  // 包根 / 数据目录必须是真实绝对路径（Windows 下 /x 会补盘符，词法前缀比较会失效）
  const tempRoots: string[] = []
  afterEach(() => { for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  const tmp = (prefix: string): string => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempRoots.push(dir); return dir }
  const plugin = { root: tmp('cogent-plugin-root-'), data: tmp('cogent-plugin-data-'), serverKey: 'pdf', aliases: { root: ['PLUGIN_ROOT'], data: ['PLUGIN_DATA'], project: [] } }

  it('只在 args / env / cwd 替换包根与数据目录；未知 ${...} 原样保留为字面量，绝不报错也绝不进通用展开', () => {
    const definition: McpServerDef = { name: 'pdf', type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.mjs', '${UNKNOWN}', '${env:HOME}', '${PLUGIN_DATA}/out', '${PLUGIN_ROOT}/${X}'], env: { TOKEN: '${PLUGIN_ROOT}/${NOT_EXPANDED}', LITERAL: '${env:SECRET}' }, cwd: '${PLUGIN_DATA}/work' }
    const { def, secrets } = resolveMcpEntryForRuntime(definition, { env: { HOME: '/home/u', SECRET: 's3', PATH: '/bin', AWS_SECRET_ACCESS_KEY: 'hidden' }, plugin })
    if (def.type !== 'stdio') throw new Error('stdio expected')
    expect(def.args).toEqual([`${plugin.root}/server.mjs`, '${UNKNOWN}', '${env:HOME}', `${plugin.data}/out`, `${plugin.root}/\${X}`])
    expect(def.cwd).toBe(join(plugin.data, 'work'))
    expect(def.env).toMatchObject({ TOKEN: `${plugin.root}/\${NOT_EXPANDED}`, LITERAL: '${env:SECRET}', PATH: '/bin' })
    expect(def.env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
    // 脱敏值：命中敏感名（TOKEN）的 env 值即使未展开也收集；PLAIN 不收集
    expect(secrets).toEqual([`${plugin.root}/\${NOT_EXPANDED}`])
  })

  it('替换值含 ${...} 不二次求值；command / url / headers 绝不展开', () => {
    const { def } = resolveMcpEntryForRuntime({ name: 'r', type: 'http', url: 'https://example.test/${PLUGIN_ROOT}/mcp', headers: { 'X-Root': '${PLUGIN_ROOT}', Authorization: 'Bearer ${PLUGIN_DATA}' } }, { plugin })
    expect(def).toMatchObject({ url: 'https://example.test/${PLUGIN_ROOT}/mcp', headers: { 'X-Root': '${PLUGIN_ROOT}', Authorization: 'Bearer ${PLUGIN_DATA}' } })
    const nested = { ...plugin, root: '/p/${INNER}', data: '/d' }
    expect(expandPluginValue('${PLUGIN_ROOT}/x', nested)).toBe('/p/${INNER}/x')
    expect(expandPluginValue('${CLAUDE_PLUGIN_ROOT}', { ...plugin, aliases: { root: ['CLAUDE_PLUGIN_ROOT'], data: [], project: [] } })).toBe(plugin.root)
  })

  it('stdio command 规则：./ 相对包根且不得逃逸；裸命令按 PATH；绝对路径 / 含分隔符拒绝；cwd 缺省包根', () => {
    const base = { name: 'p', type: 'stdio', command: 'node' } as McpServerDef
    expect(resolveMcpEntryForRuntime({ ...base, command: './bin/tool' } as McpServerDef, { plugin }).def).toMatchObject({ type: 'stdio', command: join(plugin.root, 'bin', 'tool'), cwd: plugin.root })
    expect(() => resolveMcpEntryForRuntime({ ...base, command: './../evil' } as McpServerDef, { plugin })).toThrow('MCP_PLUGIN_COMMAND_ESCAPE')
    expect(() => resolveMcpEntryForRuntime({ ...base, command: '/usr/bin/node' } as McpServerDef, { plugin })).toThrow('MCP_INVALID_COMMAND')
    expect(() => resolveMcpEntryForRuntime({ ...base, command: 'bin/node' } as McpServerDef, { plugin })).toThrow('MCP_INVALID_COMMAND')
    expect(() => resolveMcpEntryForRuntime({ ...base, cwd: '${PLUGIN_DATA}/../../etc' } as McpServerDef, { plugin })).toThrow('MCP_PLUGIN_CWD_ESCAPE')
    expect(() => resolveMcpEntryForRuntime({ ...base, cwd: '/etc' } as McpServerDef, { plugin })).toThrow('MCP_PLUGIN_CWD_ESCAPE')
  })

  it('ZCODE_PROJECT_DIR 等项目别名只在 Host 注入 workspace 隔离上下文时可用；全局共享服务拿不到项目根', () => {
    const zcode = { root: tmp('cogent-zcode-root-'), data: tmp('cogent-zcode-data-'), serverKey: 's', aliases: { root: ['ZCODE_PLUGIN_ROOT'], data: ['ZCODE_PLUGIN_DATA'], project: ['ZCODE_PROJECT_DIR'] } }
    const work = tmp('cogent-work-')
    const entry = { plugin: { pluginId: 'dev:a:b', serverKey: 's', isolation: 'workspace' as const, aliases: zcode.aliases, root: zcode.root, dataDir: zcode.data } }
    const withProject = contextForEntry(entry, work)
    expect(withProject.plugin?.projectDir).toBe(work)
    expect(resolveMcpEntryForRuntime({ name: 's', type: 'stdio', command: 'node', cwd: '${ZCODE_PROJECT_DIR}' }, withProject).def).toMatchObject({ cwd: work })
    const globalEntry = { plugin: { ...entry.plugin, isolation: 'global' as const } }
    expect(contextForEntry(globalEntry, work).plugin?.projectDir).toBeUndefined()
    expect(() => resolveMcpEntryForRuntime({ name: 's', type: 'stdio', command: 'node', cwd: '${ZCODE_PROJECT_DIR}' }, contextForEntry(globalEntry, work))).toThrow('MCP_PLUGIN_CWD_UNRESOLVED')
    // 非 cwd 字段里的项目别名同样保持字面量（不会误借首个会话 cwd）
    expect(resolveMcpEntryForRuntime({ name: 's', type: 'stdio', command: 'node', args: ['${ZCODE_PROJECT_DIR}/x'] }, contextForEntry(globalEntry, '/work')).def).toMatchObject({ args: ['${ZCODE_PROJECT_DIR}/x'] })
  })

  it('cogent-env 路径经统一入口行为零回归：脱敏值 = 全部展开值 + 敏感名 env', () => {
    const definition: McpServerDef = { name: 'local', type: 'stdio', command: '${COMMAND}', args: ['${workspaceFolder}'], env: { SERVER_TOKEN: '${env:SERVER_KEY}', PLAIN: '${env:PLAIN}' }, cwd: '.' }
    const { def, secrets } = resolveMcpEntryForRuntime(definition, { projectDir: '/workspace', env: { COMMAND: 'node', SERVER_KEY: 'k', PLAIN: 'p', PATH: '/bin' } })
    expect(def).toMatchObject({ command: 'node', args: ['/workspace'], cwd: resolve('/workspace', '.') })
    expect(new Set(secrets)).toEqual(new Set(['node', '/workspace', 'k', 'p']))
    expect(resolveMcpEnvironment(definition, { projectDir: '/workspace', env: { COMMAND: 'node', SERVER_KEY: 'k', PLAIN: 'p', PATH: '/bin' } })).toEqual(def)
  })
})
