/** 真回环 HTTP/WS 验证 Guest 的统一鉴权路径、会话隔离和在途撤销。 */
import { once } from 'node:events'
import { afterEach, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { RpcRequest, RpcResponse, SessionSummary } from '../../../src/protocol'
import { createCapabilityStore, createRootSecret } from '../../../src/host/http/auth'
import { GuestSessionAccess } from '../../../src/host/http/guest-access'
import { startHttpRpc, type FrameHandler, type HttpRpcServer } from '../../../src/host/http/server'

const servers: HttpRpcServer[] = []
const sockets: WebSocket[] = []
afterEach(async () => { sockets.splice(0).forEach(socket => socket.terminate()); await Promise.all(servers.splice(0).map(server => server.close())) })
const summary = (id: string): SessionSummary => ({ id, title: id, permissionMode: 'ask', createdAt: 1, updatedAt: 1 })

async function start(handler?: FrameHandler) {
  const store = createCapabilityStore(), rootSecret = createRootSecret(), sessions = new Map<string, SessionSummary>([['native', summary('native')]])
  const received: Array<{ request: RpcRequest; allowedSessionIds?: string[] }> = []
  const server = await startHttpRpc(handler ?? ((raw, context) => {
    const request = JSON.parse(raw) as RpcRequest
    received.push({ request, allowedSessionIds: context?.allowedSessionIds })
    let result: unknown
    if (request.method === 'session.create') {
      const created = { ...summary(`created-${sessions.size}`), ...(request.params as object) }
      sessions.set(created.id, created); result = created
    } else if (request.method === 'session.list') result = [...sessions.values()]
    else if (request.method === 'session.search') result = { items: [...sessions.values()].map(session => ({ session, hits: [], titleRanges: [], moreHits: false })), issues: [] }
    else result = { ok: true }
    return Promise.resolve({ jsonrpc: '2.0', id: request.id, result })
  }), { rootSecret, store, guestAccess: new GuestSessionAccess(id => sessions.get(id)) })
  servers.push(server)
  const base = `http://127.0.0.1:${server.port}`
  const exchange = (ticket: string) => fetch(base + '/auth/exchange', { method: 'POST', body: JSON.stringify({ ticket }) })
  return { server, store, received, base, exchange,
    grant: async (subjectId: string) => {
      const response = await exchange(store.issue('write', { kind: 'guest', subjectId }).ticket)
      expect(response.status).toBe(200)
      return (await response.json() as { token: string }).token
    },
    rpc: (token: string, method: string, params: unknown = {}) => fetch(base + '/rpc', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  }
}

async function connect(base: string, token: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${token}`)
  sockets.push(ws)
  const frames: Array<{ id?: number; method?: string; params?: { sessionId?: string }; result?: unknown; error?: unknown }> = []
  ws.on('message', data => { frames.push(JSON.parse((data as Buffer).toString()) as typeof frames[number]) })
  await once(ws, 'open')
  let id = 0
  return { ws, frames, request: (method: string, params: unknown = {}): Promise<RpcResponse> => {
    const requestId = ++id
    return new Promise((resolve, reject) => {
      const onMessage = (data: Buffer) => {
        const frame = JSON.parse(data.toString()) as RpcResponse
        if (frame.id !== requestId) return
        clearTimeout(timer); ws.off('message', onMessage); resolve(frame)
      }
      const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error('Guest WS response timed out')) }, 3000)
      ws.on('message', onMessage)
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }))
    })
  } }
}

it('HTTP 和 WS 均收窄创建权限、隔离快照/列表/搜索，事件只进所属连接', async () => {
  const app = await start(), a = await app.grant('a'), b = await app.grant('b')
  const aw = await connect(app.base, a), bw = await connect(app.base, b)
  const created = await app.rpc(a, 'session.create', { title: 'a' })
  const aSession = (await created.json() as { result: SessionSummary }).result
  const bSession = (await bw.request('session.create', { title: 'b' })).result as SessionSummary
  expect(aSession.permissionMode).toBe('ask'); expect(bSession.permissionMode).toBe('ask')
  for (const sessionId of ['native', bSession.id]) {
    for (const method of ['session.messages', 'agent.submit', 'session.continue']) {
      expect((await app.rpc(a, method, { sessionId })).status).toBe(403)
      expect(await aw.request(method, { sessionId })).toMatchObject({ error: { code: -32003 } })
    }
  }
  expect((await app.rpc(a, 'session.messages', { sessionId: aSession.id })).status).toBe(200)
  expect(await (await app.rpc(a, 'session.list')).json()).toMatchObject({ result: [{ id: aSession.id }] })
  expect(await bw.request('session.list')).toMatchObject({ result: [{ id: bSession.id }] })
  expect(await (await app.rpc(a, 'session.search', { query: '' })).json()).toMatchObject({ result: { items: [{ session: { id: aSession.id } }] } })
  expect(app.received.at(-1)?.allowedSessionIds).toEqual([aSession.id])
  expect((await app.rpc(a, 'session.search', { query: '', sessionId: bSession.id })).status).toBe(403)
  for (const method of ['capability.issue', 'capability.revoke', 'approval.respond', 'session.setPermission', 'project.create']) {
    expect((await app.rpc(a, method)).status, method).toBe(403)
    expect(await aw.request(method)).toMatchObject({ error: { code: -32003 } })
  }
  for (const permissionMode of ['auto', 'autonomous']) expect((await app.rpc(a, 'session.create', { permissionMode })).status).toBe(403)
  for (const sessionId of ['native', aSession.id, bSession.id]) app.server.broadcastEvent({ jsonrpc: '2.0', method: 'message.delta', params: { sessionId, text: 'only owner' } })
  app.server.broadcastEvent({ jsonrpc: '2.0', method: 'session.defaultsChanged', params: { permissionMode: 'auto' } })
  app.server.broadcastEvent({ jsonrpc: '2.0', method: 'outputs.updated', params: { sessionId: aSession.id } })
  await aw.request('session.list'); await bw.request('session.list')
  expect(aw.frames.filter(frame => frame.method).map(frame => frame.params?.sessionId)).toEqual([aSession.id])
  expect(bw.frames.filter(frame => frame.method).map(frame => frame.params?.sessionId)).toEqual([bSession.id])
})

it('撤销立即断开已连接 WS，拒绝后续 HTTP 与待兑票据，其他 Guest 继续可用', async () => {
  const app = await start(), a = await app.grant('a'), b = await app.grant('b')
  const aw = await connect(app.base, a), bw = await connect(app.base, b)
  const closed = once(aw.ws, 'close')
  expect(app.store.revoke('a')).toBe(true)
  await closed
  expect((await app.rpc(a, 'session.list')).status).toBe(401)
  expect((await app.rpc(b, 'session.list')).status).toBe(200)
  expect(await bw.request('session.list')).toMatchObject({ result: [] })
  const pending = app.store.issue('write', { kind: 'guest', subjectId: 'pending' })
  app.store.revoke('pending')
  expect((await app.exchange(pending.ticket)).status).toBe(401)
})

it('请求等待期间撤销后不会把已经生成的响应交给失效主体', async () => {
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), blocked = new Promise<void>(resolve => { release = resolve })
  const app = await start(async () => { entered(); await blocked; return { jsonrpc: '2.0', id: 1, result: ['private snapshot'] } })
  const token = await app.grant('a'), pending = app.rpc(token, 'session.list')
  await started
  app.store.revoke('a'); release()
  const response = await pending
  expect(response.status).toBe(401)
  expect(await response.text()).not.toContain('private snapshot')
})
