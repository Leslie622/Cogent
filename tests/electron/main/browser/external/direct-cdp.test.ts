/** P6.2 直连 CDP 回环校验、目标过滤、ownsInstance 边界与启动器发现测试。 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { DirectCdpClient, validateLoopbackCdpEndpoint } from '../../../../../src/electron/main/browser/external/direct-cdp'
import { discoverBrowserExecutable } from '../../../../../src/electron/main/browser/external/launcher'

const servers: Server[] = []
const wssList: WebSocketServer[] = []
const clients: DirectCdpClient[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close()
  for (const wss of wssList.splice(0)) await new Promise<void>(resolve => wss.close(() => resolve()))
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function startMockCdpServer(options: { overrideWsUrl?: string; browser?: string } = {}) {
  return new Promise<{ port: number; browserMethods: string[]; detachedSessions: string[] }>((resolve, reject) => {
    const browserMethods: string[] = []
    const detachedSessions: string[] = []
    const server = createServer((req, res) => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          Browser: options.browser ?? 'MockBrowser/1.0',
          webSocketDebuggerUrl: options.overrideWsUrl ?? `ws://127.0.0.1:${port}/devtools/browser/mock-1`
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    const wss = new WebSocketServer({ server, path: '/devtools/browser/mock-1' })
    servers.push(server)
    wssList.push(wss)
    wss.on('connection', ws => {
      ws.on('message', raw => {
        const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw)
        const msg = JSON.parse(buf.toString('utf8')) as { id: number; method: string; params?: { targetId?: string; sessionId?: string }; sessionId?: string }
        if (!msg.sessionId) browserMethods.push(msg.method)
        if (msg.method === 'Target.setDiscoverTargets') {
          ws.send(JSON.stringify({ id: msg.id, result: {} }))
          const emit = (targetId: string, type: string, url: string, title: string) => {
            ws.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId, type, url, title } } }))
          }
          emit('t-page', 'page', 'https://app.example.com/list', '业务列表')
          emit('t-webview', 'webview', 'http://127.0.0.1:3000/embed', 'Electron 内嵌页')
          emit('t-iframe', 'iframe', 'https://frame.example.com/', '子帧')
          emit('t-internal', 'page', 'chrome://settings', '设置')
          return
        }
        if (msg.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `sid-${msg.params?.targetId ?? 'x'}` } }))
          return
        }
        if (msg.method === 'Target.detachFromTarget') {
          if (msg.params?.sessionId) detachedSessions.push(msg.params.sessionId)
          ws.send(JSON.stringify({ id: msg.id, result: {} }))
          return
        }
        if (msg.method === 'Browser.close') {
          ws.send(JSON.stringify({ id: msg.id, result: {} }))
          return
        }
        if (msg.method === 'Runtime.evaluate') {
          ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { result: { value: 'OK' } } }))
          return
        }
        ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: {} }))
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ port: typeof addr === 'object' && addr ? addr.port : 0, browserMethods, detachedSessions })
    })
  })
}

describe('validateLoopbackCdpEndpoint', () => {
  it('接受端口简写与本机回环地址，拒绝外网、账密、受保护端口及非 http/ws 协议', async () => {
    expect(await validateLoopbackCdpEndpoint('9222')).toEqual({
      origin: 'http://127.0.0.1:9222',
      host: '127.0.0.1',
      port: 9222
    })
    expect((await validateLoopbackCdpEndpoint('http://[::1]:9333')).origin).toBe('http://[::1]:9333')
    await expect(validateLoopbackCdpEndpoint('http://example.com:9222')).rejects.toThrow('回环')
    await expect(validateLoopbackCdpEndpoint('http://192.168.1.2:9222')).rejects.toThrow('回环')
    await expect(validateLoopbackCdpEndpoint('http://user:pass@127.0.0.1:9222')).rejects.toThrow('用户名或密码')
    await expect(validateLoopbackCdpEndpoint('https://127.0.0.1:9222')).rejects.toThrow('http:// 或 ws://')
    await expect(validateLoopbackCdpEndpoint('19000', [19000])).rejects.toThrow('受保护端口')
  })

  it('拒绝 /json/version 返回的跨主机或跨端口 WebSocket 地址，允许 localhost 与回环 IP 互通', async () => {
    const mock = await startMockCdpServer({ overrideWsUrl: 'ws://evil.example.com:9222/devtools/browser/1' })
    const validated = await validateLoopbackCdpEndpoint(String(mock.port))
    await expect(DirectCdpClient.connect(validated, { ownsInstance: false })).rejects.toThrow('不一致')

    const mockLocal = await startMockCdpServer()
    const viaLocalhost = await validateLoopbackCdpEndpoint(`http://localhost:${mockLocal.port}`)
    const localClient = await DirectCdpClient.connect(viaLocalhost, { ownsInstance: false })
    clients.push(localClient)
    expect(localClient.isAlive).toBe(true)
  })
})

describe('DirectCdpClient', () => {
  it('仅保留 page 与 Electron webview 普通网页，借用模式 close 绝不发 Browser.close', async () => {
    const mock = await startMockCdpServer({ browser: 'Electron/40.0' })
    const validated = await validateLoopbackCdpEndpoint(String(mock.port))
    const client = await DirectCdpClient.connect(validated, { ownsInstance: false })
    clients.push(client)
    await new Promise(resolve => setTimeout(resolve, 40))

    expect(client.browserLabel).toBe('Electron/40.0')
    expect(client.listTargets().map(t => t.targetId)).toEqual(['t-page', 't-webview'])

    const transport = client.createTransport('t-webview')
    expect(transport.ownsAttachment).toBe(false)
    await transport.attach()
    const evalResult = await transport.send<{ result: { value: string } }>('Runtime.evaluate', { expression: '1+1' })
    expect(evalResult.result.value).toBe('OK')
    await transport.detach()
    expect(mock.detachedSessions).toEqual(['sid-t-webview'])

    await client.activateTarget('t-webview')
    expect(mock.browserMethods).toContain('Target.activateTarget')

    await client.closeTarget('t-webview')
    expect(mock.browserMethods).toContain('Target.closeTarget')
    expect(client.listTargets().map(t => t.targetId)).toEqual(['t-page'])

    await client.close()
    expect(mock.browserMethods).not.toContain('Browser.close')
  })

  it('自建隔离模式 close 会发送 Browser.close', async () => {
    const mock = await startMockCdpServer()
    const validated = await validateLoopbackCdpEndpoint(String(mock.port))
    const client = await DirectCdpClient.connect(validated, { ownsInstance: true })
    clients.push(client)
    await client.close()
    expect(mock.browserMethods).toContain('Browser.close')
  })
})

describe('discoverBrowserExecutable', () => {
  it('优先返回存在的自定义路径，自定义路径不存在时不误返该路径', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogent-browser-exe-'))
    tempDirs.push(dir)
    const fakeExe = join(dir, 'custom-browser.exe')
    writeFileSync(fakeExe, '')
    expect(discoverBrowserExecutable('chrome', fakeExe)).toBe(fakeExe)
    expect(discoverBrowserExecutable('edge', join(dir, 'missing.exe'))).not.toBe(join(dir, 'missing.exe'))
  })
})
