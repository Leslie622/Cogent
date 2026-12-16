/** IM 登录仅供内置业务发起受控请求，按修订取消并排空旧工作。 */
import { randomUUID } from 'node:crypto'
import type { ReadableStream } from 'node:stream/web'
import { isImChatSession, isImSessionRequest, isImSessionState, ProtocolError, RpcErrorCode,
  type ImChatSession, type ImSessionRequest, type ImSessionState } from '../../../protocol'

type ErrorCode = 'UNAVAILABLE' | 'CANCELED' | 'TIMED_OUT' | 'BUSY' | 'AUTH_REQUIRED' | 'REQUEST_FAILED' | 'INVALID_RESPONSE'
class ImChatError extends Error {
  constructor(readonly code: ErrorCode) { super(code) }
}

type RequestJson = <T>(path: readonly string[], decode: (value: unknown) => T, query?: URLSearchParams) => Promise<T>
interface SessionRead {
  revision: number
  finish(session: ImChatSession | null): void
}

function requestUrl(baseUrl: string, path: readonly string[], query?: URLSearchParams): URL {
  const url = new URL(baseUrl)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      path.length === 0 || path.some(part => !part || part === '.' || part === '..' || /[%/\\]/u.test(part))) {
    throw new ImChatError('REQUEST_FAILED')
  }
  url.pathname = url.pathname.replace(/\/$/, '') + '/' + path.map(part => encodeURIComponent(part)).join('/')
  if (query) url.search = query.toString()
  return url
}

async function readJson(body: ReadableStream<Uint8Array> | null): Promise<unknown> {
  const reader = body?.getReader()
  if (!reader) throw new ImChatError('INVALID_RESPONSE')
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 4 * 1024 ** 2) throw new ImChatError('INVALID_RESPONSE')
      chunks.push(value)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
    catch { throw new ImChatError('INVALID_RESPONSE') }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export class ImChatClient {
  private current: ImSessionState = { revision: -1, available: false }
  private epoch = new AbortController()
  private closed = false
  private readonly pending = new Map<string, SessionRead>()
  private readonly active = new Set<Promise<unknown>>()
  private readonly listeners = new Set<(state: ImSessionState) => void>()

  constructor(private readonly requestSession: (request: ImSessionRequest) => void) {}

  state(): ImSessionState { return this.current }

  subscribe(listener: (state: ImSessionState) => void): () => void {
    if (!this.closed) this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  update(value: unknown): { accepted: boolean } {
    if (!isImSessionState(value)) throw new ProtocolError(RpcErrorCode.InvalidParams, '无效的 IM 会话状态')
    if (this.closed || value.revision <= this.current.revision) return { accepted: false }
    this.epoch.abort(new ImChatError('CANCELED'))
    this.epoch = new AbortController()
    this.current = Object.freeze({ revision: value.revision, available: value.available })
    this.notify()
    return { accepted: true }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try { listener(this.current) } catch { process.stderr.write('[im] 会话状态订阅失败\n') }
    }
  }

  accept(value: unknown): { accepted: boolean } {
    if (!isImSessionRequest(value) || !('session' in value) || (value.session !== null && !isImChatSession(value.session))) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '无效的 IM 会话响应')
    }
    const pending = this.pending.get(value.requestId)
    if (this.closed || !pending || pending.revision !== value.revision || this.current.revision !== value.revision) return { accepted: false }
    pending.finish(value.session)
    return { accepted: true }
  }

  private readSession(revision: number, signal: AbortSignal): Promise<ImChatSession> {
    if (this.pending.size >= 32) throw new ImChatError('BUSY')
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        this.pending.delete(requestId)
        signal.removeEventListener('abort', abort)
      }
      const abort = (): void => {
        cleanup()
        const reason: unknown = signal.reason
        reject(reason instanceof Error ? reason : new ImChatError('CANCELED'))
      }
      this.pending.set(requestId, { revision, finish: session => {
        cleanup()
        if (session) resolve(session)
        else reject(new ImChatError('UNAVAILABLE'))
      } })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) { abort(); return }
      try { this.requestSession({ requestId, revision }) }
      catch { cleanup(); reject(new ImChatError('UNAVAILABLE')) }
    })
  }

  /** 同一批业务绑定修订号，每次 HTTP 请求现取凭据。 */
  async run<T>(task: (getJson: RequestJson, signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
    if (this.closed || !this.current.available) throw new ImChatError('UNAVAILABLE')
    const { revision } = this.current
    const epoch = this.epoch
    const signal = caller ? AbortSignal.any([epoch.signal, caller]) : epoch.signal
    const getJson: RequestJson = async (path, decode, query) => {
      const timeout = AbortSignal.timeout(30_000)
      const requestSignal = AbortSignal.any([signal, timeout])
      try {
        const { baseUrl, accessToken } = await this.readSession(revision, requestSignal)
        requestSignal.throwIfAborted()
        const response = await fetch(requestUrl(baseUrl, path, query), {
          signal: requestSignal, redirect: 'error', headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' }
        })
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          requestSignal.throwIfAborted()
          if (response.status === 401) {
            this.current = Object.freeze({ revision, available: false })
            epoch.abort(new ImChatError('AUTH_REQUIRED'))
            this.notify()
            throw new ImChatError('AUTH_REQUIRED')
          }
          throw new ImChatError('REQUEST_FAILED')
        }
        const value = await readJson(response.body)
        requestSignal.throwIfAborted()
        try { return decode(value) } catch { throw new ImChatError('INVALID_RESPONSE') }
      } catch (error) {
        if (error instanceof ImChatError) throw error
        if (timeout.aborted) throw new ImChatError('TIMED_OUT')
        if (signal.aborted) throw new ImChatError('CANCELED')
        throw new ImChatError('REQUEST_FAILED')
      }
    }
    const operation = Promise.resolve().then(async () => {
      signal.throwIfAborted()
      const result = await task(getJson, signal)
      signal.throwIfAborted()
      return result
    })
    this.active.add(operation)
    try { return await operation } finally { this.active.delete(operation) }
  }

  async dispose(): Promise<void> {
    this.closed = true
    this.epoch.abort(new ImChatError('CANCELED'))
    this.listeners.clear()
    await Promise.allSettled([...this.active])
  }
}
