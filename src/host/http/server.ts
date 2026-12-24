/**
 * HTTP 门（2a 骨架 / 2b 鉴权 / 2c WS + 远程模式）：
 * - POST /rpc：JSON-RPC 帧文本进、响应帧出（curl/脚本）；
 * - POST /auth/exchange：一次性票据换长期 token；
 * - GET /ws（upgrade）：双向帧 —— 上行请求帧走同一 handleFrame，下行事件
 *   帧经 broadcastEvent 推送（消费者只保持一条 WS，决定 22「WS 为主」）。
 *
 * 架构位置：传输层薄壳 —— 方法注册表在 host-main（handlers Map），三个门
 * 共调同一 handleFrame；档位强制（scopeDenial）也是 /rpc 与 /ws 共用一份，
 * 保证守卫与分发路径唯一（换门不换规则）。
 *
 * WS 实现：ws 包官方 noServer 模式（server.on('upgrade') + handleUpgrade）。
 * zcode 用 @hono/node-ws，但其 peer 锁 @hono/node-server@^1（我们是 2.x）；
 * 本项目 WS 端点只有一个、不需要 Hono 路由集成，标准 upgrade 路径更直接。
 * 鉴权与 HTTP 同口径：verifyToken 同一函数；浏览器 WebSocket 不能自定义
 * Authorization 头（MDN WebSockets API），query token 是标准 workaround。
 *
 * 信任边界（约定.md §1.1「外部世界」行）：请求体与 token 都是不可信输入 ——
 * 畸形帧由 handleFrame 统一转错误帧；token 验签恒时比较（auth.ts）；本层
 * 只加传输层守卫：单帧体积上限。
 *
 * 监听地址默认 127.0.0.1（fail-closed）；远程模式 = 调用方显式传 hostname
 * （host-main 经 COGENT_HTTP_HOST env），恒鉴权仍在 —— zcode 非 loopback
 * throw 的前提是它有匿名档，Cogent 无匿名档，显式配置即显式决策。
 */
import { serve } from '@hono/node-server'
import { createHash } from 'node:crypto'
import { reserveInternalEndpoint } from '../../node/endpoint-policy'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { httpMethodMinScope, isRpcRequest, type RpcEvent, type RpcRequest, type RpcResponse, type TokenScope } from '../../protocol'
import { ExchangeBudget, SCOPE_RANK, signPrincipalToken, verifyPrincipalToken, type AuthorizationPrincipal, type CapabilityStore } from './auth'
import { GuestSessionAccess } from './guest-access'

/** ws 文本帧的 data 侧（node ws 默认不分片、非 binary，恒为 Buffer） */
const frameText = (data: RawData): string => (data as Buffer).toString('utf8')

/**
 * 单帧处理入口 = host-main 的 handleFrame（dispatch 同款）。
 * 返回 null 表示"这不是请求帧"（事件帧/畸形帧，stdio 侧丢弃 + stderr 诊断），
 * HTTP 无法静默丢弃，由本层转 400。
 */
export type FrameHandler = (raw: string, context?: { allowedSessionIds?: string[]; searchSource?: string; allowIm3Browser?: boolean }) => Promise<RpcResponse | null>

/** 单帧体积上限：协议里最大方法（会话消息/转录）远小于此值 */
const MAX_BODY_BYTES = 1_000_000
const MAX_INFLIGHT = 128
const MAX_WS_INFLIGHT = 32
const MAX_CLIENTS = 128
const MAX_OUTBOUND_BYTES = 4_000_000

/** WS 关闭排空窗口（zcode server-core 同款语义：先 close(1001) 再 terminate 兜底） */
const WS_DRAIN_MS = 250

/** 越档错误的 JSON-RPC code：server-error 区间（-32000~-32099）内自选 */
const SCOPE_FORBIDDEN_CODE = -32_003

/** 只对合法请求做档位判定，解析失败与意外事件仍按 Host 的协议语义处理。 */
function readRequest(raw: string): RpcRequest | undefined {
  try {
    const frame: unknown = JSON.parse(raw)
    return isRpcRequest(frame) ? frame : undefined
  } catch {
    return undefined
  }
}

/** 方法档位由 protocol/method-access.ts 单源定义；未登记 httpScope 的方法拒绝网络访问。 */
function scopeDenial(scope: TokenScope, method: string): string | undefined {
  const minimum = httpMethodMinScope(method)
  if (minimum === undefined) return `method ${method} is not available over HTTP/WS`
  if (SCOPE_RANK[scope] < SCOPE_RANK[minimum]) return `method ${method} requires ${minimum} scope`
  return undefined
}

export interface HttpRpcOptions {
  /** 省略/0 = 随机端口；实际值经返回值与 stderr 日志上报 */
  port?: number
  /** 监听地址；缺省 127.0.0.1（fail-closed）。远程模式由调用方显式传入 */
  hostname?: string
  /** 长期 token 的 HMAC 材料（auth.ts createRootSecret；不出 Host 进程） */
  rootSecret: string
  /** 一次性票据 store（auth.ts createCapabilityStore） */
  store: CapabilityStore
  guestAccess?: GuestSessionAccess
}

export interface HttpRpcServer {
  /** 实际监听端口（传入 0 = 随机分配时的真实值，冒烟脚本从 stderr 日志读） */
  port: number
  /** 事件广播：把 RpcEvent 帧推给所有在线 WS 连接（属性式签名，允许解构直传 notify） */
  broadcastEvent: (frame: RpcEvent) => void
  close(): Promise<void>
}

/** 启动 HTTP 门。 */
export function startHttpRpc(handleFrame: FrameHandler, options: HttpRpcOptions): Promise<HttpRpcServer> {
  // Variables 泛型：鉴权中间件写入、/rpc handler 读取的请求级 scope
  const app = new Hono<{ Variables: { principal: AuthorizationPrincipal } }>()
  const access = options.guestAccess ?? new GuestSessionAccess()
  const sources = new WeakMap<AuthorizationPrincipal, string>()
  const bindSource = (principal: AuthorizationPrincipal, token: string): void => { sources.set(principal, createHash('sha256').update(token).digest('base64url')) }
  const prepareFrame = (principal: AuthorizationPrincipal, raw: string): { raw: string; request?: RpcRequest; denial?: string } => {
    const request = readRequest(raw)
    if (request === undefined) return { raw }
    const denial = scopeDenial(principal.scope, request.method)
    if (denial !== undefined) return { raw, request, denial }
    const prepared = access.prepare(principal, request)
    return typeof prepared === 'string' ? { raw, request, denial: prepared } : { raw: JSON.stringify(prepared), request: prepared }
  }
  const dispatch = async (principal: AuthorizationPrincipal, prepared: ReturnType<typeof prepareFrame>): Promise<RpcResponse | null> => {
    const allowIm3Browser = principal.guest === undefined && principal.delegation === undefined
    const response = await handleFrame(prepared.raw, { allowedSessionIds: access.sessionIds(principal), searchSource: sources.get(principal), allowIm3Browser })
    return response !== null && prepared.request !== undefined ? access.filterResponse(principal, prepared.request, response) : response
  }

  // CORS 全放行：消费者是 webview/浏览器页（origin 与 127.0.0.1 永远不同源，
  // 无 CORS 头浏览器直接拦 —— Pi-meme 用同源反代绕开，Cogent 页面直连就必须
  // 回头）。安全性不受影响：CORS 只是浏览器同源策略的形式，真边界是恒鉴权
  // token —— 恶意网页能发请求但无 token 一律 401（票据也拿不到）。
  let inflight = 0, closing = false
  app.use('*', cors())
  app.use('*', async (c, next) => {
    if (closing) return c.json({ error: 'server shutting down' }, 503)
    if (inflight >= MAX_INFLIGHT) return c.json({ error: 'too many in-flight requests' }, 429)
    inflight++
    try { await next() } finally { inflight-- }
  })

  // /auth/exchange 的凭证就是票据本身，不走 Bearer（否则鸡生蛋）；WS 握手是
  // 原生 HTTP upgrade、不经 Hono fetch，鉴权在 upgrade 事件里同口径另挂。
  // 普通 HTTP 端点只认 Authorization: Bearer，拒绝 URL ?token=，避免长期 token 落入访问日志与 Referer。
  app.use('*', async (c, next) => {
    if (c.req.path === '/auth/exchange') return next()
    const authorization = c.req.header('authorization')
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : undefined
    const principal = verifyPrincipalToken(options.rootSecret, bearer)
    if (principal === null || !options.store.isActive(principal)) return c.json({ error: 'authentication required' }, 401)
    bindSource(principal, bearer!)
    c.set('principal', principal)
    return next()
  })

  const limitFrame = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: `frame exceeds ${MAX_BODY_BYTES} bytes` }, 413)
  })
  const exchangeBudget = new ExchangeBudget()
  app.post('/auth/exchange', async (c, next) => {
    const retryAfter = exchangeBudget.take()
    if (retryAfter > 0) {
      c.header('Retry-After', String(retryAfter))
      return c.json({ error: 'too many ticket exchange attempts' }, 429)
    }
    return next()
  }, limitFrame, async (c) => {
    // 信任边界：body 是外部输入，在此做唯一一次形状校验
    const body = await c.req.json<unknown>().catch(() => null)
    const ticket = (body as { ticket?: unknown } | null)?.ticket
    const principal = options.store.consumePrincipal(typeof ticket === 'string' ? ticket : undefined)
    if (principal === null) return c.json({ error: 'invalid or expired ticket' }, 401)
    return c.json({ token: signPrincipalToken(options.rootSecret, principal), scope: principal.scope }, 200)
  })

  app.post('/rpc', limitFrame, async (c) => {
    const raw = await c.req.text()
    const principal = c.get('principal')
    const prepared = prepareFrame(principal, raw)
    if (prepared.denial !== undefined) {
      return c.json({ error: prepared.denial }, 403)
    }
    const response = await dispatch(principal, prepared)
    if (!options.store.isActive(principal)) return c.json({ error: 'authorization revoked' }, 401)
    // null = 非请求帧：stdio 侧是丢弃，HTTP 必须回话，用 400 区分传输层拒绝
    if (response === null) return c.json({ error: 'not a request frame' }, 400)
    // 恒 200：JSON-RPC 错误（parse error / method not found / 业务异常）是
    // 应用层语义，住在帧的 error 字段里 —— HTTP 状态码只表达传输层成败
    return c.json(response, 200)
  })

  // ———— WS 门：ws 官方 noServer 模式，单端点不走 Hono 路由 ————
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES })
  const clients = new Map<WebSocket, AuthorizationPrincipal>()
  const unsubscribeRevocation = options.store.onRevoked(subjectId => {
    for (const [client, principal] of clients) if ((principal.guest ?? principal.delegation)?.subjectId === subjectId) {
      client.close(1008, 'authorization revoked')
      client.terminate()
    }
  })
  const send = (client: WebSocket, line: string): void => {
    const principal = clients.get(client)
    if (principal !== undefined && !options.store.isActive(principal)) { client.close(1008, 'authorization revoked'); return }
    if (client.readyState !== WebSocket.OPEN) return
    if (client.bufferedAmount + Buffer.byteLength(line) > MAX_OUTBOUND_BYTES) {
      client.close(1013, 'outbound budget exceeded')
      // close 帧同样可能堵塞；立即释放慢消费者，不影响已受理任务。
      client.terminate()
      return
    }
    // 写入故障属于连接边界；回收该消费者，不让异步发送错误影响其他连接。
    client.send(line, error => { if (error) client.terminate() })
  }

  return new Promise((resolve) => {
    const server = serve(
      { fetch: app.fetch, port: options.port ?? 0, hostname: options.hostname ?? '127.0.0.1' },
      (info) => {
        const releaseEndpoint = reserveInternalEndpoint(info.port)
        resolve({
          port: info.port,
          broadcastEvent: (frame) => {
            const line = JSON.stringify(frame)
            for (const [client, principal] of clients) {
              if (options.store.isActive(principal) && access.allowsEvent(principal, frame)) send(client, line)
            }
          },
          close: async () => {
            closing = true
            // HTTP server.close() 不会收敛已 upgrade 的 WS（zcode 同款坑）：
            // 先 close(1001) 给正常客户端排空窗口，再 terminate 兜底
            for (const client of clients.keys()) client.close(1001, 'server shutting down')
            await new Promise<void>((r) => setTimeout(r, WS_DRAIN_MS))
            for (const client of clients.keys()) client.terminate()
            const deadline = setTimeout(() => { if ('closeAllConnections' in server) server.closeAllConnections() }, 1000)
            try { await new Promise<void>((res) => server.close(() => res())) }
            finally { clearTimeout(deadline); unsubscribeRevocation(); wss.close(); releaseEndpoint() }
          }
        })
      }
    )
    // ServerType 是 http/https 联合，on('upgrade') 重载解析不出参数类型 ——
    // 按 node:http 文档签名显式注参（upgrade 事件三参形状固定）
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (closing || clients.size >= MAX_CLIENTS) { socket.destroy(); return }
      let url: URL
      try { url = new URL(request.url ?? '/', 'http://localhost') }
      catch {
        // upgrade 不经过 Hono 异常边界；在鉴权前拒绝畸形目标并等拒绝帧写出后关 socket。
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy())
        return
      }
      if (url.pathname !== '/ws') {
        socket.destroy()
        return
      }
      // 鉴权同口径：与 HTTP 中间件同一 verifyToken；query token 是
      // 浏览器 WS 的标准传递位（MDN：WebSocket 构造器无自定义头能力）
      const principal = verifyPrincipalToken(options.rootSecret, url.searchParams.get('token')?.trim())
      if (principal === null || !options.store.isActive(principal)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      bindSource(principal, url.searchParams.get('token')!.trim())
      wss.handleUpgrade(request, socket, head, (ws) => {
        clients.set(ws, principal)
        let pending = 0
        ws.on('message', (data) => {
          const raw = frameText(data)
          // 档位强制与 /rpc 同一份判定；WS 无 HTTP 状态码，越档回
          // JSON-RPC server-error 帧（-32003）
          if (!options.store.isActive(principal)) { ws.close(1008, 'authorization revoked'); return }
          const prepared = prepareFrame(principal, raw)
          const request = prepared.request
          const denial = prepared.denial
          if (request !== undefined && denial !== undefined) {
            send(ws,
              JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                error: {
                  code: SCOPE_FORBIDDEN_CODE,
                  message: denial
                }
              })
            )
            return
          }
          if (closing || pending >= MAX_WS_INFLIGHT || inflight >= MAX_INFLIGHT) {
            if (request) send(ws, JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32004, message: 'too many in-flight requests' } }))
            return
          }
          pending++; inflight++
          void Promise.resolve().then(() => dispatch(principal, prepared)).then(response => {
            if (response) send(ws, JSON.stringify(response))
          }).catch(() => {
            // 同时收敛处理器、响应序列化与同步发送失败；业务错误帧仍按原样发送。
            ws.close(1011, 'request failed')
          }).finally(() => { pending--; inflight-- })
        })
        // error 后 ws 必发 close，双挂 delete 幂等（防御边界外的清理动作）
        ws.on('close', () => clients.delete(ws))
        ws.on('error', () => clients.delete(ws))
      })
    })
  })
}
