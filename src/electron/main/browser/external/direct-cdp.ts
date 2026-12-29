/** P6.2 / P6.3 直连 CDP 浏览器级 WebSocket 多路复用客户端（仅限已校验的本机回环端点）。 */
import type { LookupOptions } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import WebSocket, { type RawData } from 'ws'
import type { CdpDetachListener, CdpEventListener, CdpTransport } from '../inspection/transport'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MAX_PAYLOAD_BYTES = 24 * 1024 * 1024

export interface ValidatedLoopbackEndpoint {
  origin: string
  host: string
  port: number
  wsUrl?: string
  /** localhost 核验后的全部回环解析地址（保留双栈回退），消除 fetch 与 WebSocket 之间的 DNS 重绑定窗口。 */
  resolvedAddresses?: Array<{ address: string; family: 4 | 6 }>
}

export interface DirectTargetInfo {
  targetId: string
  type: 'page' | 'webview'
  url: string
  title: string
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase()
}

function isLoopbackIp(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** 校验用户配置的本机调试地址：拒绝非回环、内嵌账密、非 http/ws 协议与受保护端口。 */
export async function validateLoopbackCdpEndpoint(
  raw: string,
  protectedPorts: readonly number[] = []
): Promise<ValidatedLoopbackEndpoint> {
  const input = raw.trim()
  if (!input || /\s/.test(input)) throw new Error('调试地址不能为空或包含空白字符')
  const withScheme = /^\d{1,5}$/.test(input) ? `http://127.0.0.1:${input}` : input
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('调试地址格式无效，请输入本机端口或 http(s)/ws 回环地址')
  }
  if (parsed.username || parsed.password) throw new Error('调试地址不允许包含用户名或密码')
  if (!['http:', 'ws:'].includes(parsed.protocol)) throw new Error('仅支持本机 http:// 或 ws:// 调试端点')
  const host = normalizeHost(parsed.hostname)
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('仅允许连接本机回环地址（127.0.0.1 / localhost / [::1]）')
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口须为 1 到 65535 的整数')
  if (protectedPorts.includes(port)) throw new Error('不能连接 Cogent 内部受保护端口')
  let resolvedAddresses: Array<{ address: string; family: 4 | 6 }> | undefined
  if (host === 'localhost') {
    const answers = await lookup(host, { all: true })
    if (answers.length === 0 || answers.some(item => !isLoopbackIp(item.address))) {
      throw new Error('localhost 解析结果不是本机回环地址')
    }
    resolvedAddresses = answers.map(item => ({
      address: item.address,
      family: item.family === 6 ? 6 : 4
    }))
  }
  const canonicalHost = host === '::1' || host === '[::1]' ? '[::1]' : host
  return {
    origin: `http://${canonicalHost}:${port}`,
    host: canonicalHost,
    port,
    ...(parsed.protocol === 'ws:' && { wsUrl: parsed.href }),
    ...(resolvedAddresses !== undefined && { resolvedAddresses })
  }
}

function pinnedLookup(endpoint: ValidatedLoopbackEndpoint) {
  const answers = endpoint.resolvedAddresses
  if (!answers || answers.length === 0) return undefined
  return (
    _hostname: string,
    options: LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
  ): void => {
    const requestedFamily = options.family === 4 || options.family === 'IPv4'
      ? 4
      : options.family === 6 || options.family === 'IPv6'
        ? 6
        : undefined
    const matches = requestedFamily !== undefined
      ? answers.filter(item => item.family === requestedFamily)
      : answers
    if (matches.length === 0) {
      callback(Object.assign(new Error('localhost 未解析到匹配地址族的回环地址'), { code: 'ENOTFOUND' }), '', 0)
      return
    }
    if (options.all) callback(null, matches)
    else callback(null, matches[0].address, matches[0].family)
  }
}

function fetchJsonVersion(endpoint: ValidatedLoopbackEndpoint): Promise<{ webSocketDebuggerUrl?: string; Browser?: string }> {
  return new Promise((resolve, reject) => {
    const lookupFn = pinnedLookup(endpoint)
    const req = httpRequest({
      hostname: endpoint.host.replace(/^\[|\]$/g, ''),
      port: endpoint.port,
      path: '/json/version',
      method: 'GET',
      timeout: 3000,
      ...(lookupFn && { lookup: lookupFn })
    }, res => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error(`无法获取 CDP 版本信息（HTTP ${res.statusCode ?? 0}）`))
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > 64 * 1024) {
          req.destroy(new Error('CDP 响应超出大小上限'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { webSocketDebuggerUrl?: string; Browser?: string })
        } catch {
          reject(new Error('CDP 版本信息不是合法 JSON'))
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('连接本机 CDP 端点超时')))
    req.end()
  })
}

function isOrdinaryWebUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

interface PendingCommand {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class DirectCdpClient {
  private readonly ws: WebSocket
  private readonly targets = new Map<string, DirectTargetInfo>()
  private readonly rootSessionByTarget = new Map<string, string>()
  private readonly targetBySession = new Map<string, string>()
  private readonly pending = new Map<number, PendingCommand>()
  private readonly eventListeners = new Set<(targetId: string, method: string, params: Record<string, unknown>, sessionId?: string) => void>()
  private readonly detachListeners = new Set<(targetId: string, reason?: string) => void>()
  private readonly closeListeners = new Set<() => void>()
  private nextId = 1
  private closed = false

  private constructor(
    ws: WebSocket,
    /** true 表示 Cogent 自建的隔离实例（退出时可调 Browser.close）；false 表示接手的用户实例（严禁关闭浏览器）。 */
    readonly ownsInstance: boolean,
    readonly browserLabel: string,
    readonly wsUrl: string
  ) {
    this.ws = ws
    ws.on('message', raw => this.onMessage(raw))
    ws.on('error', () => this.onSocketClose())
    ws.on('close', () => this.onSocketClose())
  }

  static async connect(
    endpoint: ValidatedLoopbackEndpoint,
    options: { ownsInstance: boolean; browserLabel?: string }
  ): Promise<DirectCdpClient> {
    let wsUrl = endpoint.wsUrl
    let browserLabel = options.browserLabel ?? 'Direct CDP'
    if (!wsUrl) {
      const version = await fetchJsonVersion(endpoint)
      if (typeof version.webSocketDebuggerUrl !== 'string') {
        throw new Error('CDP 端点未返回 webSocketDebuggerUrl')
      }
      if (typeof version.Browser === 'string' && !options.browserLabel) browserLabel = version.Browser
      const discovered = new URL(version.webSocketDebuggerUrl)
      const discoveredHost = normalizeHost(discovered.hostname).replace(/^\[|\]$/g, '')
      const expectedHost = endpoint.host.replace(/^\[|\]$/g, '')
      const hostMatches = discoveredHost === expectedHost || (expectedHost === 'localhost' && isLoopbackIp(discoveredHost))
      if (discovered.protocol !== 'ws:' || !hostMatches || Number(discovered.port) !== endpoint.port) {
        throw new Error('CDP 发现返回的 WebSocket 地址与已验证的回环端点不一致')
      }
      wsUrl = discovered.href
    }
    const wsHost = normalizeHost(new URL(wsUrl).hostname).replace(/^\[|\]$/g, '')
    const lookupFn = wsHost === 'localhost' ? pinnedLookup(endpoint) : undefined
    const ws = new WebSocket(wsUrl, {
      maxPayload: MAX_PAYLOAD_BYTES,
      handshakeTimeout: 4000,
      ...(lookupFn && { lookup: lookupFn })
    })
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => { ws.removeListener('error', onError); resolve() }
      const onError = (err: Error) => { ws.removeListener('open', onOpen); reject(err) }
      ws.once('open', onOpen)
      ws.once('error', onError)
    })
    const client = new DirectCdpClient(ws, options.ownsInstance, browserLabel, wsUrl)
    await client.sendBrowser('Target.setDiscoverTargets', { discover: true })
    return client
  }

  get isAlive(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN
  }

  listTargets(): DirectTargetInfo[] {
    return [...this.targets.values()].filter(target => isOrdinaryWebUrl(target.url))
  }

  getTarget(targetId: string): DirectTargetInfo | undefined {
    const info = this.targets.get(targetId)
    return info && isOrdinaryWebUrl(info.url) ? info : undefined
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  private onSocketClose(): void {
    if (this.closed) return
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('CDP 连接已关闭'))
    }
    this.pending.clear()
    for (const targetId of [...this.rootSessionByTarget.keys()]) {
      for (const listener of [...this.detachListeners]) listener(targetId, 'socket_closed')
    }
    this.rootSessionByTarget.clear()
    this.targetBySession.clear()
    this.targets.clear()
    const closeListeners = [...this.closeListeners]
    this.eventListeners.clear()
    this.detachListeners.clear()
    this.closeListeners.clear()
    for (const listener of closeListeners) listener()
  }

  private onMessage(raw: RawData): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message?: string } }
    try {
      msg = JSON.parse(rawDataToString(raw)) as typeof msg
    } catch {
      return
    }
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP 命令失败'))
      else entry.resolve(msg.result)
      return
    }
    const method = msg.method
    const params = msg.params ?? {}
    if (!method) return
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      const info = params.targetInfo as { targetId?: string; type?: string; url?: string; title?: string } | undefined
      if (info && typeof info.targetId === 'string' && (info.type === 'page' || info.type === 'webview')) {
        this.targets.set(info.targetId, {
          targetId: info.targetId,
          type: info.type,
          url: typeof info.url === 'string' ? info.url : '',
          title: typeof info.title === 'string' ? info.title : ''
        })
      }
      return
    }
    if (method === 'Target.targetDestroyed') {
      const targetId = typeof params.targetId === 'string' ? params.targetId : undefined
      if (targetId) {
        this.targets.delete(targetId)
        const session = this.rootSessionByTarget.get(targetId)
        if (session) {
          this.rootSessionByTarget.delete(targetId)
          this.targetBySession.delete(session)
        }
        for (const listener of [...this.detachListeners]) listener(targetId, 'target_closed')
      }
      return
    }
    if (method === 'Target.attachedToTarget') {
      const childSession = typeof params.sessionId === 'string' ? params.sessionId : undefined
      const parentTarget = msg.sessionId ? this.targetBySession.get(msg.sessionId) : undefined
      if (childSession && parentTarget) this.targetBySession.set(childSession, parentTarget)
    }
    if (method === 'Target.detachedFromTarget') {
      const detachedSession = typeof params.sessionId === 'string' ? params.sessionId : undefined
      if (detachedSession) {
        const owner = this.targetBySession.get(detachedSession)
        this.targetBySession.delete(detachedSession)
        if (owner && this.rootSessionByTarget.get(owner) === detachedSession) {
          this.rootSessionByTarget.delete(owner)
          for (const listener of [...this.detachListeners]) listener(owner, 'detached')
          return
        }
      }
    }
    const targetId = msg.sessionId ? this.targetBySession.get(msg.sessionId) : undefined
    if (!targetId) return
    const rootSession = this.rootSessionByTarget.get(targetId)
    const relativeSession = msg.sessionId === rootSession ? undefined : msg.sessionId
    for (const listener of [...this.eventListeners]) {
      listener(targetId, method, params, relativeSession)
    }
  }

  sendBrowser<T = unknown>(method: string, params: object = {}, sessionId?: string, timeoutMs = 15000): Promise<T> {
    if (!this.isAlive) return Promise.reject(new Error('CDP 连接已关闭'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 命令超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId !== undefined && { sessionId }) }))
    })
  }

  async attachTarget(targetId: string): Promise<string> {
    const existing = this.rootSessionByTarget.get(targetId)
    if (existing) return existing
    const { sessionId } = await this.sendBrowser<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    this.rootSessionByTarget.set(targetId, sessionId)
    this.targetBySession.set(sessionId, targetId)
    return sessionId
  }

  async detachTarget(targetId: string): Promise<void> {
    const sessionId = this.rootSessionByTarget.get(targetId)
    if (!sessionId) return
    this.rootSessionByTarget.delete(targetId)
    this.targetBySession.delete(sessionId)
    for (const [sid, owner] of [...this.targetBySession.entries()]) {
      if (owner === targetId) this.targetBySession.delete(sid)
    }
    await this.sendBrowser('Target.detachFromTarget', { sessionId }).catch(() => {})
  }

  async createTarget(url: string): Promise<string> {
    const { targetId } = await this.sendBrowser<{ targetId: string }>('Target.createTarget', { url })
    return targetId
  }

  async closeTarget(targetId: string): Promise<void> {
    await this.detachTarget(targetId)
    await this.sendBrowser('Target.closeTarget', { targetId })
    this.targets.delete(targetId)
  }

  async activateTarget(targetId: string): Promise<void> {
    await this.sendBrowser('Target.activateTarget', { targetId })
  }

  createTransport(targetId: string): CdpTransport {
    return new DirectCdpTransport(this, targetId)
  }

  isTargetAttached(targetId: string): boolean {
    return this.isAlive && this.rootSessionByTarget.has(targetId)
  }

  sendForTarget<T = unknown>(targetId: string, method: string, params: object = {}, childSessionId?: string): Promise<T> {
    const rootSession = this.rootSessionByTarget.get(targetId)
    if (!rootSession) return Promise.reject(new Error('目标页面尚未附加调试器'))
    return this.sendBrowser<T>(method, params, childSessionId ?? rootSession)
  }

  onTargetEvent(targetId: string, listener: CdpEventListener): () => void {
    const wrapped = (id: string, method: string, params: Record<string, unknown>, sessionId?: string) => {
      if (id === targetId) listener(method, params, sessionId)
    }
    this.eventListeners.add(wrapped)
    return () => { this.eventListeners.delete(wrapped) }
  }

  onTargetDetach(targetId: string, listener: CdpDetachListener): () => void {
    const wrapped = (id: string, reason?: string) => {
      if (id === targetId) listener(reason)
    }
    this.detachListeners.add(wrapped)
    return () => { this.detachListeners.delete(wrapped) }
  }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.ownsInstance) {
      await this.sendBrowser('Browser.close', {}, undefined, 2500).catch(() => {})
    }
    this.onSocketClose()
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000, 'Client closed')
    }
  }
}

export class DirectCdpTransport implements CdpTransport {
  readonly ownsAttachment = false

  constructor(
    private readonly client: DirectCdpClient,
    private readonly targetId: string
  ) {}

  isAlive(): boolean {
    return this.client.isAlive && this.client.getTarget(this.targetId) !== undefined
  }

  isAttached(): boolean {
    return this.client.isTargetAttached(this.targetId)
  }

  async attach(): Promise<void> {
    await this.client.attachTarget(this.targetId)
  }

  send<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    return this.client.sendForTarget<T>(this.targetId, method, params, sessionId)
  }

  onEvent(listener: CdpEventListener): () => void {
    return this.client.onTargetEvent(this.targetId, listener)
  }

  onDetach(listener: CdpDetachListener): () => void {
    return this.client.onTargetDetach(this.targetId, listener)
  }

  detach(): Promise<void> {
    return this.client.detachTarget(this.targetId)
  }
}
