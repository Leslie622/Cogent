/**
 * webview guest 的 HostApi 小 SDK（决定 30）：preload（isolated world）内运行，
 * 页面只摸到 contextBridge 暴露的 request/onEvent 两个函数 —— 票据与
 * token 全程留在 preload 内存，不进页面全局（im2.0 window.native 泄漏
 * 进程级权限的反面教训）。
 *
 * 链路（决定 23 票据生命周期在页面侧的一半）：
 * ① 首次 ready/request 经白名单 IPC 向 main 要一次性票据（30s，main 发起、Host 存证）
 * ② POST /auth/exchange 换长期 token（票据即焚）
 * ③ 之后 request 走 POST /rpc Bearer；事件走 WS ?token=（浏览器 WebSocket
 *    不能自定义头，与 zcode 同款双轨）
 *
 * 边界（3a 范围）：WS 断线不自动重连（demo 阶段 console 报错即可；重连与
 * 快照补偿留真实远程 UI 实用化时）；token 失效（Host 重启）不自动重取。
 * 纯逻辑零 electron 依赖 —— fetch/WebSocket 经依赖注入，单测无需 jsdom 网络。
 */
import { isRpcEvent, type ProtocolEvents, type ProtocolMethods, type RpcResponse, type TokenScope } from '../protocol'

export interface GuestCredentials {
  ticket: string
  httpPort: number
  scope: TokenScope
}

export interface GuestSdkDeps {
  getCredentials(): Promise<GuestCredentials>
  fetchImpl: typeof fetch
  WebSocketImpl: typeof WebSocket
  /** 初始化总期限缺省135秒，覆盖完整工具链冷启动120秒及本机握手；业务请求沿Host自身取消合同。 */
  timeoutMs?: number
}

export interface GuestSdk {
  /** 等凭证/换 token/WS 就绪；失败（HTTP 门未开等）reject 一次性暴露给页面 */
  ready(): Promise<TokenScope>
  request<M extends keyof ProtocolMethods>(
    method: M,
    params: ProtocolMethods[M]['params']
  ): Promise<ProtocolMethods[M]['result']>
  /** 订阅事件帧（WS 下行）；返回取消订阅。handler 在 WS 消息到达时同步调用 */
  onEvent<E extends keyof ProtocolEvents>(
    method: E,
    handler: (params: ProtocolEvents[E]) => void
  ): () => void
  /** preload 随文档卸载显式关闭；取消在途传输并清掉凭据/订阅，实例不可复用。 */
  close(): void
}

/** IPC凭据及注入传输未必支持AbortSignal，等待者取消后仍接住迟到成功/失败。 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const error = (reason: unknown): Error => reason instanceof Error ? reason : new Error('Host 连接已中止')
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(error(signal.reason)) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    work.then(value => { signal.removeEventListener('abort', abort); resolve(value) }, reason => { signal.removeEventListener('abort', abort); reject(error(reason)) })
  })
}

export function createGuestSdk(deps: GuestSdkDeps): GuestSdk {
  const handlers = new Map<string, Set<(params: unknown) => void>>()
  let token: string | null = null
  let base: string | null = null
  let socket: WebSocket | null = null
  let initialized: Promise<TokenScope> | undefined
  let closed: Error | undefined
  let nextId = 1
  const lifetime = new AbortController()

  const stop = (reason: Error): void => {
    if (closed !== undefined) return
    closed = reason; lifetime.abort(reason); token = null; base = null; handlers.clear()
    const ws = socket; socket = null
    if (ws !== null) {
      ws.onopen = null; ws.onclose = null; ws.onerror = null; ws.onmessage = null
      ws.close()
    }
  }
  const initialize = (): Promise<TokenScope> => {
    if (closed !== undefined) return Promise.reject(closed)
    if (initialized !== undefined) return initialized
    initialized = (async () => {
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(new Error('Host 连接初始化超时，请刷新页面')), deps.timeoutMs ?? 135_000)
      const signal = AbortSignal.any([lifetime.signal, deadline.signal])
      try {
        const { ticket, httpPort } = await untilAborted(deps.getCredentials(), signal)
        if (ticket.length === 0 || !Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) throw new Error('Host 连接凭证无效')
        base = `http://127.0.0.1:${httpPort}`
        const exchange = await untilAborted(deps.fetchImpl(`${base}/auth/exchange`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }), signal
        }), signal)
        if (!exchange.ok) throw new Error(`票据兑换失败（HTTP ${exchange.status}）`)
        const granted: unknown = await untilAborted(exchange.json(), signal)
        if (typeof granted !== 'object' || granted === null || !('token' in granted) || typeof granted.token !== 'string' || granted.token.length === 0 ||
            !('scope' in granted) || (granted.scope !== 'readonly' && granted.scope !== 'write' && granted.scope !== 'admin')) throw new Error('票据兑换响应无效')
        token = granted.token
        const ws = new deps.WebSocketImpl(`ws://127.0.0.1:${httpPort}/ws?token=${encodeURIComponent(token)}`)
        socket = ws
        ws.onmessage = message => {
          let frame: unknown
          try { frame = JSON.parse(String(message.data)) }
          catch { console.warn('[cogent-host] 已忽略畸形事件帧'); return }
          if (!isRpcEvent(frame) || frame.params === undefined) return
          for (const handler of handlers.get(frame.method) ?? []) handler(frame.params)
        }
        await untilAborted(new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve()
          ws.onerror = () => reject(new Error('事件流 WS 连接失败'))
          ws.onclose = () => { const error = new Error('事件流已断开，请刷新页面'); stop(error); reject(error) }
        }), signal)
        ws.onopen = null
        ws.onerror = () => stop(new Error('事件流 WS 连接失败，请刷新页面'))
        return granted.scope
      } catch (error) {
        const failure = error instanceof Error ? error : new Error('Host 连接初始化失败')
        stop(failure)
        throw failure
      } finally { clearTimeout(timer) }
    })()
    return initialized
  }

  return {
    ready: initialize,
    request: async (method, params) => {
      await initialize()
      if (closed !== undefined) throw closed
      const response = await untilAborted(deps.fetchImpl(`${base}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }), signal: lifetime.signal
      }), lifetime.signal)
      // 401/403/413 是传输层拒绝（帧不存在），直接抛给页面
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${await untilAborted(response.text(), lifetime.signal)}`)
      const frame = (await untilAborted(response.json(), lifetime.signal)) as RpcResponse
      if (frame.error) throw new Error(frame.error.message)
      return frame.result as never
    },
    onEvent: (method, handler) => {
      if (closed !== undefined) throw closed
      const set = handlers.get(method) ?? new Set()
      set.add(handler as (params: unknown) => void)
      handlers.set(method, set)
      return () => { set.delete(handler as (params: unknown) => void); if (set.size === 0) handlers.delete(method) }
    },
    close: () => stop(new Error('Host SDK 已关闭'))
  }
}
