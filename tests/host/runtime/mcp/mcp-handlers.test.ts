/** MCP RPC边界校验项目身份，并且OAuth快照必须完整校验后交接。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mcpHandlers } from '../../../../src/host/runtime/mcp/handlers'
import { McpSecretBridge } from '../../../../src/host/runtime/mcp/secrets'
import type { CogentMcpEntry } from '../../../../src/host/runtime/mcp/config'
import type { McpScope, McpServerDef } from '../../../../src/protocol'

let root: string, otherRoot: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cogent-mcp-handler-')); otherRoot = mkdtempSync(join(tmpdir(), 'cogent-mcp-other-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }); rmSync(otherRoot, { recursive: true, force: true }) })

function fixture(entries: CogentMcpEntry[] = []) {
  const override = vi.fn()
  const refresh = vi.fn(() => Promise.resolve())
  const probe = vi.fn<(entry: CogentMcpEntry, scope: McpScope) => Promise<{ state: string }>>().mockResolvedValue({ state: 'connected' })
  const secrets = new McpSecretBridge()
  const deps = { config: { override, resolve: () => ({ servers: entries }) }, runtime: { refresh, probe }, trust: {}, oauth: {}, elicitation: {}, secrets,
    projects: { get: (id: string) => id === 'project' ? { id, cwds: [root] } : undefined } }
  const handlers = new Map(mcpHandlers(deps as unknown as Parameters<typeof mcpHandlers>[0]))
  return { override, refresh, probe, secrets, invoke: (method: string, params: unknown) => handlers.get(method)!(params) }
}

function entry(def: McpServerDef, trusted = true): CogentMcpEntry {
  return { name: def.name, config: def, source: 'test-config', scope: 'global', origin: 'user', trusted }
}

it('普通探测拒绝新定义与未受信定义，不建立临时连接', () => {
  const def: McpServerDef = { name: 'demo', type: 'stdio', command: 'node' }
  const missing = fixture()
  expect(() => missing.invoke('mcp.probe', { def })).toThrow('完整定义')
  expect(missing.probe).not.toHaveBeenCalled()
  const untrusted = fixture([entry(def, false)])
  expect(() => untrusted.invoke('mcp.probe', { def })).toThrow('完整定义')
  expect(untrusted.probe).not.toHaveBeenCalled()
})

it.each([
  { command: 'different-command' }, { args: ['different-argument'] }, { env: { CUSTOM: 'different-env' } },
  { cwd: 'different-directory' }, { sanitizeHostEnv: false }, { timeout: 90 }, { extraFields: { vendor: true } }
])('普通探测拒绝同名stdio定义的改写 %j', (patch) => {
  const def: McpServerDef = { name: 'demo', type: 'stdio', command: 'node' }
  const { invoke, probe } = fixture([entry(def)])
  expect(() => invoke('mcp.probe', { def: { ...def, ...patch } })).toThrow('完整定义')
  expect(probe).not.toHaveBeenCalled()
})

it.each([
  { url: 'https://different.example/mcp' }, { headers: { Authorization: 'different' } },
  { oauth: { clientSecret: 'different' } }
])('普通探测拒绝同名远程定义的改写 %j', (patch) => {
  const def: McpServerDef = { name: 'remote', type: 'http', url: 'https://mcp.example/mcp' }
  const { invoke, probe } = fixture([entry(def)])
  expect(() => invoke('mcp.probe', { def: { ...def, ...patch } })).toThrow('完整定义')
  expect(probe).not.toHaveBeenCalled()
})

it('完整定义比较接受缺省值和映射顺序，并把原插件来源交给运行时', async () => {
  const def: McpServerDef = { name: 'plugin-demo', type: 'stdio', command: 'node', env: { FIRST: 'one', SECOND: 'two' } }
  const original: CogentMcpEntry = { ...entry(def), origin: 'plugin', plugin: {
    pluginId: 'demo', serverKey: 'demo', isolation: 'global', aliases: { root: ['PLUGIN_ROOT'], data: ['PLUGIN_DATA'], project: [] }, root, dataDir: root
  } }
  const { invoke, probe } = fixture([original])
  const candidate = { ...def, args: [], enabled: true, exposure: 'deferred', toolExposure: {}, env: { SECOND: 'two', FIRST: 'one' }, sanitizeHostEnv: true }
  await invoke('mcp.probe', { def: candidate })
  expect(probe).toHaveBeenCalledExactlyOnceWith(original, {})
  expect(probe.mock.calls[0][0]).toBe(original)
})

it('主进程确认的候选只获本次临时授权，不继承同名插件上下文', async () => {
  const def: McpServerDef = { name: 'demo', type: 'stdio', command: 'node' }
  const original: CogentMcpEntry = { ...entry(def), origin: 'plugin' }
  const { invoke, probe } = fixture([original])
  await invoke('mcp.probeConfirmed', { projectId: 'project', cwd: root, def: { ...def, command: 'another-command' } })
  expect(probe).toHaveBeenCalledExactlyOnceWith({
    name: 'demo', config: { ...def, command: 'another-command' }, source: 'main-confirmed', scope: 'project', origin: 'user', trusted: true
  }, { projectId: 'project', cwd: root })
  expect(original.config).toEqual(def)
})

it('主进程确认的未改动插件候选仍保留插件来源', async () => {
  const def: McpServerDef = { name: 'demo', type: 'stdio', command: 'node' }
  const original: CogentMcpEntry = { ...entry(def), origin: 'plugin' }
  const { invoke, probe } = fixture([original])
  await invoke('mcp.probeConfirmed', { def })
  expect(probe).toHaveBeenCalledExactlyOnceWith(original, {})
})

it('带projectId的override必须核真实cwd，错配和不存在的项目均不写文件', async () => {
  const { invoke, override, refresh } = fixture()
  await expect(invoke('mcp.override', { projectId: 'project', cwd: otherRoot, name: 'server', enabled: false })).rejects.toThrow('主根不一致')
  await expect(invoke('mcp.override', { projectId: 'missing', cwd: root, name: 'server', enabled: false })).rejects.toThrow('项目不存在')
  expect(override).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
  await invoke('mcp.override', { projectId: 'project', cwd: root, name: 'server', enabled: false })
  expect(override).toHaveBeenCalledWith(root, 'server', { enabled: false })
})

it('只接受完整OAuth快照，拒绝旧secret负载且不清空已有授权', async () => {
  const { invoke, secrets, refresh } = fixture()
  const serverUrl = 'https://mcp.example'
  secrets.sync({ oauthStates: { server: { serverUrl, tokens: { access_token: 'rotated-token', token_type: 'Bearer' } } } })
  await expect(invoke('mcp.secrets.sync', { secrets: { KEY: 'removed' } })).rejects.toThrow()
  expect(refresh).not.toHaveBeenCalled()
  expect((await secrets.stateStore('server', serverUrl).load())?.tokens?.access_token).toBe('rotated-token')
  await invoke('mcp.secrets.sync', { oauthStates: {} })
  expect(await secrets.stateStore('server', serverUrl).load()).toBeUndefined()
  secrets.dispose()
})
