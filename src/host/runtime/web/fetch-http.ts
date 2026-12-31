/**
 * 本机匿名 HTTP(S) 网页抓取提供方（M0）：
 * - 纯 Node 内置模块实现（node:http / https / tls / zlib），不引入额外网络客户端；
 * - 逐跳检查目标地址与内部端口，直连路径使用系统解析器并经自定义 lookup 绑定核验结果；
 * - 回环与可识别的本机网卡地址强制直连；其余内网与公网遵循 HTTP_PROXY/HTTPS_PROXY/NO_PROXY，代理失败不静默直连；
 * - 代理认证仅发往代理连接，绝不转发到目标站点；
 * - 强制总超时 30s、响应头 16 KiB、原始 5 MiB、解压 10 MiB、拒绝多重压缩、会话并发 4 / Host 并发 16。
 */
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import {
  assertEndpointUrl,
  classifyEndpointAddress,
  createPinnedLookup,
  effectiveUrlPort,
  isLoopbackOrLocalAddress,
  isPrivateOrLoopbackAddress,
  resolveEndpointAddresses,
  type ResolvedEndpointAnswer
} from '../../../node/endpoint-policy'
import { stripUrlCredentials } from '../../../shared/browser'
import type { WebFetchScope } from '../../../protocol'
import { decodeResponseBody } from './charset'
import { convertHtmlToMarkdown } from './html'
import { buildProxyAuthHeader, resolveWebProxyPolicy, routeWebUrl } from './proxy'
import {
  LOCAL_HTTP_FETCH_PROVIDER_ID,
  WEB_FETCH_HOST_CONCURRENCY,
  WEB_FETCH_MAX_DECOMPRESSED_BYTES,
  WEB_FETCH_MAX_HEADER_BYTES,
  WEB_FETCH_MAX_RAW_BYTES,
  WEB_FETCH_MAX_REDIRECTS,
  WEB_FETCH_MAX_URL_CHARS,
  WEB_FETCH_SESSION_CONCURRENCY,
  WEB_FETCH_TIMEOUT_MS,
  type WebCallContext,
  type WebFetchProvider,
  type WebFetchRequest,
  type WebFetchResponse,
  type WebReadinessContext
} from './types'

const TARGET_LABEL = '目标地址'
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const SUPPORTED_ENCODINGS = new Set(['gzip', 'deflate', 'br'])
const ACCEPT_HEADER = 'text/markdown, text/html;q=0.95, application/xhtml+xml;q=0.9, text/plain;q=0.85, application/json;q=0.8, application/xml;q=0.7, */*;q=0.1'
const USER_AGENT = 'Cogent-WebFetch/1.0'

class FetchGuardError extends Error {
  constructor(message: string, readonly blocked = false) {
    super(message)
    this.name = 'FetchGuardError'
  }
}

interface Waiter {
  sessionId: string
  grant: () => void
  reject: (error: Error) => void
  cleanup: () => void
}

/** 会话并发（4）+ Host 总并发（16）FIFO 限流器，支持等待期间立即取消。 */
class ConcurrencyGate {
  private activeHost = 0
  private readonly activeBySession = new Map<string, number>()
  private readonly queue: Waiter[] = []

  constructor(
    private readonly hostLimit = WEB_FETCH_HOST_CONCURRENCY,
    private readonly sessionLimit = WEB_FETCH_SESSION_CONCURRENCY
  ) {}

  async acquire(sessionId: string, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.canStart(sessionId)) {
      return this.take(sessionId)
    }
    return await new Promise<() => void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.queue.indexOf(waiter)
        if (idx >= 0) this.queue.splice(idx, 1)
        reject(abortError(signal))
      }
      const waiter: Waiter = {
        sessionId,
        grant: () => {
          waiter.cleanup()
          resolve(this.take(sessionId))
        },
        reject: (err) => {
          waiter.cleanup()
          reject(err)
        },
        cleanup: () => signal.removeEventListener('abort', onAbort)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.queue.push(waiter)
    })
  }

  private canStart(sessionId: string): boolean {
    return this.activeHost < this.hostLimit && (this.activeBySession.get(sessionId) ?? 0) < this.sessionLimit
  }

  private take(sessionId: string): () => void {
    this.activeHost++
    this.activeBySession.set(sessionId, (this.activeBySession.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeHost--
      const next = (this.activeBySession.get(sessionId) ?? 1) - 1
      if (next <= 0) this.activeBySession.delete(sessionId)
      else this.activeBySession.set(sessionId, next)
      this.drain()
    }
  }

  private drain(): void {
    for (let i = 0; i < this.queue.length && this.activeHost < this.hostLimit;) {
      const waiter = this.queue[i]
      if (this.canStart(waiter.sessionId)) {
        this.queue.splice(i, 1)
        waiter.grant()
        continue
      }
      i++
    }
  }
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  return new Error(typeof reason === 'string' && reason !== '' ? reason : '网页读取已取消')
}

function unbracket(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '')
}

function strictestScope(scopes: readonly WebFetchScope[]): WebFetchScope {
  if (scopes.includes('loopback')) return 'loopback'
  if (scopes.includes('private')) return 'private'
  return 'public'
}

function guessProxiedScope(hostname: string): WebFetchScope {
  const stripped = unbracket(hostname).replace(/\.$/, '').toLowerCase()
  const zoneIdx = stripped.indexOf('%')
  const clean = zoneIdx >= 0 ? stripped.slice(0, zoneIdx) : stripped
  if (isIP(clean) !== 0) return classifyEndpointAddress(clean)
  if (!clean.includes('.') || /\.(?:local|internal|lan|corp|intranet|home\.arpa)$/.test(clean)) return 'private'
  return 'public'
}

function isSameOriginOrHttpsUpgrade(from: URL, to: URL): boolean {
  if (from.origin === to.origin) return true
  return (
    from.protocol === 'http:' &&
    to.protocol === 'https:' &&
    from.hostname.toLowerCase() === to.hostname.toLowerCase() &&
    effectiveUrlPort(from) === 80 &&
    effectiveUrlPort(to) === 443
  )
}

function parseContentMime(header: string | undefined): string {
  if (header === undefined) return ''
  return header.split(';', 1)[0].trim().toLowerCase()
}

function isAllowedTextMime(mime: string): boolean {
  if (mime === '') return true
  if (mime.startsWith('text/')) return true
  return (
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    mime === 'application/xml' ||
    mime.endsWith('+xml') ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-javascript'
  )
}

function isBinaryContent(bytes: Buffer, mime: string): boolean {
  if (mime === 'application/pdf') return true
  if (bytes.subarray(0, 5).toString('ascii') === '%PDF-') return true
  if (!isAllowedTextMime(mime)) return true
  if (mime === '' && bytes.subarray(0, 512).includes(0)) return true
  return false
}

function isHtmlContent(bytes: Buffer, mime: string): boolean {
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return true
  if (mime !== '') return false
  return /<(?:!doctype\s+html|html|head|body)\b/i.test(bytes.subarray(0, 512).toString('latin1'))
}

function parseContentEncoding(header: string | string[] | undefined): string | null {
  if (header === undefined) return null
  const raw = Array.isArray(header) ? header.join(',') : header
  const encodings = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '' && part !== 'identity')
  if (encodings.length === 0) return null
  if (encodings.length > 1) {
    throw new FetchGuardError('响应包含多重 Content-Encoding 压缩，已拒绝读取')
  }
  const single = encodings[0]
  if (!SUPPORTED_ENCODINGS.has(single)) {
    throw new FetchGuardError(`不支持的响应压缩格式：${single}`)
  }
  return single
}

function readBoundedResponse(response: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let encoding: string | null
    try {
      encoding = parseContentEncoding(response.headers['content-encoding'])
    } catch (error) {
      response.destroy()
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }

    const decompressor = encoding === 'gzip'
      ? createGunzip()
      : encoding === 'deflate'
        ? createInflate()
        : encoding === 'br'
          ? createBrotliDecompress()
          : undefined

    let settled = false
    let rawBytes = 0
    let decodedBytes = 0
    const chunks: Buffer[] = []

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      response.destroy()
      decompressor?.destroy()
      reject(error)
    }
    const succeed = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(Buffer.concat(chunks))
    }
    const onAbort = (): void => fail(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }

    const pushDecoded = (chunk: Buffer): void => {
      decodedBytes += chunk.length
      if (decodedBytes > WEB_FETCH_MAX_DECOMPRESSED_BYTES) {
        fail(new FetchGuardError(`解压后响应超过 ${WEB_FETCH_MAX_DECOMPRESSED_BYTES / (1024 * 1024)} MiB 上限`))
        return
      }
      chunks.push(chunk)
    }

    response.on('data', (chunk: Buffer) => {
      rawBytes += chunk.length
      if (rawBytes > WEB_FETCH_MAX_RAW_BYTES) {
        fail(new FetchGuardError(`响应原始体积超过 ${WEB_FETCH_MAX_RAW_BYTES / (1024 * 1024)} MiB 上限`))
        return
      }
      if (decompressor === undefined) pushDecoded(chunk)
      else decompressor.write(chunk)
    })
    response.once('error', (error) => fail(error))

    if (decompressor === undefined) {
      response.once('end', succeed)
      return
    }

    response.once('end', () => { if (!settled) decompressor.end() })
    decompressor.on('data', (chunk: Buffer) => pushDecoded(chunk))
    decompressor.once('error', () => fail(new FetchGuardError('响应压缩内容损坏或格式不合法')))
    decompressor.once('end', succeed)
  })
}

function formatTransportError(error: unknown, viaProxy: boolean): string {
  const err = error as { code?: unknown; message?: unknown } | null
  if (err?.code === 'HPE_HEADER_OVERFLOW') return `响应头超过 ${WEB_FETCH_MAX_HEADER_BYTES / 1024} KiB 上限`
  const message = error instanceof Error ? error.message : String(error)
  if (viaProxy) return `经企业代理连接失败（未回落直连）：${message}`
  return message
}

function sendDirectRequest(url: URL, answers: readonly ResolvedEndpointAnswer[], signal: AbortSignal): Promise<IncomingMessage> {
  const port = effectiveUrlPort(url)
  const hostname = unbracket(url.hostname)
  const isHttps = url.protocol === 'https:'
  const requestFn = isHttps ? httpsRequest : httpRequest
  const headers: Record<string, string> = {
    host: url.host,
    accept: ACCEPT_HEADER,
    'accept-encoding': 'gzip, deflate, br',
    'user-agent': USER_AGENT
  }
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req: ClientRequest = requestFn({
      protocol: url.protocol,
      hostname,
      port,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers,
      agent: false,
      maxHeaderSize: WEB_FETCH_MAX_HEADER_BYTES,
      signal,
      ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
      lookup: createPinnedLookup(answers, port, TARGET_LABEL)
    }, (res) => resolve(res))
    req.once('error', reject)
    req.end()
  })
}

function sendHttpViaProxy(target: URL, proxyUrl: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const isProxyHttps = proxyUrl.protocol === 'https:'
  const proxyHost = unbracket(proxyUrl.hostname)
  const proxyPort = effectiveUrlPort(proxyUrl)
  const proxyAuth = buildProxyAuthHeader(proxyUrl)
  const headers: Record<string, string> = {
    host: target.host,
    accept: ACCEPT_HEADER,
    'accept-encoding': 'gzip, deflate, br',
    'user-agent': USER_AGENT,
    ...(proxyAuth !== undefined ? { 'proxy-authorization': proxyAuth } : {})
  }
  const requestFn = isProxyHttps ? httpsRequest : httpRequest
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = requestFn({
      protocol: proxyUrl.protocol,
      hostname: proxyHost,
      port: proxyPort,
      path: target.href,
      method: 'GET',
      headers,
      agent: false,
      maxHeaderSize: WEB_FETCH_MAX_HEADER_BYTES,
      signal,
      ...(isProxyHttps && isIP(proxyHost) === 0 ? { servername: proxyHost } : {})
    }, (res) => resolve(res))
    req.once('error', reject)
    req.end()
  })
}

function openProxyTunnel(target: URL, proxyUrl: URL, signal: AbortSignal): Promise<TLSSocket> {
  const isProxyHttps = proxyUrl.protocol === 'https:'
  const proxyHost = unbracket(proxyUrl.hostname)
  const proxyPort = effectiveUrlPort(proxyUrl)
  const targetPort = effectiveUrlPort(target)
  const targetHost = unbracket(target.hostname)
  const authority = `${target.hostname}:${targetPort}`
  const proxyAuth = buildProxyAuthHeader(proxyUrl)
  const requestFn = isProxyHttps ? httpsRequest : httpRequest

  return new Promise<TLSSocket>((resolve, reject) => {
    let settled = false
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const connectReq = requestFn({
      protocol: proxyUrl.protocol,
      hostname: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth !== undefined ? { 'proxy-authorization': proxyAuth } : {})
      },
      agent: false,
      maxHeaderSize: WEB_FETCH_MAX_HEADER_BYTES,
      signal,
      ...(isProxyHttps && isIP(proxyHost) === 0 ? { servername: proxyHost } : {})
    })
    const onAbort = (): void => {
      connectReq.destroy(abortError(signal))
      done(() => reject(abortError(signal)))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    connectReq.once('error', (error) => done(() => reject(error)))
    connectReq.once('connect', (proxyRes, socket, head) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy()
        done(() => reject(new Error(`代理 CONNECT 返回 HTTP ${proxyRes.statusCode ?? 0}`)))
        return
      }
      if (head.length > 0) socket.unshift(head)
      const tlsSocket = tlsConnect({
        socket,
        host: targetHost,
        ...(isIP(targetHost) === 0 ? { servername: targetHost } : {})
      })
      const abortTls = (): void => { tlsSocket.destroy(abortError(signal)) }
      signal.addEventListener('abort', abortTls, { once: true })
      tlsSocket.once('error', (error: unknown) => {
        signal.removeEventListener('abort', abortTls)
        socket.destroy()
        done(() => reject(error instanceof Error ? error : new Error(String(error))))
      })
      tlsSocket.once('secureConnect', () => {
        signal.removeEventListener('abort', abortTls)
        done(() => resolve(tlsSocket))
      })
    })
    connectReq.end()
  })
}

async function sendHttpsViaProxy(target: URL, proxyUrl: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const tlsSocket = await openProxyTunnel(target, proxyUrl, signal)
  if (signal.aborted) {
    tlsSocket.destroy()
    throw abortError(signal)
  }
  const targetHost = unbracket(target.hostname)
  const targetPort = effectiveUrlPort(target)
  const agent = new HttpsAgent({ keepAlive: false, maxSockets: 1 })
  agent.createConnection = () => tlsSocket
  const headers: Record<string, string> = {
    host: target.host,
    accept: ACCEPT_HEADER,
    'accept-encoding': 'gzip, deflate, br',
    'user-agent': USER_AGENT
  }
  return await new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpsRequest({
      protocol: 'https:',
      hostname: targetHost,
      port: targetPort,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers,
      agent,
      maxHeaderSize: WEB_FETCH_MAX_HEADER_BYTES,
      signal
    }, (res) => {
      res.once('close', () => agent.destroy())
      resolve(res)
    })
    req.once('error', (error) => {
      agent.destroy()
      tlsSocket.destroy()
      reject(error)
    })
    req.end()
  })
}

export interface HttpFetchProviderOptions {
  readonly env?: () => NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly hostConcurrency?: number
  readonly sessionConcurrency?: number
}

export class HttpFetchProvider implements WebFetchProvider {
  readonly id = LOCAL_HTTP_FETCH_PROVIDER_ID
  private readonly gate: ConcurrencyGate
  private readonly readEnv: () => NodeJS.ProcessEnv
  private readonly timeoutMs: number

  constructor(options: HttpFetchProviderOptions = {}) {
    this.readEnv = options.env ?? (() => process.env)
    this.timeoutMs = options.timeoutMs ?? WEB_FETCH_TIMEOUT_MS
    this.gate = new ConcurrencyGate(options.hostConcurrency ?? WEB_FETCH_HOST_CONCURRENCY, options.sessionConcurrency ?? WEB_FETCH_SESSION_CONCURRENCY)
  }

  ready(ctx: WebReadinessContext): boolean {
    if (ctx.envDisabled || !ctx.nativeWebEnabled) return false
    if (ctx.callerKind === 'restricted') return false
    // 桌面模式下必须先收到 Main 的初始内部端口快照；显式启用的无头独立 stdio 无 Main，不阻塞。
    if (ctx.desktopMode && !ctx.portSnapshotReady) return false
    return true
  }

  async fetch(input: WebFetchRequest, ctx: WebCallContext, signal: AbortSignal): Promise<WebFetchResponse> {
    const rawUrl = input.url.trim()
    if (rawUrl === '' || rawUrl.length > WEB_FETCH_MAX_URL_CHARS) {
      return { ok: false, provider: this.id, finalUrl: rawUrl.slice(0, WEB_FETCH_MAX_URL_CHARS), status: 'error', reason: `网址必须为 1–${WEB_FETCH_MAX_URL_CHARS} 字符的合法 HTTP(S) 地址` }
    }
    let currentUrl: URL
    try {
      currentUrl = new URL(rawUrl)
    } catch {
      return { ok: false, provider: this.id, finalUrl: rawUrl, status: 'error', reason: '网址格式无效，仅支持完整的 http:// 或 https:// 地址' }
    }

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new Error(`网页读取超时（超过 ${Math.round(this.timeoutMs / 1000)} 秒）`)), this.timeoutMs)
    const combinedSignal = AbortSignal.any([signal, timeoutController.signal])

    let release: (() => void) | undefined
    try {
      // 首次校验先于并发排队，受保护或非法 URL 不占用并发槽。
      try {
        assertEndpointUrl(currentUrl, TARGET_LABEL)
      } catch (error) {
        return {
          ok: false,
          provider: this.id,
          finalUrl: stripUrlCredentials(currentUrl.href),
          status: 'blocked',
          reason: error instanceof Error ? error.message : String(error)
        }
      }

      release = await this.gate.acquire(ctx.sessionId, combinedSignal)
      if (!ctx.isAuthorized()) {
        return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'blocked', reason: '原生联网已被关闭或当前调用方无权读取网页' }
      }

      const proxyPolicy = resolveWebProxyPolicy(this.readEnv())
      let prevScope: WebFetchScope | undefined

      for (let hops = 0; hops <= WEB_FETCH_MAX_REDIRECTS; hops++) {
        combinedSignal.throwIfAborted()
        if (!ctx.isAuthorized()) {
          return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'blocked', reason: '原生联网授权已撤销' }
        }
        try {
          assertEndpointUrl(currentUrl, TARGET_LABEL)
        } catch (error) {
          return {
            ok: false,
            provider: this.id,
            finalUrl: stripUrlCredentials(currentUrl.href),
            status: 'blocked',
            ...(prevScope !== undefined && { scope: prevScope }),
            reason: error instanceof Error ? error.message : String(error)
          }
        }

        const route = routeWebUrl(proxyPolicy, currentUrl)
        if (route.mode === 'error') {
          return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'error', reason: route.reason }
        }

        const viaProxy = route.mode === 'proxy'
        const port = effectiveUrlPort(currentUrl)
        let currentScope: WebFetchScope
        let answers: ResolvedEndpointAnswer[] | undefined

        if (!viaProxy) {
          try {
            answers = await resolveEndpointAddresses(currentUrl.hostname, port, combinedSignal, TARGET_LABEL)
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            const blocked = msg.includes('元数据') || msg.includes('内部服务') || msg.includes('特殊网络') || msg.includes('URL凭据') || msg.includes('仅支持 HTTP(S)')
            return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: blocked ? 'blocked' : 'error', reason: msg }
          }
          currentScope = strictestScope(answers.map((item) => classifyEndpointAddress(item.address)))
          if (prevScope === 'public' && (currentScope === 'private' || currentScope === 'loopback')) {
            return {
              ok: false,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'blocked',
              scope: currentScope,
              reason: '已拒绝从公网重定向到内网或本机地址'
            }
          }
        } else {
          currentScope = guessProxiedScope(currentUrl.hostname)
          const cleanHost = unbracket(currentUrl.hostname)
          if (prevScope === 'public' && isIP(cleanHost) !== 0 && (isPrivateOrLoopbackAddress(cleanHost) || isLoopbackOrLocalAddress(cleanHost))) {
            return {
              ok: false,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'blocked',
              scope: currentScope,
              reason: '已拒绝从公网重定向到内网或本机地址'
            }
          }
        }

        let response: IncomingMessage
        try {
          response = viaProxy
            ? (currentUrl.protocol === 'https:'
              ? await sendHttpsViaProxy(currentUrl, route.proxyUrl, combinedSignal)
              : await sendHttpViaProxy(currentUrl, route.proxyUrl, combinedSignal))
            : await sendDirectRequest(currentUrl, answers!, combinedSignal)
        } catch (error) {
          if (combinedSignal.aborted) {
            return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'error', scope: currentScope, reason: abortError(combinedSignal).message }
          }
          return {
            ok: false,
            provider: this.id,
            finalUrl: stripUrlCredentials(currentUrl.href),
            status: 'error',
            scope: currentScope,
            reason: formatTransportError(error, viaProxy)
          }
        }

        const httpStatus = response.statusCode ?? 0
        const location = response.headers.location

        if (REDIRECT_STATUSES.has(httpStatus) && typeof location === 'string' && location.trim() !== '') {
          response.destroy()
          if (hops >= WEB_FETCH_MAX_REDIRECTS) {
            return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'error', httpStatus, scope: currentScope, reason: `重定向次数超过上限（${WEB_FETCH_MAX_REDIRECTS} 次）` }
          }
          let nextUrl: URL
          try {
            nextUrl = new URL(location.trim(), currentUrl)
          } catch {
            return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'error', httpStatus, scope: currentScope, reason: '重定向目标网址格式无效' }
          }
          if (nextUrl.href.length > WEB_FETCH_MAX_URL_CHARS) {
            return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'error', httpStatus, scope: currentScope, reason: '重定向目标网址超过长度上限' }
          }
          try {
            assertEndpointUrl(nextUrl, TARGET_LABEL)
          } catch (error) {
            return {
              ok: false,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'blocked',
              httpStatus,
              scope: currentScope,
              reason: error instanceof Error ? error.message : String(error)
            }
          }
          const nextCleanHost = unbracket(nextUrl.hostname)
          if (currentScope === 'public' && isIP(nextCleanHost) !== 0 && isPrivateOrLoopbackAddress(nextCleanHost)) {
            return {
              ok: false,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'blocked',
              httpStatus,
              scope: classifyEndpointAddress(nextCleanHost),
              reason: '已拒绝从公网重定向到内网或本机地址'
            }
          }
          if (!isSameOriginOrHttpsUpgrade(currentUrl, nextUrl)) {
            const safeNext = stripUrlCredentials(nextUrl.href)
            return {
              ok: true,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              redirectUrl: safeNext,
              status: 'partial',
              httpStatus,
              scope: currentScope,
              reason: `目标发生跨源重定向（HTTP ${httpStatus}），未自动跟随；如确需读取请重新调用 web_fetch`
            }
          }
          prevScope = currentScope
          currentUrl = nextUrl
          continue
        }

        if (httpStatus < 200 || httpStatus >= 300) {
          response.destroy()
          const hint = httpStatus === 401 || httpStatus === 403
            ? `（需要登录或访问权限；如涉及已登录业务页，请改用浏览器能力）`
            : ''
          return {
            ok: false,
            provider: this.id,
            finalUrl: stripUrlCredentials(currentUrl.href),
            status: 'error',
            httpStatus,
            scope: currentScope,
            reason: `HTTP ${httpStatus}${response.statusMessage ? ` ${response.statusMessage}` : ''}${hint}`
          }
        }

        const rawContentType: unknown = response.headers['content-type']
        const contentType = typeof rawContentType === 'string'
          ? rawContentType
          : Array.isArray(rawContentType) && typeof rawContentType[0] === 'string'
            ? rawContentType[0]
            : undefined
        const mime = parseContentMime(contentType)
        if (!isAllowedTextMime(mime)) {
          response.destroy()
          const label = mime === 'application/pdf' ? 'PDF 文档' : `二进制或不支持的内容类型（${mime || '未知'}）`
          return {
            ok: false,
            provider: this.id,
            finalUrl: stripUrlCredentials(currentUrl.href),
            status: 'error',
            httpStatus,
            scope: currentScope,
            contentType: mime,
            reason: `目标返回的是${label}，当前 web_fetch 仅读取网页与文本内容`
          }
        }

        let body: Buffer
        try {
          body = await readBoundedResponse(response, combinedSignal)
        } catch (error) {
          return {
            ok: false,
            provider: this.id,
            finalUrl: stripUrlCredentials(currentUrl.href),
            status: 'error',
            httpStatus,
            scope: currentScope,
            reason: error instanceof Error ? error.message : String(error)
          }
        }

        if (isBinaryContent(body, mime)) {
          return {
            ok: false,
            provider: this.id,
            finalUrl: stripUrlCredentials(currentUrl.href),
            status: 'error',
            httpStatus,
            scope: currentScope,
            ...(mime !== '' && { contentType: mime }),
            reason: body.subarray(0, 5).toString('ascii') === '%PDF-'
              ? '目标返回的是 PDF 文档，当前 web_fetch 仅读取网页与文本内容'
              : '目标返回的是二进制内容，当前 web_fetch 仅读取网页与文本内容'
          }
        }

        const htmlFlag = isHtmlContent(body, mime)
        const { text: decoded } = decodeResponseBody(body, contentType, htmlFlag)

        if (htmlFlag) {
          const converted = convertHtmlToMarkdown(decoded)
          if (!converted.ok) {
            return {
              ok: false,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'error',
              httpStatus,
              scope: currentScope,
              contentType: mime || 'text/html',
              sourceTruncated: converted.sourceTruncated,
              reason: converted.reason
            }
          }
          if (converted.hint === 'login-page') {
            return {
              ok: false,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'error',
              httpStatus,
              scope: currentScope,
              contentType: mime || 'text/html',
              ...(converted.title !== undefined && { title: converted.title }),
              ...(converted.sourceTruncated && { sourceTruncated: true }),
              reason: '目标看起来是登录页面（匿名读取未拿到业务正文）；如需访问已登录内容，请在桌面主会话改用浏览器能力'
            }
          }
          if (converted.hint === 'script-shell') {
            return {
              ok: false,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'error',
              httpStatus,
              scope: currentScope,
              contentType: mime || 'text/html',
              ...(converted.title !== undefined && { title: converted.title }),
              ...(converted.sourceTruncated && { sourceTruncated: true }),
              reason: '目标是需要脚本渲染的空壳页面，静态抓取未取得有效正文；如需查看动态内容，请在桌面主会话改用浏览器能力'
            }
          }
          if (converted.markdown.trim() === '') {
            return {
              ok: true,
              provider: this.id,
              finalUrl: stripUrlCredentials(currentUrl.href),
              status: 'empty',
              httpStatus,
              scope: currentScope,
              contentType: mime || 'text/html',
              ...(converted.title !== undefined && { title: converted.title }),
              ...(converted.sourceTruncated && { sourceTruncated: true }),
              markdown: '',
              reason: '页面未提取到可读正文'
            }
          }
          return {
            ok: true,
            provider: this.id,
            finalUrl: stripUrlCredentials(currentUrl.href),
            status: converted.sourceTruncated ? 'partial' : 'ok',
            httpStatus,
            scope: currentScope,
            contentType: mime || 'text/html',
            ...(converted.title !== undefined && { title: converted.title }),
            ...(converted.sourceTruncated && { sourceTruncated: true }),
            markdown: converted.markdown
          }
        }

        return {
          ok: true,
          provider: this.id,
          finalUrl: stripUrlCredentials(currentUrl.href),
          status: decoded.trim() === '' ? 'empty' : 'ok',
          httpStatus,
          scope: currentScope,
          ...(mime !== '' && { contentType: mime }),
          markdown: decoded,
          ...(decoded.trim() === '' && { reason: '响应正文为空' })
        }
      }
      return { ok: false, provider: this.id, finalUrl: stripUrlCredentials(currentUrl.href), status: 'error', reason: `重定向次数超过上限（${WEB_FETCH_MAX_REDIRECTS} 次）` }
    } catch (error) {
      return {
        ok: false,
        provider: this.id,
        finalUrl: stripUrlCredentials(currentUrl.href),
        status: 'error',
        reason: error instanceof Error ? error.message : String(error)
      }
    } finally {
      release?.()
      clearTimeout(timer)
    }
  }
}
