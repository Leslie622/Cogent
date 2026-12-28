/** P6.1 MV3 扩展回环桥、目录同步与共享传输适配器单测。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { GuestInspector } from '../../../../../src/electron/main/browser/inspection/inspector'
import { ExtensionBridge, MemoryExtensionAuthStore } from '../../../../../src/electron/main/browser/external/extension-bridge'
import { EXTENSION_BRIDGE_PATH, EXTENSION_ID, EXTENSION_PROTOCOL_VERSION } from '../../../../../src/electron/main/browser/external/extension-constants'
import { syncBrowserExtensionDirectory } from '../../../../../src/electron/main/browser/external/extension-sync'

const tempDirs: string[] = []
const bridges: ExtensionBridge[] = []
const sockets: WebSocket[] = []
const rawServers: WebSocketServer[] = []

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
  }
  for (const server of rawServers.splice(0)) {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  for (const bridge of bridges.splice(0)) await bridge.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function connectExtension(port: number, headers: Record<string, string>) {
  return new Promise<{ status: number; ws?: WebSocket }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${EXTENSION_BRIDGE_PATH}`, { headers })
    sockets.push(ws)
    let done = false
    const finish = (v: { status: number; ws?: WebSocket }) => {
      if (!done) { done = true; resolve(v) }
    }
    ws.once('open', () => finish({ status: 101, ws }))
    ws.once('unexpected-response', (_req, res) => finish({ status: res.statusCode ?? 0 }))
    ws.once('error', () => finish({ status: 0 }))
  })
}

function rawToJson(data: WebSocket.RawData): Record<string, unknown> {
  const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
  return JSON.parse(buf.toString('utf8')) as Record<string, unknown>
}

async function performHello(ws: WebSocket, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const welcome = new Promise<Record<string, unknown>>((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const msg = rawToJson(data)
      if (msg.type === 'welcome') {
        ws.off('close', onClose)
        resolve(msg)
      }
    }
    const onClose = (code: number, reason: Buffer) => {
      ws.off('message', onMessage)
      reject(new Error(`closed:${code}:${reason.toString()}`))
    }
    ws.on('message', onMessage)
    ws.once('close', onClose)
  })
  ws.send(JSON.stringify({ type: 'hello', protocolVersion: EXTENSION_PROTOCOL_VERSION, extId: EXTENSION_ID, ...payload }))
  return welcome
}

describe('ExtensionBridge 免对码握手与运行期防护', () => {
  it('拒绝非法 Origin 与错误重连 token，支持免对码首次连接、畸形帧容错与实例变更检测', async () => {
    const authStore = new MemoryExtensionAuthStore()
    const bridge = new ExtensionBridge({ portStart: 19620, portEnd: 19629, authStore })
    bridges.push(bridge)
    const port = await bridge.start()

    expect((await connectExtension(port, { Origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await connectExtension(port, { Origin: 'null' })).status).toBe(403)
    expect((await connectExtension(port, {})).status).toBe(403)

    const valid = await connectExtension(port, { Origin: `chrome-extension://${EXTENSION_ID}` })
    expect(valid.status).toBe(101)
    const welcome = await performHello(valid.ws!, {
      installId: 'prof-1', runtimeInstanceId: 'run-1', browserHint: 'edge', attachedTabs: []
    })
    expect(welcome.type).toBe('welcome')
    expect(typeof welcome.token).toBe('string')
    expect(bridge.listProfiles()).toHaveLength(1)
    expect(bridge.listProfiles()[0]).toMatchObject({ installId: 'prof-1', runtimeInstanceId: 'run-1', browser: 'edge' })

    // 畸形帧不崩溃连接桥
    valid.ws!.send('{not-json')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(bridge.listProfiles()).toHaveLength(1)

    // 错误 token 冒充同一 installId 须被拒绝（4001）
    const spoof = await connectExtension(port, { Origin: `chrome-extension://${EXTENSION_ID}` })
    await expect(performHello(spoof.ws!, {
      installId: 'prof-1', runtimeInstanceId: 'run-2', reconnectToken: 'wrong'
    })).rejects.toThrow('closed:4001')

    // 正确 token 重连并检测 runtimeInstanceId 变更
    const runtimeChangedEvents: boolean[] = []
    bridge.onEvent(ev => {
      if (ev.type === 'connected') runtimeChangedEvents.push(ev.runtimeChanged)
    })
    const reconnect = await connectExtension(port, { Origin: `chrome-extension://${EXTENSION_ID}` })
    await performHello(reconnect.ws!, {
      installId: 'prof-1', runtimeInstanceId: 'run-2', reconnectToken: welcome.token
    })
    expect(runtimeChangedEvents).toContain(true)
  })

  it('端口冲突自动顺延', async () => {
    const bridge = new ExtensionBridge({ portStart: 19630, portEnd: 19635 })
    const bridge2 = new ExtensionBridge({ portStart: 19630, portEnd: 19635 })
    bridges.push(bridge, bridge2)
    const p1 = await bridge.start()
    const p2 = await bridge2.start()
    expect(p1).toBe(19630)
    expect(p2).toBe(19631)
  })

  it('ExtensionCdpTransport 与 GuestInspector 协同：ownsAttachment=false 不误 detach，canceled_by_user 触发中断', async () => {
    const bridge = new ExtensionBridge({ portStart: 19640, portEnd: 19645 })
    bridges.push(bridge)
    const port = await bridge.start()

    const { ws } = await connectExtension(port, { Origin: `chrome-extension://${EXTENSION_ID}` })
    const detachedTabs: number[] = []
    ws!.on('message', raw => {
      const msg = rawToJson(raw) as { type: string; id?: number; method?: string; params?: { tabId?: number; cdpMethod?: string } }
      if (msg.type !== 'rpc') return
      if (msg.method === 'debugger.attach') {
        ws!.send(JSON.stringify({ type: 'response', id: msg.id, result: { attached: true, tabId: msg.params?.tabId } }))
      } else if (msg.method === 'debugger.detach') {
        if (typeof msg.params?.tabId === 'number') detachedTabs.push(msg.params.tabId)
        ws!.send(JSON.stringify({ type: 'response', id: msg.id, result: { detached: true } }))
      } else if (msg.method === 'debugger.send') {
        const res = msg.params?.cdpMethod === 'Page.getFrameTree'
          ? { frameTree: { frame: { id: 'root-frame' } } }
          : msg.params?.cdpMethod === 'Page.createIsolatedWorld'
            ? { executionContextId: 11 }
            : {}
        ws!.send(JSON.stringify({ type: 'response', id: msg.id, result: res }))
      }
    })
    await performHello(ws!, { installId: 'prof-cdp', runtimeInstanceId: 'rt-1' })

    const transport = bridge.createTransport('prof-cdp', 'rt-1', 42)
    expect(transport.ownsAttachment).toBe(false)
    let invalidatedReason = ''
    const inspector = new GuestInspector(transport, reason => { invalidatedReason = reason })
    const world = await inspector.start()
    expect(world).toEqual({ id: 'root-frame', session: undefined, contextId: 11 })
    expect(bridge.isTabAttached('prof-cdp', 42)).toBe(true)

    inspector.close()
    expect(detachedTabs).toEqual([])
    expect(bridge.isTabAttached('prof-cdp', 42)).toBe(true)

    const inspector2 = new GuestInspector(transport, reason => { invalidatedReason = reason })
    await inspector2.start()
    ws!.send(JSON.stringify({ type: 'event', event: 'debuggerDetach', tabId: 42, reason: 'canceled_by_user' }))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(invalidatedReason).toBe('网页调试连接已断开')
    expect(bridge.isTabAttached('prof-cdp', 42)).toBe(false)
  })

  it('service-worker.js 忽略 welcome 前的 rpc、支持免对码重连且允许 Page.reload', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 19420, path: EXTENSION_BRIDGE_PATH })
    rawServers.push(server)
    const receivedResponses: unknown[] = []
    let sawHello = false
    let releaseWelcome!: () => void
    const welcomeGate = new Promise<void>(resolve => { releaseWelcome = resolve })
    server.on('connection', ws => {
      // 在 welcome 前先发 rpc，扩展绝不得响应
      ws.send(JSON.stringify({ type: 'rpc', id: 1, method: 'tabs.list', params: {} }))
      ws.on('message', raw => {
        const msg = rawToJson(raw)
        if (msg.type === 'response') receivedResponses.push(msg)
        if (msg.type === 'hello') {
          sawHello = true
          void welcomeGate.then(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'welcome', protocolVersion: EXTENSION_PROTOCOL_VERSION, token: 'issued-token' }))
            }
          })
        }
      })
    })

    const source = readFileSync(join(process.cwd(), 'resources', 'browser-extension', 'service-worker.js'), 'utf8')
    const storageLocal = new Map<string, unknown>([['installId', 'sw-install'], ['reconnectToken_19420', 'legacy-token']])
    const storageSession = new Map<string, unknown>([['runtimeInstanceId', 'sw-rt']])
    const makeStorage = (map: Map<string, unknown>) => ({
      get: (keys: string | string[] | null) => {
        if (keys === null) return Promise.resolve(Object.fromEntries(map.entries()))
        if (typeof keys === 'string') return Promise.resolve(map.has(keys) ? { [keys]: map.get(keys) } : {})
        const out: Record<string, unknown> = {}
        for (const key of keys) if (map.has(key)) out[key] = map.get(key)
        return Promise.resolve(out)
      },
      set: (obj: Record<string, unknown>) => { for (const [k, v] of Object.entries(obj)) map.set(k, v); return Promise.resolve() },
      remove: (keys: string | string[]) => { for (const key of Array.isArray(keys) ? keys : [keys]) map.delete(key); return Promise.resolve() }
    })
    const noopEvent = { addListener: () => {} }
    let statusReply: Record<string, unknown> | undefined
    const runtimeListeners: Array<(msg: unknown, sender: unknown, sendResponse: (v: unknown) => void) => boolean> = []
    class FakeWebSocket {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 0
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number }) => void) | null = null
      private readonly real: WebSocket
      constructor(url: string) {
        this.real = new WebSocket(url, { headers: { Origin: `chrome-extension://${EXTENSION_ID}` } })
        sockets.push(this.real)
        this.real.on('open', () => { this.readyState = 1; this.onopen?.() })
        this.real.on('message', data => {
          const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
          this.onmessage?.({ data: buf.toString('utf8') })
        })
        this.real.on('error', () => { this.onerror?.() })
        this.real.on('close', code => { this.readyState = 3; this.onclose?.({ code }) })
      }
      send(data: string) { if (this.real.readyState === WebSocket.OPEN) this.real.send(data) }
      close(code?: number, reason?: string) { this.real.close(code, reason) }
    }
    expect(source).toContain("'Page.reload'")
    runInNewContext(source, {
      WebSocket: FakeWebSocket,
      crypto: globalThis.crypto,
      navigator: { userAgent: 'Chrome/130' },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      chrome: {
        runtime: { id: EXTENSION_ID, onInstalled: noopEvent, onStartup: noopEvent, onMessage: { addListener: (fn: (typeof runtimeListeners)[number]) => runtimeListeners.push(fn) } },
        storage: { local: makeStorage(storageLocal), session: makeStorage(storageSession) },
        alarms: { create: () => {}, clear: async () => {}, onAlarm: noopEvent },
        permissions: { contains: () => Promise.resolve(false) },
        debugger: { onEvent: noopEvent, onDetach: noopEvent, attach: () => Promise.resolve(), detach: () => Promise.resolve(), sendCommand: () => Promise.resolve({}) },
        tabs: { onCreated: noopEvent, onUpdated: noopEvent, onRemoved: noopEvent, query: () => Promise.resolve([]) },
        windows: { onFocusChanged: noopEvent }
      }
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(sawHello).toBe(true)
    expect(receivedResponses).toEqual([])
    releaseWelcome()
    await new Promise(resolve => setTimeout(resolve, 100))
    await new Promise<void>(resolve => {
      runtimeListeners[0]('status', {}, res => { statusReply = res as Record<string, unknown>; resolve() })
    })
    expect(statusReply?.connected).toBe(true)
    expect(storageLocal.get('reconnectToken')).toBe('issued-token')
    expect(storageLocal.has('reconnectToken_19420')).toBe(false)
  })
})

describe('syncBrowserExtensionDirectory', () => {
  it('按清单版本号首次拷贝、同版跳过、升版替换', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogent-ext-sync-'))
    tempDirs.push(dir)
    const src = join(dir, 'src')
    const dst = join(dir, 'dst')
    syncBrowserExtensionDirectory(join(process.cwd(), 'resources', 'browser-extension'), src)
    const r1 = syncBrowserExtensionDirectory(src, dst)
    expect(r1.updated).toBe(true)
    const r2 = syncBrowserExtensionDirectory(src, dst)
    expect(r2.updated).toBe(false)
    const manifestPath = join(src, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: string }
    manifest.version = '0.2.1'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const r3 = syncBrowserExtensionDirectory(src, dst)
    expect(r3.updated).toBe(true)
    expect(r3.version).toBe('0.2.1')
  })
})
