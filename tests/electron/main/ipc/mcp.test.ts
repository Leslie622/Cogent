/** MCP 特权桥参数与提交顺序；页面身份校验复用 trusted.test.ts 的真实守卫合同。 */
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import type { BrowserWindow, MessageBoxOptions } from 'electron'
import type { RpcEvent } from '../../../../src/protocol'
import type { HostManager } from '../../../../src/electron/main/host/manager'
import type { McpCredentialStore } from '../../../../src/electron/main/credentials/mcp-store'
import { MCP_IPC } from '../../../../src/shared/mcp-ipc'
import { IPC } from '../../../../src/shared/ipc'
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw?: unknown) => unknown>(),
  open: vi.fn(async () => {}), read: vi.fn(() => '{"mcpServers":{}}'), exists: new Set<string>(),
  confirm: vi.fn<(owner: BrowserWindow, options: MessageBoxOptions) => Promise<{ response: number }>>(), checkCaller: vi.fn(), owner: {}
}))
vi.mock('electron', () => ({ shell: { openExternal: mocks.open }, dialog: { showMessageBox: mocks.confirm }, BrowserWindow: { fromWebContents: () => mocks.owner } }))
vi.mock('node:os', () => ({ homedir: () => '/test-user' }))
vi.mock('node:fs', () => ({ existsSync: (path: string) => mocks.exists.has(path), readFileSync: mocks.read }))
vi.mock('../../../../src/electron/main/ipc/trusted', () => ({
  handleTrusted: (channel: string, listener: (event: unknown, raw?: unknown) => unknown) => mocks.handlers.set(channel, listener),
  checkCurrentCaller: mocks.checkCaller
}))
import { registerMcpIpc, validateMcpExternalUrl } from '../../../../src/electron/main/ipc/mcp'
import { registerApprovalIpc } from '../../../../src/electron/main/ipc/approval'

function setup() {
  let eventSink!: (event: RpcEvent, generation: number) => void
  const host = { applyMcpCredentials: vi.fn(async () => {}), getGeneration: vi.fn(() => 7),
    confirmMcpPersistence: vi.fn(async () => {}), request: vi.fn(() => Promise.resolve({ ok: true })),
    requestAtGeneration: vi.fn(() => Promise.resolve({ state: 'connected' })),
    setMcpEventSink: (listener: typeof eventSink) => { eventSink = listener } }
  const store = { setOAuthState: vi.fn(), readAll: () => ({ oauthStates: {} }) }
  registerMcpIpc(host as unknown as HostManager, store as unknown as McpCredentialStore)
  return { host, store, event: (event: RpcEvent, generation = 7) => eventSink(event, generation) }
}
beforeEach(() => {
  vi.clearAllMocks(); mocks.handlers.clear(); mocks.exists.clear()
  mocks.confirm.mockReset().mockResolvedValue({ response: 0 })
  mocks.checkCaller.mockReset()
})

it('取消原生测试确认不调用Host，非法负载不会打开确认', async () => {
  const { host } = setup()
  const probe = mocks.handlers.get(MCP_IPC.probe)!
  await expect(probe({}, { def: { name: 'demo', type: 'stdio', command: '' } })).rejects.toThrow()
  expect(mocks.confirm).not.toHaveBeenCalled()
  await expect(probe({}, { def: { name: 'demo', type: 'stdio', command: 'node' } })).resolves.toBeNull()
  expect(host.requestAtGeneration).not.toHaveBeenCalled()
  expect(host.request).not.toHaveBeenCalled()
  expect(mocks.confirm.mock.calls[0][1]).toMatchObject({ defaultId: 0, cancelId: 0 })
})

it('确认绑定不可变候选和Host代次，显示执行内容但不显示环境值', async () => {
  const { host } = setup()
  let complete!: (result: { response: number }) => void
  mocks.confirm.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const candidate = { cwd: '/workspace', def: { name: 'demo', type: 'stdio', command: 'node', args: ['server.js'], env: { DEMO_TOKEN: 'synthetic-env-value' } } }
  const result = mocks.handlers.get(MCP_IPC.probe)!({}, candidate)
  candidate.def.command = 'changed-after-dialog'
  candidate.def.args[0] = 'changed-argument'
  candidate.def.env.DEMO_TOKEN = 'changed-env'
  complete({ response: 1 })
  await expect(result).resolves.toEqual({ state: 'connected' })
  expect(host.requestAtGeneration).toHaveBeenCalledExactlyOnceWith('mcp.probeConfirmed', {
    cwd: '/workspace', def: { name: 'demo', type: 'stdio', command: 'node', args: ['server.js'], env: { DEMO_TOKEN: 'synthetic-env-value' } }
  }, 7)
  const detail = mocks.confirm.mock.calls[0][1].detail
  expect(detail).toContain('node')
  expect(detail).toContain('server.js')
  expect(detail).toContain('/workspace')
  expect(detail).toContain('DEMO_TOKEN')
  expect(detail).not.toContain('synthetic-env-value')
  expect(host.request).not.toHaveBeenCalled()
})

it('原生确认不展示请求头或OAuth密钥值', async () => {
  setup()
  await mocks.handlers.get(MCP_IPC.probe)!({}, { def: {
    name: 'remote', type: 'http', url: 'https://mcp.example', headers: { Authorization: 'synthetic-header-value' }, oauth: { clientSecret: 'synthetic-oauth-value' }
  } })
  const detail = mocks.confirm.mock.calls[0][1].detail
  expect(detail).toContain('https://mcp.example')
  expect(detail).toContain('Authorization')
  expect(detail).not.toContain('synthetic-header-value')
  expect(detail).not.toContain('synthetic-oauth-value')
})

it.each(['host', 'document'])('确认期间%s身份变化，拒绝派发已确认候选', async (change) => {
  const { host } = setup()
  mocks.confirm.mockImplementationOnce(() => {
    if (change === 'host') host.getGeneration.mockReturnValue(8)
    else mocks.checkCaller.mockImplementation(() => { throw new Error('文档失效') })
    return Promise.resolve({ response: 1 })
  })
  await expect(mocks.handlers.get(MCP_IPC.probe)!({}, { def: { name: 'demo', type: 'stdio', command: 'node' } })).rejects.toThrow(change === 'host' ? 'Host 已重启' : '文档失效')
  expect(host.requestAtGeneration).not.toHaveBeenCalled()
})

it('壳桥不再注册手动secret管理渠道，OAuth凭据静默托管', () => {
  setup()
  expect([...mocks.handlers.keys()]).not.toContain('mcp:secretList')
  expect([...mocks.handlers.keys()]).not.toContain('mcp:secretSet')
  expect([...mocks.handlers.keys()]).not.toContain('mcp:secretRemove')
})

it('OAuth写盘失败明确回传原代，旧Host事件不落盘，危险URL不开浏览器', () => {
  const { host, store, event } = setup()
  const params = { requestId: 'save', key: 'a'.repeat(64), state: { serverUrl: 'https://mcp.example' } }
  event({ jsonrpc: '2.0', method: 'mcp.oauth.persistState', params }, 6)
  expect(store.setOAuthState).not.toHaveBeenCalled()
  store.setOAuthState.mockImplementationOnce(() => { throw new Error('加密失败') })
  event({ jsonrpc: '2.0', method: 'mcp.oauth.persistState', params })
  expect(host.confirmMcpPersistence).toHaveBeenCalledWith({ requestId: 'save', error: '加密失败' }, 7)
  event({ jsonrpc: '2.0', method: 'mcp.oauth.openUrl', params: { loginId: 'login', url: 'file:///secret.txt' } })
  expect(mocks.open).not.toHaveBeenCalled()
  expect(() => validateMcpExternalUrl('http://remote.example/login')).toThrow()
  expect(() => validateMcpExternalUrl('javascript:alert(1)')).toThrow()
  expect(validateMcpExternalUrl('http://[::1]:1234/login')).toBe('http://[::1]:1234/login')
})

it('外部配置探测只给候选，选择后才读取，拒绝任意文件路径', () => {
  setup()
  const candidate = join('/test-user', '.cursor', 'mcp.json')
  mocks.exists.add(candidate)
  const detect = mocks.handlers.get(MCP_IPC.detectExternalConfigs)!
  expect(detect({})).toEqual([{ label: 'Cursor', path: candidate }])
  expect(mocks.read).not.toHaveBeenCalled()
  expect(detect({}, [candidate])).toEqual([{ label: 'Cursor', path: candidate, content: '{"mcpServers":{}}' }])
  expect(() => detect({}, ['/private/arbitrary-file'])).toThrow('已检测到')
})

it('MCP会话级工具授权只经专属审批IPC，非法授权档拒绝转发', async () => {
  const { host } = setup()
  registerApprovalIpc({ host: host as unknown as HostManager, getWindow: () => null })
  const respond = mocks.handlers.get(IPC.approvalRespond)!
  await respond({}, { requestId: 'approval', approved: true, mcpAlways: 'tool' })
  expect(host.request).toHaveBeenCalledWith('approval.respond', { requestId: 'approval', approved: true, mcpAlways: 'tool' })
  await expect(respond({}, { requestId: 'approval', approved: true, mcpAlways: 'all' })).rejects.toThrow('mcpAlways')
  expect(host.request).toHaveBeenCalledOnce()
})

it('通用凭据请求专属 IPC 校验形状后直达 secret.respond，不接受非法/混淆载荷', async () => {
  const { host } = setup()
  registerApprovalIpc({ host: host as unknown as HostManager, getWindow: () => null })
  const respond = mocks.handlers.get(IPC.secretRespond)!
  await respond({}, { requestId: 'secret-1', action: 'save', secret: 'pw' })
  expect(host.request).toHaveBeenLastCalledWith('secret.respond', { requestId: 'secret-1', action: 'save', secret: 'pw' })
  await respond({}, { requestId: 'secret-2', action: 'save', values: { username: 'alice' } })
  expect(host.request).toHaveBeenLastCalledWith('secret.respond', { requestId: 'secret-2', action: 'save', values: { username: 'alice' } })
  await respond({}, { requestId: 'secret-3', action: 'decline' })
  expect(host.request).toHaveBeenLastCalledWith('secret.respond', { requestId: 'secret-3', action: 'decline' })
  const calls = host.request.mock.calls.length
  for (const invalid of [
    { requestId: '', action: 'save', secret: 'pw' },
    { requestId: 's', action: 'save' },
    { requestId: 's', action: 'save', secret: 'pw', values: { a: 'b' } },
    { requestId: 's', action: 'decline', secret: 'pw' },
    { requestId: 's', action: 'save', secret: '' },
    { requestId: 's', action: 'save', secret: 'x'.repeat(4097) },
    { requestId: 's', action: 'save', values: {} },
    { requestId: 's', action: 'save', values: { a: 1 } },
    { requestId: 's', action: 'save', values: { '1bad': 'v' } },
    { requestId: 's', action: 'save', values: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, 'v'])) },
    { requestId: 's', action: 'save', secret: 'pw', extra: true }
  ]) await expect(respond({}, invalid)).rejects.toThrow()
  expect(host.request.mock.calls.length).toBe(calls)
})

it('OAuth状态必须加密落盘成功后才确认，登出删除也走原代确认', () => {
  const { host, store, event } = setup()
  const params = { requestId: 'save-oauth', key: 'b'.repeat(64), state: { serverUrl: 'https://mcp.example', tokens: { access_token: 'synthetic-private' } } }
  event({ jsonrpc: '2.0', method: 'mcp.oauth.persistState', params })
  expect(store.setOAuthState).toHaveBeenCalledWith(params.key, params.state)
  expect(store.setOAuthState.mock.invocationCallOrder[0]).toBeLessThan(host.confirmMcpPersistence.mock.invocationCallOrder[0])
  expect(host.confirmMcpPersistence).toHaveBeenCalledWith({ requestId: 'save-oauth' }, 7)
  expect(host.applyMcpCredentials).not.toHaveBeenCalled()
  event({ jsonrpc: '2.0', method: 'mcp.oauth.persistState', params: { requestId: 'logout', key: params.key } })
  expect(store.setOAuthState).toHaveBeenLastCalledWith(params.key, undefined)
  expect(host.confirmMcpPersistence).toHaveBeenLastCalledWith({ requestId: 'logout' }, 7)
})
