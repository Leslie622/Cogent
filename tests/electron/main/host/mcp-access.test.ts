/** 对外 MCP 凭据文件：exchange 带超时、写入 0600、关闭态与退出态都清掉明文 token。 */
import { createServer, type RequestListener, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const settings = vi.hoisted((): { externalMcp: { enabled: boolean; allowWrites: boolean } | undefined } => ({ externalMcp: { enabled: true, allowWrites: false } }))
vi.mock('electron', () => ({ app: { getPath: () => '/profile' } }))
vi.mock('../../../../src/electron/main/ipc/settings', () => ({ readSettingsFile: () => ({ version: 1, externalMcp: settings.externalMcp }) }))
import { clearMcpAccessFile, EXCHANGE_TIMEOUT_MS, EXTERNAL_MCP_SUBJECT, refreshMcpAccessFile, watchMcpAccessSettings } from '../../../../src/electron/main/host/mcp-access'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cogent-mcp-access-')); process.env.COGENT_HOME = join(root, 'home'); mkdirSync(process.env.COGENT_HOME) })
afterEach(() => { delete process.env.COGENT_HOME; rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks() })
const accessFile = (): string => join(root, 'home', 'mcp-access.json')
function host(port: number | undefined) {
  const mock = {
    getGeneration: () => 1, getHttpPort: () => port, getStatus: () => ({ state: 'running' }), issueCapability: vi.fn(() => Promise.resolve({ ticket: 'ticket' })), revokeCapability: vi.fn(() => Promise.resolve({ revoked: true }))
  }
  return Object.assign(mock as unknown as Parameters<typeof refreshMcpAccessFile>[0], { spies: { issue: mock.issueCapability, revoke: mock.revokeCapability } })
}
async function listen(handler: RequestListener): Promise<Server> {
  const server = createServer(handler)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return server
}

it('exchange 成功后写入 {port, token, scope}，POSIX 下权限 0600', async () => {
  const server = await listen((_request, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ token: 'secret-token' })) })
  try {
    const manager = host((server.address() as { port: number }).port)
    await refreshMcpAccessFile(manager)
    expect(manager.spies.revoke).toHaveBeenCalledWith(EXTERNAL_MCP_SUBJECT, 1)
    expect(manager.spies.issue).toHaveBeenCalledWith('readonly', { kind: 'external-mcp', subjectId: EXTERNAL_MCP_SUBJECT, allowWrites: false })
    expect(JSON.parse(readFileSync(accessFile(), 'utf8'))).toEqual({ port: (server.address() as { port: number }).port, token: 'secret-token', scope: 'readonly' })
    if (process.platform !== 'win32') expect(statSync(accessFile()).mode & 0o777).toBe(0o600)
  } finally { server.close() }
})

it('手编配置关闭运行期撤销主体，停止监听后不再创建新凭据', async () => {
  settings.externalMcp = { enabled: true, allowWrites: false }
  const manager = host(undefined), stop = watchMcpAccessSettings(manager)
  try {
    writeFileSync(accessFile(), '{"token":"old"}')
    settings.externalMcp = { enabled: false, allowWrites: false }
    writeFileSync(join(root, 'home', 'settings.json'), '{}')
    await expect.poll(() => existsSync(accessFile()), { timeout: 4000 }).toBe(false)
    expect(manager.spies.revoke).toHaveBeenCalledWith(EXTERNAL_MCP_SUBJECT, 1)
  } finally { await stop(); settings.externalMcp = { enabled: true, allowWrites: false } }
})

it('Host 不应答时 exchange 在超时处中止，不写文件且留下诊断', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const server = await listen(() => {})
  try {
    const started = Date.now()
    await refreshMcpAccessFile(host((server.address() as { port: number }).port))
    expect(Date.now() - started).toBeGreaterThanOrEqual(EXCHANGE_TIMEOUT_MS - 200)
    expect(existsSync(accessFile())).toBe(false)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('凭据写入失败'), expect.stringContaining('abort'))
  } finally { server.close() }
})

it('实例撤销取消在途 exchange，设置监听的停止 Promise 等刷新结算，迟到回复不能重写凭据', async () => {
  let received!: () => void
  const entered = new Promise<void>(done => { received = done })
  let reply!: () => void
  const server = await listen((_request, response) => {
    reply = () => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ token: 'late-token' })) }
    received()
  })
  const lifetime = new AbortController()
  const manager = host((server.address() as { port: number }).port)
  const stop = watchMcpAccessSettings(manager, lifetime.signal)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const refreshing = refreshMcpAccessFile(manager, lifetime.signal)
    await entered
    lifetime.abort()
    await stop()
    clearMcpAccessFile()
    reply()
    await refreshing
    expect(existsSync(accessFile())).toBe(false)
  } finally { await stop(); server.close() }
})

it('关闭态与退出态都清掉遗留文件；不存在时静默', async () => {
  writeFileSync(accessFile(), '{"token":"old"}')
  settings.externalMcp = { enabled: false, allowWrites: true }
  await refreshMcpAccessFile(host(undefined))
  expect(existsSync(accessFile())).toBe(false)
  writeFileSync(accessFile(), '{"token":"old"}')
  clearMcpAccessFile()
  expect(existsSync(accessFile())).toBe(false)
  clearMcpAccessFile()
  settings.externalMcp = { enabled: true, allowWrites: false }
})
