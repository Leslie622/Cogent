/** P6.1 MV3 扩展回环 WebSocket 桥与共享 CDP 传输适配器。 */
import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import { reserveInternalEndpoint } from '../../../../node/endpoint-policy'
import type { CdpDetachListener, CdpEventListener, CdpTransport } from '../inspection/transport'
import {
  EXTENSION_BRIDGE_PATH,
  EXTENSION_ID,
  EXTENSION_MAX_CLIENTS,
  EXTENSION_MAX_PAYLOAD_BYTES,
  EXTENSION_PORT_END,
  EXTENSION_PORT_START,
  EXTENSION_PROTOCOL_VERSION
} from './extension-constants'

export type ExternalBrowserBrand = 'chrome' | 'edge'

export interface ExtensionTabSummary {
  id: number
  windowId: number
  url: string
  title: string
  active: boolean
  status: string
  groupId: number
  incognito: boolean
}

export interface ExtensionWindowSummary {
  id: number
  focused: boolean
  state: string
}

export interface ExtensionProfileInfo {
  installId: string
  runtimeInstanceId: string
  browser: ExternalBrowserBrand
  attachedTabs: number[]
  connectedAt: number
}

export interface ExtensionAuthStore {
  getToken(installId: string): string | undefined
  setToken(installId: string, token: string): void
  deleteToken(installId: string): void
}

export class MemoryExtensionAuthStore implements ExtensionAuthStore {
  private readonly tokens = new Map<string, string>()
  getToken(installId: string): string | undefined { return this.tokens.get(installId) }
  setToken(installId: string, token: string): void { this.tokens.set(installId, token) }
  deleteToken(installId: string): void { this.tokens.delete(installId) }
}

export type ExtensionBridgeEvent =
  | { type: 'connected'; profile: ExtensionProfileInfo; runtimeChanged: boolean }
  | { type: 'disconnected'; installId: string; runtimeInstanceId: string }
  | { type: 'tabCreated'; installId: string; tab: ExtensionTabSummary; ts: number }
  | { type: 'tabUpdated'; installId: string; tabId: number; changeInfo: Record<string, unknown>; tab: ExtensionTabSummary; ts: number }
  | { type: 'tabRemoved'; installId: string; tabId: number; ts: number }
  | { type: 'windowFocusChanged'; installId: string; windowId: number; ts: number }
  | { type: 'cdp'; installId: string; runtimeInstanceId: string; tabId: number; sessionId?: string; method: string; params: Record<string, unknown> }
  | { type: 'debuggerDetach'; installId: string; runtimeInstanceId: string; tabId: number; reason?: string }
  | { type: 'downloadChanged'; installId: string; delta: Record<string, unknown>; ts: number }

export interface ExtensionBridgeOptions {
  expectedExtensionId?: string
  portStart?: number
  portEnd?: number
  maxClients?: number
  rpcTimeoutMs?: number
  authStore?: ExtensionAuthStore
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface ConnectedClient {
  connId: string
  ws: WebSocket
  installId: string
  runtimeInstanceId: string
  browser: ExternalBrowserBrand
  attachedTabs: Set<number>
  connectedAt: number
  pending: Map<number, PendingRpc>
  helloDone: boolean
  helloTimer: ReturnType<typeof setTimeout> | null
}

function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function safeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function listenOnFreePort(
  start: number,
  end: number,
  verifyClient: (info: { req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => void,
  onListening: (wss: WebSocketServer, port: number) => void
): Promise<{ wss: WebSocketServer; port: number }> {
  return new Promise((resolve, reject) => {
    let port = start
    const tryNext = () => {
      if (port > end) {
        reject(new Error(`回环端口 ${start}–${end} 均被占用，无法启动外部浏览器连接桥`))
        return
      }
      const candidate = port++
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: candidate,
        path: EXTENSION_BRIDGE_PATH,
        maxPayload: EXTENSION_MAX_PAYLOAD_BYTES,
        verifyClient
      })
      const onError = (err: NodeJS.ErrnoException) => {
        wss.close()
        if (err.code === 'EADDRINUSE') {
          tryNext()
        } else {
          reject(err)
        }
      }
      wss.once('error', onError)
      wss.once('listening', () => {
        wss.removeListener('error', onError)
        const address = wss.address()
        const actualPort = typeof address === 'object' && address !== null ? address.port : candidate
        // 必须在 resolve 之前挂载 connection/error 处理并公布端口，消除首连竞态。
        onListening(wss, actualPort)
        resolve({ wss, port: actualPort })
      })
    }
    tryNext()
  })
}

export class ExtensionBridge {
  private readonly expectedExtId: string
  private readonly portStart: number
  private readonly portEnd: number
  private readonly maxClients: number
  private readonly rpcTimeoutMs: number
  private readonly authStore: ExtensionAuthStore
  private readonly clients = new Map<string, ConnectedClient>()
  private readonly pendingSockets = new Map<WebSocket, ConnectedClient>()
  private readonly lastRuntimeByInstall = new Map<string, string>()
  private readonly listeners = new Set<(event: ExtensionBridgeEvent) => void>()
  private wss: WebSocketServer | null = null
  private port: number | null = null
  private releasePort: (() => void) | null = null
  private nextRpcId = 1
  private starting: Promise<number> | null = null

  constructor(options: ExtensionBridgeOptions = {}) {
    this.expectedExtId = options.expectedExtensionId ?? EXTENSION_ID
    this.portStart = options.portStart ?? EXTENSION_PORT_START
    this.portEnd = options.portEnd ?? EXTENSION_PORT_END
    this.maxClients = options.maxClients ?? EXTENSION_MAX_CLIENTS
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 15000
    this.authStore = options.authStore ?? new MemoryExtensionAuthStore()
  }

  get listeningPort(): number | null {
    return this.port
  }

  async start(): Promise<number> {
    if (this.port !== null) return this.port
    if (this.starting) return this.starting
    this.starting = (async () => {
      const expectedOrigin = `chrome-extension://${this.expectedExtId}`
      let boundPort = 0
      const { port } = await listenOnFreePort(
        this.portStart,
        this.portEnd,
        ({ req }, done) => {
          const host = req.headers.host ?? ''
          const origin = req.headers.origin ?? ''
          if (boundPort > 0 && host !== `127.0.0.1:${boundPort}`) {
            done(false, 403, 'Bad Host')
            return
          }
          if (origin !== expectedOrigin) {
            done(false, 403, 'Bad Origin')
            return
          }
          if (this.clients.size >= this.maxClients || this.pendingSockets.size >= this.maxClients) {
            done(false, 503, 'Too many clients')
            return
          }
          done(true)
        },
        (wss, actualPort) => {
          boundPort = actualPort
          this.wss = wss
          this.port = actualPort
          this.releasePort = reserveInternalEndpoint(actualPort)
          wss.on('error', err => {
            console.warn('[external-browser] 连接桥 WebSocketServer 异常:', err)
          })
          wss.on('connection', socket => this.handleConnection(socket))
        }
      )
      return port
    })().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  onEvent(listener: (event: ExtensionBridgeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(event: ExtensionBridgeEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch { /* 隔离单监听器异常 */ }
    }
  }

  listProfiles(): ExtensionProfileInfo[] {
    return [...this.clients.values()]
      .filter(client => client.helloDone)
      .map(client => this.toProfileInfo(client))
  }

  getProfile(installId: string): ExtensionProfileInfo | undefined {
    const client = this.clients.get(installId)
    return client?.helloDone ? this.toProfileInfo(client) : undefined
  }

  isTabAttached(installId: string, tabId: number): boolean {
    const client = this.clients.get(installId)
    return Boolean(client && client.ws.readyState === WebSocket.OPEN && client.attachedTabs.has(tabId))
  }

  private toProfileInfo(client: ConnectedClient): ExtensionProfileInfo {
    return {
      installId: client.installId,
      runtimeInstanceId: client.runtimeInstanceId,
      browser: client.browser,
      attachedTabs: [...client.attachedTabs],
      connectedAt: client.connectedAt
    }
  }

  waitForConnection(options: {
    browser?: ExternalBrowserBrand
    installId?: string
    timeoutMs?: number
    signal?: AbortSignal
  } = {}): Promise<ExtensionProfileInfo> {
    const match = (profile: ExtensionProfileInfo) =>
      (options.installId === undefined || profile.installId === options.installId) &&
      (options.browser === undefined || profile.browser === options.browser)
    const existing = this.listProfiles().find(match)
    if (existing) return Promise.resolve(existing)
    if (options.signal?.aborted) return Promise.reject(new Error('等待浏览器连接已取消'))
    const timeoutMs = options.timeoutMs ?? 60000
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        off()
      }
      const onAbort = () => {
        cleanup()
        reject(new Error('等待浏览器连接已取消'))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('等待浏览器扩展连接超时'))
      }, timeoutMs)
      const off = this.onEvent(event => {
        if (event.type === 'connected' && match(event.profile)) {
          cleanup()
          resolve(event.profile)
        }
      })
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private handleConnection(ws: WebSocket): void {
    const client: ConnectedClient = {
      connId: randomUUID(),
      ws,
      installId: '',
      runtimeInstanceId: '',
      browser: 'chrome',
      attachedTabs: new Set(),
      connectedAt: Date.now(),
      pending: new Map(),
      helloDone: false,
      helloTimer: null
    }
    this.pendingSockets.set(ws, client)
    // 持久化 socket 错误监听，避免畸形帧或对端异常重置导致未捕获崩溃。
    ws.on('error', () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try { ws.close(1011, 'Socket error') } catch { /* 即将触发 close */ }
      }
    })
    client.helloTimer = setTimeout(() => {
      if (!client.helloDone) ws.close(4000, 'Hello timeout')
    }, 5000)

    ws.on('message', data => {
      let msg: unknown
      try {
        msg = JSON.parse(rawDataToString(data))
      } catch {
        return
      }
      if (!isObject(msg) || typeof msg.type !== 'string') return
      if (msg.type === 'hello' && !client.helloDone) {
        if (client.helloTimer !== null) {
          clearTimeout(client.helloTimer)
          client.helloTimer = null
        }
        this.handleHello(client, msg)
        return
      }
      if (!client.helloDone) return
      if (msg.type === 'heartbeat') return
      if (msg.type === 'response' && typeof msg.id === 'number') {
        const entry = client.pending.get(msg.id)
        if (!entry) return
        client.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (typeof msg.error === 'string') entry.reject(new Error(msg.error))
        else entry.resolve(msg.result)
        return
      }
      if (msg.type === 'event' && typeof msg.event === 'string') {
        this.handleClientEvent(client, msg)
      }
    })

    ws.on('close', () => {
      if (client.helloTimer !== null) {
        clearTimeout(client.helloTimer)
        client.helloTimer = null
      }
      this.pendingSockets.delete(ws)
      for (const pending of client.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('浏览器扩展连接已断开'))
      }
      client.pending.clear()
      if (client.helloDone && this.clients.get(client.installId) === client) {
        this.clients.delete(client.installId)
        for (const tabId of [...client.attachedTabs]) {
          client.attachedTabs.delete(tabId)
          this.emit({ type: 'debuggerDetach', installId: client.installId, runtimeInstanceId: client.runtimeInstanceId, tabId, reason: 'ws_closed' })
        }
        this.emit({ type: 'disconnected', installId: client.installId, runtimeInstanceId: client.runtimeInstanceId })
      }
    })
  }

  private handleHello(client: ConnectedClient, msg: Record<string, unknown>): void {
    const extId = typeof msg.extId === 'string' ? msg.extId : ''
    const installId = typeof msg.installId === 'string' ? msg.installId : ''
    const runtimeInstanceId = typeof msg.runtimeInstanceId === 'string' ? msg.runtimeInstanceId : ''
    const protocolVersion = msg.protocolVersion
    if (
      extId !== this.expectedExtId ||
      !installId || installId.length > 128 ||
      !runtimeInstanceId || runtimeInstanceId.length > 128 ||
      protocolVersion !== EXTENSION_PROTOCOL_VERSION
    ) {
      client.ws.close(4002, 'Invalid hello')
      return
    }
    const existingToken = this.authStore.getToken(installId)
    const providedToken = typeof msg.reconnectToken === 'string' ? msg.reconnectToken : ''
    if (existingToken !== undefined && !safeTokenEqual(existingToken, providedToken)) {
      client.ws.close(4001, 'Token mismatch')
      return
    }
    const token = existingToken ?? randomUUID()
    if (existingToken === undefined) this.authStore.setToken(installId, token)

    this.pendingSockets.delete(client.ws)
    const previous = this.clients.get(installId)
    if (previous && previous !== client) {
      previous.ws.close(1000, 'Replaced by newer connection')
    }
    const lastRuntime = this.lastRuntimeByInstall.get(installId)
    const runtimeChanged = lastRuntime !== undefined && lastRuntime !== runtimeInstanceId
    this.lastRuntimeByInstall.set(installId, runtimeInstanceId)

    client.installId = installId
    client.runtimeInstanceId = runtimeInstanceId
    client.browser = msg.browserHint === 'edge' ? 'edge' : 'chrome'
    client.attachedTabs = new Set(Array.isArray(msg.attachedTabs) ? msg.attachedTabs.filter((id): id is number => typeof id === 'number') : [])
    client.helloDone = true
    this.clients.set(installId, client)

    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify({ type: 'welcome', protocolVersion: EXTENSION_PROTOCOL_VERSION, token }))
    }
    this.emit({ type: 'connected', profile: this.toProfileInfo(client), runtimeChanged })
  }

  private handleClientEvent(client: ConnectedClient, msg: Record<string, unknown>): void {
    const kind = msg.event
    const ts = typeof msg.ts === 'number' ? msg.ts : Date.now()
    if (kind === 'cdp' && typeof msg.tabId === 'number' && typeof msg.method === 'string') {
      this.emit({
        type: 'cdp',
        installId: client.installId,
        runtimeInstanceId: client.runtimeInstanceId,
        tabId: msg.tabId,
        sessionId: typeof msg.sessionId === 'string' && msg.sessionId.length > 0 ? msg.sessionId : undefined,
        method: msg.method,
        params: isObject(msg.params) ? msg.params : {}
      })
    } else if (kind === 'debuggerDetach' && typeof msg.tabId === 'number') {
      client.attachedTabs.delete(msg.tabId)
      this.emit({
        type: 'debuggerDetach',
        installId: client.installId,
        runtimeInstanceId: client.runtimeInstanceId,
        tabId: msg.tabId,
        reason: typeof msg.reason === 'string' ? msg.reason : undefined
      })
    } else if (kind === 'detachedAll' && Array.isArray(msg.tabIds)) {
      const reason = typeof msg.reason === 'string' ? msg.reason : undefined
      for (const tabId of msg.tabIds) {
        if (typeof tabId === 'number') {
          client.attachedTabs.delete(tabId)
          this.emit({ type: 'debuggerDetach', installId: client.installId, runtimeInstanceId: client.runtimeInstanceId, tabId, reason })
        }
      }
    } else if (kind === 'tabCreated' && isObject(msg.tab)) {
      this.emit({ type: 'tabCreated', installId: client.installId, tab: msg.tab as unknown as ExtensionTabSummary, ts })
    } else if (kind === 'tabUpdated' && typeof msg.tabId === 'number' && isObject(msg.tab)) {
      this.emit({
        type: 'tabUpdated',
        installId: client.installId,
        tabId: msg.tabId,
        changeInfo: isObject(msg.changeInfo) ? msg.changeInfo : {},
        tab: msg.tab as unknown as ExtensionTabSummary,
        ts
      })
    } else if (kind === 'tabRemoved' && typeof msg.tabId === 'number') {
      client.attachedTabs.delete(msg.tabId)
      this.emit({ type: 'tabRemoved', installId: client.installId, tabId: msg.tabId, ts })
      this.emit({ type: 'debuggerDetach', installId: client.installId, runtimeInstanceId: client.runtimeInstanceId, tabId: msg.tabId, reason: 'target_closed' })
    } else if (kind === 'windowFocusChanged' && typeof msg.windowId === 'number') {
      this.emit({ type: 'windowFocusChanged', installId: client.installId, windowId: msg.windowId, ts })
    } else if (kind === 'downloadChanged' && isObject(msg.delta)) {
      this.emit({ type: 'downloadChanged', installId: client.installId, delta: msg.delta, ts })
    }
  }

  private rpc<T>(installId: string, method: string, params: object = {}, timeoutMs = this.rpcTimeoutMs): Promise<T> {
    const client = this.clients.get(installId)
    if (!client || client.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('目标浏览器资料当前未连接'))
    }
    const id = this.nextRpcId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        client.pending.delete(id)
        reject(new Error(`浏览器扩展响应超时：${method}`))
      }, timeoutMs)
      client.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer
      })
      client.ws.send(JSON.stringify({ type: 'rpc', id, method, params }))
    })
  }

  listTabs(installId: string): Promise<ExtensionTabSummary[]> {
    return this.rpc<ExtensionTabSummary[]>(installId, 'tabs.list')
  }

  createTab(installId: string, url: string, options: { active?: boolean; windowId?: number } = {}): Promise<ExtensionTabSummary> {
    return this.rpc<ExtensionTabSummary>(installId, 'tabs.create', { url, ...options })
  }

  async closeTab(installId: string, tabId: number): Promise<void> {
    const client = this.clients.get(installId)
    if (!client) throw new Error('目标浏览器资料当前未连接')
    await this.rpc(installId, 'tabs.close', { tabId })
    client.attachedTabs.delete(tabId)
  }

  updateTab(installId: string, tabId: number, patch: { url?: string; active?: boolean }): Promise<ExtensionTabSummary> {
    return this.rpc<ExtensionTabSummary>(installId, 'tabs.update', { tabId, ...patch })
  }

  revealTab(installId: string, tabId: number): Promise<ExtensionTabSummary> {
    return this.rpc<ExtensionTabSummary>(installId, 'tabs.reveal', { tabId })
  }

  groupTabs(installId: string, tabIds: number[], options: { groupId?: number; title?: string; color?: string } = {}): Promise<{ groupId: number }> {
    return this.rpc<{ groupId: number }>(installId, 'tabs.group', { tabIds, ...options })
  }

  createBackgroundWindow(installId: string, url: string): Promise<{ windowId: number; createdFocused: boolean; lastFocusedWindowId: number | null; tabs: ExtensionTabSummary[] }> {
    return this.rpc(installId, 'windows.create', { url, focused: false })
  }

  getLastFocusedWindow(installId: string): Promise<ExtensionWindowSummary | null> {
    return this.rpc(installId, 'windows.getLastFocused')
  }

  async attachTab(installId: string, tabId: number): Promise<void> {
    const client = this.clients.get(installId)
    if (!client) throw new Error('目标浏览器资料当前未连接')
    await this.rpc(installId, 'debugger.attach', { tabId })
    client.attachedTabs.add(tabId)
  }

  async detachTab(installId: string, tabId: number): Promise<void> {
    const client = this.clients.get(installId)
    if (!client) return
    client.attachedTabs.delete(tabId)
    await this.rpc(installId, 'debugger.detach', { tabId }).catch(() => {})
  }

  sendCdp<T = unknown>(installId: string, tabId: number, cdpMethod: string, cdpParams: object = {}, sessionId?: string): Promise<T> {
    return this.rpc<T>(installId, 'debugger.send', { tabId, cdpMethod, cdpParams, ...(sessionId !== undefined && { sessionId }) })
  }

  createTransport(installId: string, runtimeInstanceId: string, tabId: number): CdpTransport {
    return new ExtensionCdpTransport(this, installId, runtimeInstanceId, tabId)
  }

  async disconnect(installId: string, options: { revoke?: boolean } = {}): Promise<void> {
    if (options.revoke) this.authStore.deleteToken(installId)
    const client = this.clients.get(installId)
    if (!client) return
    try {
      await this.rpc(installId, 'bridge.disconnect', { revoke: Boolean(options.revoke) }, 3000)
    } catch {
      client.ws.close(1000, 'Disconnect')
    }
  }

  async close(): Promise<void> {
    for (const client of [...this.pendingSockets.values()]) {
      if (client.helloTimer !== null) {
        clearTimeout(client.helloTimer)
        client.helloTimer = null
      }
      client.ws.close(1000, 'Bridge closed')
    }
    this.pendingSockets.clear()
    for (const client of [...this.clients.values()]) {
      if (client.helloTimer !== null) {
        clearTimeout(client.helloTimer)
        client.helloTimer = null
      }
      for (const pending of client.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('外部浏览器连接桥已关闭'))
      }
      client.pending.clear()
      client.ws.close(1000, 'Bridge closed')
    }
    this.clients.clear()
    const wss = this.wss
    const releasePort = this.releasePort
    this.wss = null
    this.port = null
    this.releasePort = null
    releasePort?.()
    if (!wss) return
    await new Promise<void>(resolve => { wss.close(() => resolve()) })
  }
}

/** 回合级共享传输适配器：ownsAttachment = false，保证单次 GuestInspector.close() 不误断整个回合的调试连接。 */
export class ExtensionCdpTransport implements CdpTransport {
  readonly ownsAttachment = false

  constructor(
    private readonly bridge: ExtensionBridge,
    private readonly installId: string,
    private readonly runtimeInstanceId: string,
    private readonly tabId: number
  ) {}

  isAlive(): boolean {
    const profile = this.bridge.getProfile(this.installId)
    return Boolean(profile && profile.runtimeInstanceId === this.runtimeInstanceId)
  }

  isAttached(): boolean {
    return this.isAlive() && this.bridge.isTabAttached(this.installId, this.tabId)
  }

  attach(): Promise<void> {
    return this.bridge.attachTab(this.installId, this.tabId)
  }

  send<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (!this.isAlive()) return Promise.reject(new Error('浏览器连接或运行实例已变更'))
    return this.bridge.sendCdp<T>(this.installId, this.tabId, method, params, sessionId)
  }

  onEvent(listener: CdpEventListener): () => void {
    return this.bridge.onEvent(event => {
      if (
        event.type === 'cdp' &&
        event.installId === this.installId &&
        event.runtimeInstanceId === this.runtimeInstanceId &&
        event.tabId === this.tabId
      ) {
        listener(event.method, event.params, event.sessionId)
      }
    })
  }

  onDetach(listener: CdpDetachListener): () => void {
    return this.bridge.onEvent(event => {
      if (
        event.type === 'debuggerDetach' &&
        event.installId === this.installId &&
        event.runtimeInstanceId === this.runtimeInstanceId &&
        event.tabId === this.tabId
      ) {
        listener(event.reason)
      }
    })
  }

  detach(): Promise<void> {
    return this.bridge.detachTab(this.installId, this.tabId)
  }
}
