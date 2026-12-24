/** P6.1 MV3 扩展回环桥、目录同步与共享传输适配器单测。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { GuestInspector } from '../../../../../src/electron/main/browser/inspection/inspector'
import { ExtensionBridge, MemoryExtensionAuthStore } from '../../../../../src/electron/main/browser/external/extension-bridge'
import { EXTENSION_BRIDGE_PATH, EXTENSION_ID, EXTENSION_PROTOCOL_VERSION } from '../../../../../src/electron/main/browser/external/extension-constants'
import { syncBrowserExtensionDirectory } from '../../../../../src/electron/main/browser/external/extension-sync'

const tempDirs: string[] = []
const bridges: ExtensionBridge[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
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

async function performHello(ws: WebSocket, payload: Record<string, unknown>) {
  const welcome = new Promise<Record<string, unknown>>((resolve, reject) => {
    ws.once('message', data => resolve(rawToJson(data)))
    ws.once('close', (code, reason) => reject(new Error(`closed:${code}:${reason.toString()}`)))
  })
  ws.send(JSON.stringify({
    type: 'hello',
    protocolVersion: EXTENSION_PROTOCOL_VERSION,
    extId: EXTENSION_ID,
    browserHint: 'edge',
    attachedTabs: [],
    ...payload
  }))
  return welcome
}

describe('ExtensionBridge', () => {
  it('拒绝非法 Origin 与缺失 Origin，仅放行预期扩展 Origin 并下发/校验重连 token', async () => {
    const authStore = new MemoryExtensionAuthStore()
    const bridge = new ExtensionBridge({ portStart: 19620, portEnd: 19629, authStore })
    bridges.push(bridge)
    const port = await bridge.start()

    expect((await connectExtension(port, { Origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await connectExtension(port, { Origin: 'null' })).status).toBe(403)
    expect((await connectExtension(port, {})).status).toBe(403)

    // 首次免对码连接并领取 token
    const valid = await connectExtension(port, { Origin: `chrome-extension://${EXTENSION_ID}` })
    expect(valid.status).toBe(101)
    const welcome = await performHello(valid.ws!, { installId: 'prof-1', runtimeInstanceId: 'run-1', reconnectToken: null })
    expect(typeof welcome.token).toBe('string')
    expect(bridge.listProfiles()).toHaveLength(1)
    expect(bridge.listProfiles()[0]).toMatchObject({ installId: 'prof-1', runtimeInstanceId: 'run-1', browser: 'edge' })

    // 错误 token 冒充同一 installId 须被拒绝（4001）
    const spoof = await connectExtension(port, { Origin: `chrome-extension://${EXTENSION_ID}` })
    await expect(performHello(spoof.ws!, { installId: 'prof-1', runtimeInstanceId: 'run-2', reconnectToken: 'wrong' })).rejects.toThrow('closed:4001')

    // 正确 token 重连且检测 runtimeInstanceId 变更
    const runtimeChangedEvents: boolean[] = []
    bridge.onEvent(ev => {
      if (ev.type === 'connected') runtimeChangedEvents.push(ev.runtimeChanged)
    })
    const reconnect = await connectExtension(port, { Origin: `chrome-extension://${EXTENSION_ID}` })
    const welcome2 = await performHello(reconnect.ws!, { installId: 'prof-1', runtimeInstanceId: 'run-2', reconnectToken: welcome.token })
    expect(welcome2.token).toBe(welcome.token)
    expect(runtimeChangedEvents).toContain(true)
  })

  it('端口冲突时自动顺延至下一可用回环端口', async () => {
    const b1 = new ExtensionBridge({ portStart: 19630, portEnd: 19635 })
    const b2 = new ExtensionBridge({ portStart: 19630, portEnd: 19635 })
    bridges.push(b1, b2)
    const p1 = await b1.start()
    const p2 = await b2.start()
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
    await performHello(ws!, { installId: 'prof-cdp', runtimeInstanceId: 'rt-1', reconnectToken: null })

    const transport = bridge.createTransport('prof-cdp', 'rt-1', 42)
    expect(transport.ownsAttachment).toBe(false)
    let invalidatedReason = ''
    const inspector = new GuestInspector(transport, reason => { invalidatedReason = reason })
    const world = await inspector.start()
    expect(world).toEqual({ id: 'root-frame', session: undefined, contextId: 11 })
    expect(bridge.isTabAttached('prof-cdp', 42)).toBe(true)

    // 单次观察关闭只清理监听，不能解除回合级共享调试连接
    inspector.close()
    expect(detachedTabs).toEqual([])
    expect(bridge.isTabAttached('prof-cdp', 42)).toBe(true)

    // 第二个观察复用同一连接，期间用户取消黄条触发中断
    const inspector2 = new GuestInspector(transport, reason => { invalidatedReason = reason })
    await inspector2.start()
    ws!.send(JSON.stringify({ type: 'event', event: 'debuggerDetach', tabId: 42, reason: 'canceled_by_user' }))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(invalidatedReason).toBe('网页调试连接已断开')
    expect(bridge.isTabAttached('prof-cdp', 42)).toBe(false)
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
    manifest.version = '0.2.0'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const r3 = syncBrowserExtensionDirectory(src, dst)
    expect(r3.updated).toBe(true)
    expect(r3.version).toBe('0.2.0')
  })
})
