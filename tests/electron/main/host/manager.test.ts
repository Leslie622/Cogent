/** 启动失败的诊断必须穿过 main 代理保留下来，并收掉进程与并发请求。 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { HostManager } from '../../../../src/electron/main/host/manager'
import { McpCredentialStore } from '../../../../src/electron/main/credentials/mcp-store'

const { spawn, execFile, cipher } = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn(), cipher: {
  isEncryptionAvailable: vi.fn(() => true), getSelectedStorageBackend: vi.fn(() => 'keychain'),
  decryptString: vi.fn((value: Buffer) => value.toString().slice(7))
} }))
vi.mock('node:child_process', () => ({ spawn, execFile }))
vi.mock('electron', () => ({ safeStorage: cipher }))
vi.mock('../../../../src/electron/main/storage-root', () => ({ storageRoot: () => '/unused' }))

function makeChild() {
  // 与真实 ChildProcess 一致：存活期间 exitCode/signalCode 为 null
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(), pid: 4242,
    exitCode: null as number | null, signalCode: null as NodeJS.Signals | null
  })
}

let killGroup: MockInstance<typeof process.kill>
function expectTreeTermination(): void {
  if (process.platform === 'win32') expect(execFile).toHaveBeenCalledWith('taskkill', ['/PID', '4242', '/T', '/F'], expect.objectContaining({ windowsHide: true, timeout: 3000 }), expect.any(Function))
  else expect(killGroup).toHaveBeenCalledWith(-4242, 'SIGTERM')
}

describe('HostManager 启动诊断', () => {
  let child: ReturnType<typeof makeChild>
  let host: HostManager

  beforeEach(() => {
    vi.useFakeTimers()
    execFile.mockImplementation((_file, _args, _options, callback: (error: Error | null) => void) => callback(null))
    killGroup = vi.spyOn(process, 'kill').mockReturnValue(true)
    vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    cipher.isEncryptionAvailable.mockReturnValue(true)
    cipher.getSelectedStorageBackend.mockReturnValue('keychain')
    cipher.decryptString.mockImplementation((value: Buffer) => value.toString().slice(7))
    child = makeChild()
    spawn.mockReturnValue(child)
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node' })
  })

  afterEach(() => {
    void host.stop()
    child.emit('exit', 0)
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('超时带最后启动阶段，拒绝并发请求时保留原因，并结束子进程', async () => {
    const started = host.start().catch((error: unknown) => error)
    const pending = host.request('session.list', {}).catch((error: unknown) => error)
    child.stderr.write('[startup] +20ms 加载 Host 模块\n')
    child.stderr.write('[startup] +80ms 初始化模型运行时\n其他诊断\n')
    await vi.advanceTimersByTimeAsync(60_000)
    const message = '引擎握手超时（60000ms）；最后阶段：[startup] +80ms 初始化模型运行时'
    expect(await started).toEqual(new Error(message))
    expect(await pending).toEqual(new Error(message))
    expectTreeTermination()
    expect(host.getStatus()).toEqual({ state: 'failed', nodeVersion: null, error: message })
    child.emit('exit', null)
    expect(host.getStatus().state).toBe('failed')
  })

  it('Host 尚未输出日志时明确区分，不伪造初始化阶段', async () => {
    const started = host.start().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await started).toEqual(new Error('引擎握手超时（60000ms）；最后阶段：尚未收到 Host 启动阶段日志'))
  })

  it('正常握手清除计时器，stderr 阶段日志不干扰响应', async () => {
    const started = host.start()
    child.stderr.write('[startup] +100ms initialize 完成\n')
    const readyLine = '[main] host ready (node v22.23.5, bin /runtime/node)'
    expect(console.info).not.toHaveBeenCalledWith(readyLine)
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { node: 'v22.23.5', httpPort: 12345 } }) + '\n')
    await started
    await vi.advanceTimersByTimeAsync(15_000)
    expect(host.getStatus()).toEqual({ state: 'running', nodeVersion: 'v22.23.5', error: null })
    expect(host.getHttpPort()).toBe(12345)
    expect(console.info).toHaveBeenCalledWith(readyLine)
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('联调换入口等待旧Host退出，阻止过渡期请求，保留事件订阅和现读凭据', async () => {
    const next = makeChild(), sink = vi.fn(), subscriber = vi.fn()
    host = new HostManager({ entryPath: '/app/old/host.js', nodeBin: '/runtime/node', readCredentials: () => ({ mock: { apiKey: 'latest' } }) })
    host.setEventSink(sink); host.subscribeEvents(subscriber)
    const frames: Array<{ id: number; method: string; params: unknown }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const started = host.start()
    child.stdout.write(JSON.stringify({ id: 1, result: { node: 'v22.23.5' } }) + '\n'); await started
    const initialGeneration = host.getGeneration()
    const changing = host.replaceDevelopmentEntry('/app/new/host.js', '/app/new/office-worker.js')
    expect(host.replaceDevelopmentEntry('/app/new/host.js', '/app/new/office-worker.js')).toBe(changing)
    await expect(host.request('session.list', {})).rejects.toThrow('联调更新')
    await vi.advanceTimersByTimeAsync(0)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(frames.at(-1)?.method).toBe('host.shutdown')
    const nextFrames: Array<{ id: number; method: string; params: unknown }> = []
    next.stdin.on('data', (line: Buffer) => {
      const frame = JSON.parse(line.toString()) as typeof nextFrames[number]; nextFrames.push(frame)
      if (frame.method === 'initialize') queueMicrotask(() => next.stdout.write(JSON.stringify({ id: frame.id, result: { node: 'v22.23.5' } }) + '\n'))
    })
    spawn.mockReturnValue(next)
    child.exitCode = 0; child.emit('exit', 0)
    await changing
    const launch = spawn.mock.lastCall as unknown[]
    expect(launch.slice(0, 2)).toEqual(['/runtime/node', ['/app/new/host.js']])
    expect(launch[2]).toMatchObject({ env: { COGENT_OFFICE_WORKER: '/app/new/office-worker.js' } })
    expect(nextFrames[0].params).toMatchObject({ credentials: { mock: { apiKey: 'latest' } } })
    expect(host.getGeneration()).toBe(initialGeneration + 1)
    const event = { jsonrpc: '2.0', method: 'files.invalidated', params: {} }
    next.stdout.write(JSON.stringify(event) + '\n')
    expect(subscriber).toHaveBeenLastCalledWith(event); expect(sink).toHaveBeenLastCalledWith(event)
    next.exitCode = 0; next.emit('exit', 0)
    next.stdin.destroy(); next.stdout.destroy(); next.stderr.destroy()
  })

  it('切号在联调排空期间撤销后，不再启动新Host或回退写者', async () => {
    const started = host.start()
    child.stdout.write(JSON.stringify({ id: 1, result: { node: 'v22.23.5' } }) + '\n'); await started
    const abort = new AbortController()
    const replacement = host.replaceDevelopmentEntry('/app/new/host.js', '/app/new/office-worker.js', abort.signal)
    const rejected = expect(replacement).rejects.toThrow('插件已停止')
    await vi.advanceTimersByTimeAsync(0)
    abort.abort(); child.exitCode = 0; child.emit('exit', 0)
    await rejected
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(host.getStatus().state).toBe('stopped')
  })

  it('打印事件仅送私有壳出口，确认绑定Host代次；断开撤销所有未完打印', async () => {
    const privateSink = vi.fn(), publicSink = vi.fn()
    const frames: Array<{ id: number; method: string; params: unknown }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node', beforeSend: () => { throw new Error('renderer未授权') } })
    host.setOfficePrintSink(privateSink); host.setEventSink(publicSink)
    const started = host.start()
    child.stdout.write(JSON.stringify({ id: 1, result: { node: 'v22.23.5' } }) + '\n'); await started
    const generation = host.getGeneration(), requestId = crypto.randomUUID(), unfinished = crypto.randomUUID()
    const emit = (method: string, params: unknown) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    emit('office.print.request', { requestId, html: '<h1>private</h1>' })
    expect(privateSink).toHaveBeenCalledWith(expect.objectContaining({ method: 'office.print.request', params: { requestId, html: '<h1>private</h1>' } }), generation)
    expect(publicSink).not.toHaveBeenCalled()
    emit('office.print.request', null)
    expect(privateSink).toHaveBeenCalledTimes(1)
    await expect(host.confirmOfficePrint({ requestId }, generation - 1)).rejects.toThrow('host closed')
    const confirmation = host.confirmOfficePrint({ requestId, pdfBase64: 'JVBERi0=' }, generation)
    expect(frames[1]).toMatchObject({ method: 'office.print.result', params: { requestId } })
    child.stdout.write(JSON.stringify({ id: frames[1].id, result: { accepted: true } }) + '\n'); await confirmation
    emit('office.print.request', { requestId: unfinished, html: '<h1>unfinished</h1>' })
    child.emit('exit', 1)
    expect(privateSink).toHaveBeenLastCalledWith({ jsonrpc: '2.0', method: 'office.print.cancel', params: { requestId: unfinished } }, generation)
    await expect(host.confirmOfficePrint({ requestId: unfinished }, generation)).rejects.toThrow('host closed')
  })

  it('冷依赖加载超过旧的 15 秒窗口仍能就绪，并保留排队请求', async () => {
    const started = host.start()
    const listed = host.request('session.list', {})
    child.stderr.write('[startup] +192ms 加载 Host 模块\n')
    await vi.advanceTimersByTimeAsync(42_000)
    expect(host.getStatus().state).toBe('starting')
    expect(child.kill).not.toHaveBeenCalled()
    child.stdout.write(JSON.stringify({ id: 1, result: { node: 'v22.23.5' } }) + '\n')
    await started
    await Promise.resolve()
    child.stdout.write(JSON.stringify({ id: 2, result: { sessions: [] } }) + '\n')
    expect(await listed).toEqual({ sessions: [] })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(host.getStatus().state).toBe('running')
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('启动进程出错时立即失败，不等冷启动预算耗尽', async () => {
    const started = host.start().catch((error: unknown) => error)
    child.emit('error', new Error('spawn ENOENT'))
    expect(await started).toEqual(new Error('host closed: spawn ENOENT'))
    expect(host.getStatus().state).toBe('failed')
    // 握手失败路径已结束子进程；真正的 exit 到达后结束等待不再留计时器
    expectTreeTermination()
    child.emit('exit', 1)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0))
  })

  it('启动期的新增、替换、删除逐项应用，普通请求等到凭据交接完成', async () => {
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node', readCredentials: () => ({ test: { apiKey: 'old' } }) })
    const frames: Array<{ id: number; method: string; params: unknown }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const reply = (index: number, result: unknown = { ok: true }) => child.stdout.write(JSON.stringify({ id: frames[index].id, result }) + '\n')
    const starting = host.start()
    expect(frames[0].params).toMatchObject({ credentials: { test: { apiKey: 'old' } } })
    const first = host.applyCredential('test', 'new', 'deepseek-official')
    const second = host.applyCredential('other', 'added')
    const third = host.applyCredential('test')
    const listed = host.request('session.list', {})
    expect(frames.map(frame => frame.method)).toEqual(['initialize'])
    reply(0, { node: 'v22.23.5' })
    await vi.advanceTimersByTimeAsync(0)
    expect(frames[1]).toMatchObject({ method: 'credentials.set', params: { providerId: 'test', apiKey: 'new', hostedSearch: 'deepseek-official' } })
    expect(host.getStatus().state).toBe('starting')
    reply(1); await first; await vi.advanceTimersByTimeAsync(0)
    expect(frames[2]).toMatchObject({ method: 'credentials.set', params: { providerId: 'other', apiKey: 'added' } })
    reply(2); await second; await vi.advanceTimersByTimeAsync(0)
    expect(frames[3]).toMatchObject({ method: 'credentials.remove', params: { providerId: 'test' } })
    reply(3); await third; await starting; await vi.advanceTimersByTimeAsync(0)
    expect(frames[4].method).toBe('session.list')
    reply(4, []); expect(await listed).toEqual([])
  })

  it('旧进程迟到退出与回包不能关闭新进程，每次启动现读凭据', async () => {
    const readCredentials = vi.fn(() => ({ test: { apiKey: 'current' } }))
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node', readCredentials })
    const first = host.start().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await first).toBeInstanceOf(Error)
    const old = child
    child = makeChild(); spawn.mockReturnValue(child)
    const frames: Array<{ id: number }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const starting = host.start()
    old.emit('exit', 1)
    await vi.advanceTimersByTimeAsync(0)
    old.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v1.0.0' } }) + '\n')
    child.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v22.23.5' } }) + '\n')
    await starting
    expect(readCredentials).toHaveBeenCalledTimes(2)
    expect(host.getStatus().state).toBe('running')
    expect(child.kill).not.toHaveBeenCalled()
    old.stdin.destroy(); old.stdout.destroy(); old.stderr.destroy()
  })

  it.each(['JSON损坏', '解密失败', '安全存储不可用', 'basic_text后端'])('MCP凭据%s不阻断Host启动握手，保留原文件与故障诊断', async (failure) => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-mcp-startup-'))
    try {
      const path = join(root, 'mcp-credentials.json')
      const content = failure === 'JSON损坏' ? '{bad-json' : JSON.stringify({ version: 1,
        oauthStates: { old: Buffer.from('cipher:{"serverUrl":"https://mcp.example"}').toString('base64') } })
      writeFileSync(path, content)
      if (failure === '解密失败') cipher.decryptString.mockImplementationOnce(() => { throw new Error('DPAPI 解密失败') })
      if (failure === '安全存储不可用') cipher.isEncryptionAvailable.mockReturnValue(false)
      if (failure === 'basic_text后端') {
        vi.stubGlobal('process', { ...process, platform: 'linux' })
        cipher.getSelectedStorageBackend.mockReturnValue('basic_text')
      }
      const store = new McpCredentialStore(root)
      host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node', readMcpCredentials: () => store.readAll() })
      const frames: Array<{ id: number; params: unknown }> = []
      child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
      const starting = host.start()
      expect(frames[0].params).toMatchObject({ mcpOAuthStates: {} })
      expect(frames[0].params).not.toHaveProperty('mcpSecrets')
      child.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v22.23.5' } }) + '\n')
      await starting
      expect(host.getStatus().state).toBe('running')
      expect(child.kill).not.toHaveBeenCalled()
      expect(store.status().error).not.toBeNull()
      expect(readFileSync(path, 'utf8')).toBe(content)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('MCP OAuth快照与启动期变更按提交顺序交接，普通请求等待新凭据生效', async () => {
    let latest = { oauthStates: { server: { token: 'old' } } }
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node',
      readMcpCredentials: () => latest })
    const frames: Array<{ id: number; method: string; params: unknown }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const reply = (index: number, result: unknown = { ok: true }) => child.stdout.write(JSON.stringify({ id: frames[index].id, result }) + '\n')
    const starting = host.start()
    expect(frames[0].params).toMatchObject({ mcpOAuthStates: { server: { token: 'old' } } })
    latest = { oauthStates: { server: { token: 'new' } } }
    const changed = host.applyMcpCredentials(latest)
    const listed = host.request('session.list', {})
    reply(0, { node: 'v22.23.5' })
    await vi.advanceTimersByTimeAsync(0)
    expect(frames[1]).toMatchObject({ method: 'mcp.secrets.sync', params: { oauthStates: { server: { token: 'new' } } } })
    expect(host.getStatus().state).toBe('starting')
    reply(1); await changed; await starting; await vi.advanceTimersByTimeAsync(0)
    expect(frames[2].method).toBe('session.list')
    reply(2, []); expect(await listed).toEqual([])
  })

  it('等待握手时新增OAuth状态不被旧快照清空，登出的删除仍生效', async () => {
    let latest: { oauthStates: Record<string, unknown> } = { oauthStates: { first: { token: 'old' } } }
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node', readMcpCredentials: () => latest })
    const frames: Array<{ id: number; method: string; params: unknown }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const reply = (index: number, result: unknown = { ok: true }) => child.stdout.write(JSON.stringify({ id: frames[index].id, result }) + '\n')
    const starting = host.start()
    latest = { oauthStates: { first: { token: 'new' } } }
    const changed = host.applyMcpCredentials(latest)
    // 模拟initialize期间另一条OAuth保存链已在main提交，旧排队载荷仍没有该状态。
    latest = { oauthStates: { ...latest.oauthStates, second: { token: 'authorized' } } }
    reply(0, { node: 'v22.23.5' })
    await vi.advanceTimersByTimeAsync(0)
    expect(frames[1]).toMatchObject({ method: 'mcp.secrets.sync', params: { oauthStates: { first: { token: 'new' }, second: { token: 'authorized' } } } })
    reply(1); await changed; await starting
    latest = { oauthStates: { second: { token: 'authorized' } } }
    const removed = host.applyMcpCredentials(latest)
    await vi.advanceTimersByTimeAsync(0)
    expect(frames[2]).toMatchObject({ method: 'mcp.secrets.sync', params: { oauthStates: { second: { token: 'authorized' } } } })
    expect((frames[2].params as { oauthStates: Record<string, unknown> }).oauthStates).not.toHaveProperty('first')
    reply(2); await removed
  })

  it('MCP OAuth私有事件不广播，保存确认不等待握手且拒绝旧代确认', async () => {
    const frames: Array<{ id: number; method: string }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const renderer = vi.fn(), privateEvents = vi.fn()
    host.setEventSink(renderer)
    host.setMcpEventSink(privateEvents)
    const starting = host.start()
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'mcp.oauth.persistState', params: { requestId: 'save-1', key: 'synthetic', state: { serverUrl: 'https://mcp.example' } } }) + '\n')
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'mcp.oauth.openUrl', params: { loginId: 'login-1', url: 'https://auth.example' } }) + '\n')
    expect(privateEvents).toHaveBeenCalledTimes(2)
    expect(renderer).not.toHaveBeenCalled()
    const confirmation = host.confirmMcpPersistence({ requestId: 'save-1' }, host.getGeneration())
    expect(frames[1].method).toBe('mcp.oauth.persistResult')
    child.stdout.write(JSON.stringify({ id: frames[1].id, result: { ok: true } }) + '\n')
    await confirmation
    child.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v22.23.5' } }) + '\n')
    await starting
    await expect(host.confirmMcpPersistence({ requestId: 'save-1' }, host.getGeneration() - 1)).rejects.toThrow('host closed')
  })

  it('正常停止先发私有清理请求，收到确认后才结束子进程', async () => {
    const frames: Array<{ id: number; method: string }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const starting = host.start()
    child.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v22.23.5' } }) + '\n')
    await starting
    const stopping = host.stop()
    expect(frames.at(-1)!.method).toBe('host.shutdown')
    expect(child.kill).not.toHaveBeenCalled()
    child.stdout.write(JSON.stringify({ id: frames.at(-1)!.id, result: { ok: true } }) + '\n')
    await vi.waitFor(expectTreeTermination)
    child.emit('exit', 0)
    await stopping
    expectTreeTermination()
    expect(host.getStatus().state).toBe('stopped')
  })

  it('Host 明确报告清理失败仍继续确认退出，但向关停与更新 owner 保留失败', async () => {
    const starting = host.start()
    child.stdout.write(JSON.stringify({ id: 1, result: { node: 'v22.23.5' } }) + '\n')
    await starting
    const stopping = host.stop()
    const rejected = expect(stopping).rejects.toThrow('mock shutdown failure')
    child.stdout.write(JSON.stringify({ id: 2, error: { message: 'mock shutdown failure' } }) + '\n')
    await vi.advanceTimersByTimeAsync(0)
    expectTreeTermination()
    child.exitCode = 0; child.emit('exit', 0)
    await rejected
    await expect(host.stop()).resolves.toBeUndefined()
  })

  it('启动等待旧进程退出时撤销实例，迟到退出不能拉起新写者', async () => {
    const lifetime = new AbortController()
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node', signal: lifetime.signal })
    const starting = host.start()
    child.stdout.write(JSON.stringify({ id: 1, result: { node: 'v22.23.5' } }) + '\n')
    await starting
    const stopping = host.stop()
    child.stdout.write(JSON.stringify({ id: 2, result: { ok: true } }) + '\n')
    await vi.advanceTimersByTimeAsync(0)
    const restarting = host.start()
    const rejected = expect(restarting).rejects.toThrow('实例已停止')
    lifetime.abort()
    child.exitCode = 0; child.emit('exit', 0)
    await stopping
    await rejected
    expect(spawn).toHaveBeenCalledOnce()
    await expect(host.start()).rejects.toThrow('实例已停止')
    await expect(host.request('session.list', {})).rejects.toThrow('实例已停止')
  })

  it('绑定 Host 代次的请求在发出前拒绝旧授权，Guest 签发与撤销带上主体', async () => {
    const frames: Array<{ id: number; method: string; params: unknown }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const starting = host.start()
    child.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v22.23.5' } }) + '\n')
    await starting
    const generation = host.getGeneration()
    await expect(host.requestAtGeneration('session.list', {}, generation - 1)).rejects.toThrow('generation changed')
    expect(frames).toHaveLength(1)
    const issued = host.issueCapability('write', { kind: 'guest', subjectId: 'doc-a' })
    await vi.advanceTimersByTimeAsync(0)
    expect(frames[1]).toMatchObject({ method: 'capability.issue', params: { scope: 'write', constraints: { kind: 'guest', subjectId: 'doc-a' } } })
    child.stdout.write(JSON.stringify({ id: frames[1].id, result: { ticket: 'one-use', scope: 'write', expiresAt: 30000 } }) + '\n')
    await issued
    expect(await host.revokeCapability('doc-a', generation - 1)).toEqual({ revoked: false })
    expect(frames).toHaveLength(2)
    const revoked = host.revokeCapability('doc-a', generation)
    expect(frames[2]).toMatchObject({ method: 'capability.revoke', params: { subjectId: 'doc-a' } })
    child.stdout.write(JSON.stringify({ id: frames[2].id, result: { revoked: true } }) + '\n')
    expect(await revoked).toEqual({ revoked: true })
  })

  it('请求等凭据交接期间 Host 关闭时拒绝旧授权，不向后来的进程投递', async () => {
    const frames: Array<{ id: number; method: string }> = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    const starting = host.start()
    child.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v22.23.5' } }) + '\n')
    await starting
    const changed = host.applyCredential('test', 'new').catch((error: unknown) => error)
    const requested = host.requestAtGeneration('session.list', {}, host.getGeneration()).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(frames.at(-1)?.method).toBe('credentials.set')
    child.emit('exit', 1)
    expect(await changed).toBeInstanceOf(Error)
    expect(await requested).toBeInstanceOf(Error)
    expect(frames.some(frame => frame.method === 'session.list')).toBe(false)
    expect(await host.revokeCapability('old-document', host.getGeneration())).toEqual({ revoked: false })
  })
})

describe('HostManager 进程边界', () => {
  let child: ReturnType<typeof makeChild>
  let host: HostManager
  let frames: Array<{ id: number; method: string }>
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    killGroup = vi.spyOn(process, 'kill').mockReturnValue(true)
    execFile.mockReset().mockImplementation((_file, _args, _options, callback: (error: Error | null) => void) => callback(null))
    child = makeChild()
    spawn.mockReset().mockReturnValue(child)
    frames = []
    child.stdin.on('data', (line: Buffer) => frames.push(JSON.parse(line.toString()) as typeof frames[number]))
    host = new HostManager({ entryPath: '/app/host.js', nodeBin: '/runtime/node', maxFrameBytes: 1024 })
  })
  afterEach(async () => {
    const stopped = host.stop().catch(() => {})
    child.emit('exit', 0)
    await stopped
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy()
    vi.useRealTimers(); vi.restoreAllMocks()
  })
  async function ready(): Promise<void> {
    const starting = host.start()
    child.stdout.write(JSON.stringify({ id: frames[0].id, result: { node: 'v22.23.5', httpPort: 1234 } }) + '\n')
    await starting
  }
  it.each(['provider', 'mcp'] as const)('%s 凭据同步失败仍向保存者报错，普通请求与后续同步不被永久阻断', async kind => {
    await ready()
    const change = (): Promise<void> => kind === 'provider' ? host.applyCredential('test', 'new') : host.applyMcpCredentials({ oauthStates: {} })
    const changed = change().catch((error: unknown) => error)
    const listed = host.request('session.list', {})
    await vi.advanceTimersByTimeAsync(0)
    expect(frames.at(-1)!.method).toBe(kind === 'provider' ? 'credentials.set' : 'mcp.secrets.sync')
    child.stdout.write(JSON.stringify({ id: frames.at(-1)!.id, error: { message: 'synthetic sync failure' } }) + '\n')
    expect((await changed as Error).message).toContain('已保存')
    await vi.advanceTimersByTimeAsync(0)
    expect(frames.at(-1)!.method).toBe('session.list')
    child.stdout.write(JSON.stringify({ id: frames.at(-1)!.id, result: [] }) + '\n')
    expect(await listed).toEqual([])
    const retry = change()
    await vi.advanceTimersByTimeAsync(0)
    child.stdout.write(JSON.stringify({ id: frames.at(-1)!.id, result: { ok: true } }) + '\n')
    await retry
    expect(host.getStatus().state).toBe('running')
  })
  it('stdin EPIPE 不炸主进程，在途请求拒绝并落 failed', async () => {
    await ready()
    const pending = host.request('session.list', {}).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(() => child.stdin.emit('error', new Error('write EPIPE'))).not.toThrow()
    expect(await pending).toEqual(new Error('host closed: 引擎标准输入不可写: write EPIPE'))
    expect(host.getStatus()).toMatchObject({ state: 'failed', error: '引擎标准输入不可写: write EPIPE' })
    expectTreeTermination()
    await expect(host.request('session.list', {})).rejects.toThrow('host closed')
  })
  it.each(['', '\n'])('stdout 超限不因末尾换行 %j 放过，并拒绝在途请求', async newline => {
    await ready()
    const pending = host.request('session.list', {}).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    child.stdout.write('x'.repeat(1025) + newline)
    expect(await pending).toEqual(new Error('host closed: 引擎输出帧超过上限（1025 字节）'))
    expect(host.getStatus().state).toBe('failed')
    expectTreeTermination()
  })
  it('stderr 超限按失败收尾，避免只停读使管道反压卡住 Host', async () => {
    await ready()
    child.stderr.write('y'.repeat(1024 * 1024 + 1) + '\n')
    expect(host.getStatus().state).toBe('failed')
    expect(host.getStatus().error).toContain('诊断行超过上限')
    expectTreeTermination()
  })
  it('合法 JSON 的 null/原始值/数组畸形响应不炸主进程', async () => {
    await ready()
    expect(() => child.stdout.write('null\ntrue\n[]\n')).not.toThrow()
    expect(host.getStatus().state).toBe('running')
  })
  it('stop 在进程真实退出前保持等待；重启不能越过旧进程终止', async () => {
    await ready()
    const stopped = host.stop()
    child.stdout.write(JSON.stringify({ id: frames.at(-1)!.id, result: { ok: true } }) + '\n')
    await vi.advanceTimersByTimeAsync(0)
    expectTreeTermination()
    const completed = vi.fn()
    void stopped.then(completed)
    const replacement = makeChild()
    const replacementFrames: Array<{ id: number }> = []
    replacement.stdin.on('data', (line: Buffer) => replacementFrames.push(JSON.parse(line.toString()) as { id: number }))
    spawn.mockReturnValue(replacement)
    const restarted = host.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(completed).not.toHaveBeenCalled()
    expect(spawn).toHaveBeenCalledOnce()
    child.emit('exit', 0)
    await stopped
    await vi.advanceTimersByTimeAsync(0)
    expect(spawn).toHaveBeenCalledTimes(2)
    replacement.stdout.write(JSON.stringify({ id: replacementFrames[0].id, result: { node: 'v22.23.5' } }) + '\n')
    await restarted
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy()
    child = replacement
    expect(host.getStatus().state).toBe('running')
  })
  it('未确认退出时 stop 拒绝而不伪报成功；失败进程仍须先收回再重启', async () => {
    await ready()
    const stopped = host.stop().catch((error: unknown) => error)
    child.stdout.write(JSON.stringify({ id: frames.at(-1)!.id, result: { ok: true } }) + '\n')
    await vi.advanceTimersByTimeAsync(6001)
    expect(await stopped).toEqual(new Error('引擎强制终止后仍未确认退出'))
    expect(host.getStatus().state).toBe('failed')
    const replacement = makeChild()
    const replacementFrames: Array<{ id: number }> = []
    replacement.stdin.on('data', (line: Buffer) => replacementFrames.push(JSON.parse(line.toString()) as { id: number }))
    spawn.mockReturnValue(replacement)
    const restarted = host.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(spawn).toHaveBeenCalledOnce()
    child.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(0)
    expect(spawn).toHaveBeenCalledTimes(2)
    replacement.stdout.write(JSON.stringify({ id: replacementFrames[0].id, result: { node: 'v22.23.5' } }) + '\n')
    await restarted
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy()
    child = replacement
    expect(host.getStatus().state).toBe('running')
  })
})
