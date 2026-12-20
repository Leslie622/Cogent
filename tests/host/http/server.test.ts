/**
 * HTTP 门传输层单测：钉传输语义（鉴权 401/403、票据 exchange、帧进帧出、
 * 体积上限、路由），不碰注册表 —— 帧处理逻辑由 handleFrame 持有，这里用
 * 假实现钉住两边的契约。鉴权材料用真 auth 工厂（store/token 签验链路在
 * auth.test.ts 已钉，此处只验接线）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { createConnection } from 'node:net'
import { createCapabilityStore, createRootSecret, signToken } from '../../../src/host/http/auth'
import { startHttpRpc, type FrameHandler, type HttpRpcServer } from '../../../src/host/http/server'
import type { RpcResponse } from '../../../src/protocol'

/** 假 handleFrame：回显 method 到 result，模拟注册表行为 */
const echoHandler: FrameHandler = (raw) => {
  const frame = JSON.parse(raw) as { id: number; method: string }
  return Promise.resolve({ jsonrpc: '2.0', id: frame.id, result: { echo: frame.method } })
}

const servers: HttpRpcServer[] = []

interface TestApp {
  server: HttpRpcServer
  base: string
  /** 直连本测试的 rootSecret：开一个指定档位的口子签真 token（属性式签名，允许解构） */
  token: (scope: 'readonly' | 'write' | 'admin') => string
}

async function start(handler: FrameHandler = echoHandler): Promise<TestApp> {
  const rootSecret = createRootSecret()
  const store = createCapabilityStore()
  const server = await startHttpRpc(handler, { rootSecret, store })
  servers.push(server)
  return {
    server,
    base: `http://127.0.0.1:${server.port}`,
    token: (scope) => signToken(rootSecret, scope)
  }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()))
})

describe('鉴权（2b：开门即要 token）', () => {
  it('admin 也不能经 HTTP 导入或读取桌面附件', async () => {
    const { base, token } = await start()
    for (const method of ['attachments.importPath', 'attachments.begin', 'attachments.resolve', 'attachments.saveDraft', 'files.resolve', 'files.readText', 'files.readChunk', 'files.parseDocument', 'files.actionTarget', 'files.cancel', 'outputs.get', 'outputs.resolve', 'outputs.future', 'fileViews.acquire', 'fileViews.registerContext', 'fileViews.previewResource', 'fileViews.inspectSelection', 'fileViews.future']) {
      const response = await fetch(base + '/rpc', { method: 'POST', headers: { authorization: `Bearer ${token('admin')}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { path: 'C:/secret.txt' } }) })
      expect(response.status).toBe(403)
    }
  })
  it('无 token 访问 /rpc 回 401', async () => {
    const { base } = await start()
    const res = await fetch(base + '/rpc', { method: 'POST', body: '{}' })
    expect(res.status).toBe(401)
  })

  it('POST /rpc 仅认 Authorization: Bearer，拒绝 URL ?token=', async () => {
    const { base, token } = await start()
    const byHeader = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { authorization: `Bearer ${token('readonly')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: {} })
    })
    const byQuery = await fetch(`${base}/rpc?token=${token('readonly')}`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session.list', params: {} })
    })
    expect(byHeader.status).toBe(200)
    expect(byQuery.status).toBe(401)
  })

  it('伪造 token 401；401 优先于 404（未知路径也要 token）', async () => {
    const { base } = await start()
    expect((await fetch(base + '/rpc', { method: 'POST', headers: { authorization: 'Bearer forged' }, body: '{}' })).status).toBe(401)
    expect((await fetch(base + '/nope', { method: 'POST', body: '{}' })).status).toBe(401)
  })

  it('CORS：跨源预检与实际响应都带放行头（webview 页面直连的前提）', async () => {
    const { base, token } = await start()
    const preflight = await fetch(base + '/rpc', {
      method: 'OPTIONS',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type'
      }
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBeTruthy()
    const res = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { origin: 'http://localhost:5173', authorization: `Bearer ${token('readonly')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: {} })
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBeTruthy()
  })

  it.each(['session.create', 'models.test'])('档位强制：readonly token 调 %s 返回 403、读方法 200', async (method) => {
    const { base, token } = await start()
    const readonly = { authorization: `Bearer ${token('readonly')}` }
    expect(
      (
        await fetch(base + '/rpc', {
          method: 'POST',
          headers: readonly,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} })
        })
      ).status
    ).toBe(403)
    const ok = await fetch(base + '/rpc', {
      method: 'POST',
      headers: readonly,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session.list', params: {} })
    })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as RpcResponse & { result: { echo: string } }).result.echo).toBe('session.list')
  })

  it('capability.issue 归 admin：write token 403、admin token 放行', async () => {
    const { base, token } = await start()
    const frame = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'capability.issue', params: { scope: 'readonly' } })
    expect((await fetch(base + '/rpc', { method: 'POST', headers: { authorization: `Bearer ${token('write')}` }, body: frame })).status).toBe(403)
    expect((await fetch(base + '/rpc', { method: 'POST', headers: { authorization: `Bearer ${token('admin')}` }, body: frame })).status).toBe(200)
  })
})

describe('票据换 token（/auth/exchange）', () => {
  it('issue → exchange 得 token，token 可调 /rpc', async () => {
    const rootSecret = createRootSecret()
    const store = createCapabilityStore()
    const server = await startHttpRpc(echoHandler, { rootSecret, store })
    servers.push(server)
    const { ticket } = store.issue('write')
    const exchange = await fetch(`http://127.0.0.1:${server.port}/auth/exchange`, {
      method: 'POST',
      body: JSON.stringify({ ticket })
    })
    expect(exchange.status).toBe(200)
    const { token } = (await exchange.json()) as { token: string }
    expect(token).toBeTruthy()
    const rpc = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'project.create', params: {} })
    })
    expect(rpc.status).toBe(200)
  })

  it('exchange 消费即焚：重放回 401；伪造票据 401', async () => {
    const rootSecret = createRootSecret()
    const store = createCapabilityStore()
    const server = await startHttpRpc(echoHandler, { rootSecret, store })
    servers.push(server)
    const url = `http://127.0.0.1:${server.port}/auth/exchange`
    const { ticket } = store.issue('readonly')
    const body = JSON.stringify({ ticket })
    expect((await fetch(url, { method: 'POST', body })).status).toBe(200)
    expect((await fetch(url, { method: 'POST', body })).status).toBe(401)
    expect((await fetch(url, { method: 'POST', body: JSON.stringify({ ticket: 'forged' }) })).status).toBe(401)
  })

  it('exchange 自身免 Bearer（票据就是凭证）', async () => {
    // 独立装配：断言不带任何 token 的请求不被中间件 401 拦 —— 401 来自
    // handler 的票据校验（错误文案含 ticket），两处 401 由此区分
    const server = await startHttpRpc(echoHandler, {
      rootSecret: createRootSecret(),
      store: createCapabilityStore()
    })
    servers.push(server)
    const res = await fetch(`http://127.0.0.1:${server.port}/auth/exchange`, {
      method: 'POST',
      body: JSON.stringify({ ticket: 'whatever' })
    })
    expect(res.status).toBe(401)
    expect(((await res.json()) as { error: string }).error).toContain('ticket')
  })
})

describe('传输语义（2a 存量）', () => {
  it('POST /rpc 帧进帧出：请求帧原样拿到响应帧', async () => {
    const { base, token } = await start()
    const res = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { authorization: `Bearer ${token('readonly')}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session.list', params: {} })
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 7, result: { echo: 'session.list' } })
  })

  it('handleFrame 返回 null（事件/畸形帧）时回 400', async () => {
    const { base, token } = await start(() => Promise.resolve(null))
    const res = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { authorization: `Bearer ${token('readonly')}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'run.started', params: {} })
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('not a request frame')
  })

  it('业务错误帧恒 200：错误住在帧的 error 字段（应用层语义）', async () => {
    const { base, token } = await start(() =>
      Promise.resolve({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32602, message: 'invalid params' }
      } satisfies RpcResponse)
    )
    const res = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { authorization: `Bearer ${token('readonly')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list' })
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as RpcResponse).error?.message).toBe('invalid params')
  })

  it('未分类方法连 admin 也不能送入 HTTP 分发', async () => {
    const handler = vi.fn(() => Promise.resolve(null))
    const { base, token } = await start(handler)
    const res = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { authorization: `Bearer ${token('admin')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'unclassified.method' })
    })
    expect(res.status).toBe(403)
    expect(handler).not.toHaveBeenCalled()
  })

  it('单帧体积超上限回 413（网络信任边界守卫）', async () => {
    const { base, token } = await start()
    const big = 'x'.repeat(1_000_001)
    const res = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { authorization: `Bearer ${token('readonly')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', big })
    })
    expect(res.status).toBe(413)
  })

  it('无 Content-Length 的分块请求仍按实际字节拒绝', async () => {
    const handler = vi.fn(() => Promise.resolve(null))
    const { base, token } = await start(handler)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(500_000))
        controller.enqueue(new Uint8Array(500_001))
        controller.close()
      }
    })
    const request: RequestInit = {
      method: 'POST', headers: { authorization: `Bearer ${token('admin')}` }, body, duplex: 'half'
    }
    const res = await fetch(base + '/rpc', request)
    expect(res.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })

  it('未知路径与非 POST 方法都到不了帧处理（Hono 默认 404，无自动 405）', async () => {
    const { base, token } = await start()
    const auth = { authorization: `Bearer ${token('readonly')}` }
    expect((await fetch(base + '/nope', { method: 'POST', headers: auth, body: '{}' })).status).toBe(404)
    expect((await fetch(base + '/rpc', { headers: auth })).status).toBe(404)
  })

  it('close 后端口不再服务', async () => {
    const { server, base, token } = await start()
    await server.close()
    const res = await fetch(base + '/rpc', {
      method: 'POST',
      headers: { authorization: `Bearer ${token('readonly')}` },
      body: '{}'
    }).catch((e: Error) => e)
    expect(res instanceof Error || res.status >= 500).toBe(true)
  })
})

// ———— WS 门（2c）：upgrade 鉴权 / 双向帧 / 事件广播 / drain close ————

const sockets: WebSocket[] = []

afterEach(() => {
  for (const ws of sockets.splice(0)) ws.close()
})

function wsOpen(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    sockets.push(ws)
    ws.on('open', () => resolve(ws))
    ws.on('error', (err: Error) => reject(err))
  })
}

function wsNextMessage(ws: WebSocket): Promise<string> {
  // ws 文本帧 data 恒为 Buffer（node ws 默认不分片）
  return new Promise((resolve) => ws.once('message', (data) => resolve((data as Buffer).toString())))
}

/** 原始请求目标不经客户端 URL 解析，才能覆盖服务端 upgrade 前的非法 URL 边界。 */
function rawUpgrade(base: string, target: string): Promise<string> {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) })
    let response = ''
    socket.setEncoding('utf8')
    socket.setTimeout(2000, () => socket.destroy(new Error('Upgrade 响应超时')))
    socket.once('error', reject)
    socket.on('data', (chunk: string) => { response += chunk })
    socket.once('close', () => resolve(response))
    socket.once('connect', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
    })
  })
}

describe('WS 门（2c）', () => {
  it.each(['http://[', '//['])('畸形 Upgrade 目标 %s 在鉴权前返回 400，服务继续响应', async (target) => {
    const handler = vi.fn(echoHandler)
    const { base, token } = await start(handler)
    expect(await rawUpgrade(base, target)).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/)
    expect(handler).not.toHaveBeenCalled()
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const reply = wsNextMessage(ws)
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: {} }))
    expect((JSON.parse(await reply) as RpcResponse).result).toEqual({ echo: 'session.list' })
  })

  it('响应序列化失败只关闭该 WS，后续连接仍能请求', async () => {
    const { base, token } = await start(raw => {
      const request = JSON.parse(raw) as { id: number }
      return request.id === 1
        ? Promise.resolve({ jsonrpc: '2.0', id: 1, result: { value: BigInt(1) } })
        : echoHandler(raw)
    })
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const closed = new Promise<number>(resolve => ws.once('close', resolve))
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: {} }))
    expect(await closed).toBe(1011)
    const next = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const reply = wsNextMessage(next)
    next.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session.list', params: {} }))
    expect((JSON.parse(await reply) as RpcResponse).result).toEqual({ echo: 'session.list' })
  })

  it('WS 业务错误保持原帧，连接可继续使用', async () => {
    const { base, token } = await start(() => Promise.resolve({
      jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid params' }
    }))
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    for (let index = 0; index < 2; index++) {
      const reply = wsNextMessage(ws)
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: {} }))
      expect((JSON.parse(await reply) as RpcResponse).error).toEqual({ code: -32602, message: 'invalid params' })
    }
    expect(ws.readyState).toBe(WebSocket.OPEN)
  })

  it('单连接在途到上限后拒绝额外请求，断线不取消已受理工作', async () => {
    const releases: Array<() => void> = []
    const handler = vi.fn<FrameHandler>(raw => new Promise(resolve => {
      const request = JSON.parse(raw) as { id: number }
      releases.push(() => resolve({ jsonrpc: '2.0', id: request.id, result: { ok: true } }))
    }))
    const { base, token } = await start(handler)
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const denied = new Promise<RpcResponse>(resolve => ws.on('message', data => {
      const frame = JSON.parse((data as Buffer).toString()) as RpcResponse
      if (frame.id === 33) resolve(frame)
    }))
    try {
      for (let id = 1; id <= 33; id++) ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'session.list', params: {} }))
      expect((await denied).error?.code).toBe(-32004)
      expect(handler).toHaveBeenCalledTimes(32)
      ws.close()
    } finally { for (const release of releases) release() }
  })
  it('待发事件超预算关闭慢连接，正常连接仍能请求', async () => {
    const { base, server, token } = await start()
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const closed = new Promise<void>(resolve => ws.once('close', () => resolve()))
    server.broadcastEvent({ jsonrpc: '2.0', method: 'run.failed', params: { sessionId: 's', message: 'x'.repeat(4_000_001) } })
    await closed
    const next = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const response = wsNextMessage(next)
    next.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: {} }))
    expect((JSON.parse(await response) as RpcResponse).result).toEqual({ echo: 'session.list' })
  })
  it('admin 也不能经 WS 取得桌面附件入口', async () => {
    const { base, token } = await start()
    const ws = await wsOpen(`${base}/ws?token=${token('admin')}`)
    const reply = wsNextMessage(ws)
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'attachments.resolve', params: { id: 'local-id' } }))
    const frame = JSON.parse(await reply) as RpcResponse
    expect(frame.error?.code).toBe(-32_003)
  })
  it('outputs整域在WS拒绝，且不广播私有产物事件', async () => {
    const { base, server, token } = await start()
    const ws = await wsOpen(`${base}/ws?token=${token('admin')}`)
    for (const method of ['outputs.get', 'outputs.resolve', 'outputs.future']) {
      const reply = wsNextMessage(ws)
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 10, method, params: {} }))
      expect((JSON.parse(await reply) as RpcResponse).error?.code).toBe(-32_003)
    }
    const received: string[] = []
    ws.on('message', (data) => received.push((data as Buffer).toString()))
    server.broadcastEvent({ jsonrpc: '2.0', method: 'outputs.error', params: { sessionId: 's1', turnId: 't1', message: 'secret path' } })
    const reply = wsNextMessage(ws)
    server.broadcastEvent({ jsonrpc: '2.0', method: 'run.started', params: { sessionId: 's1' } })
    await reply
    expect(received).toHaveLength(1); expect(received[0]).not.toContain('secret path')
  })
  it('握手鉴权：无 token / 伪造 token 的 upgrade 被拒（HTTP 401）', async () => {
    const { base } = await start()
    const noToken = await wsOpen(`${base}/ws`).then(
      () => { throw new Error('should not open') },
      (e: Error) => e.message
    )
    expect(noToken).toContain('401')
    const forged = await wsOpen(`${base}/ws?token=forged`).then(
      () => { throw new Error('should not open') },
      (e: Error) => e.message
    )
    expect(forged).toContain('401')
  })

  it('非 /ws 路径的 upgrade 请求被丢弃', async () => {
    const { base, token } = await start()
    const rejected = await wsOpen(`${base}/not-ws?token=${token('readonly')}`).then(
      () => { throw new Error('should not open') },
      (e: Error) => e.message
    )
    expect(rejected).toBeTruthy()
  })

  it('上行请求帧走同一 handleFrame，响应帧沿同连接回', async () => {
    const { base, token } = await start()
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const reply = wsNextMessage(ws)
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session.list', params: {} }))
    expect(JSON.parse(await reply)).toEqual({ jsonrpc: '2.0', id: 5, result: { echo: 'session.list' } })
  })

  it('WS 按字节拒绝过大的单条消息', async () => {
    const handler = vi.fn(() => Promise.resolve(null))
    const { base, token } = await start(handler)
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const closed = new Promise<number>((resolve) => ws.once('close', resolve))
    ws.send('中'.repeat(333_334))
    expect(await closed).toBe(1009)
    expect(handler).not.toHaveBeenCalled()
  })

  it.each(['session.create', 'models.test'])('档位强制与 /rpc 同口径：readonly 经 WS 调 %s 回 -32003 帧（防换门绕过）', async (method) => {
    const { base, token } = await start()
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const reply = wsNextMessage(ws)
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 6, method, params: {} }))
    const frame = JSON.parse(await reply) as RpcResponse
    expect(frame.id).toBe(6)
    expect(frame.error?.code).toBe(-32_003)
  })

  it('broadcastEvent：事件帧推给所有在线连接', async () => {
    const { base, server, token } = await start()
    const ws1 = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const ws2 = await wsOpen(`${base}/ws?token=${token('write')}`)
    const p1 = wsNextMessage(ws1)
    const p2 = wsNextMessage(ws2)
    server.broadcastEvent({ jsonrpc: '2.0', method: 'run.started', params: { sessionId: 's1' } })
    const expected = { jsonrpc: '2.0', method: 'run.started', params: { sessionId: 's1' } }
    expect(JSON.parse(await p1)).toEqual(expected)
    expect(JSON.parse(await p2)).toEqual(expected)
  })

  it('close 先排空：在线连接收到 close(1001) 而非硬断', async () => {
    const { base, server, token } = await start()
    const ws = await wsOpen(`${base}/ws?token=${token('readonly')}`)
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
    await server.close()
    expect(await closed).toBe(1001)
  })
})
