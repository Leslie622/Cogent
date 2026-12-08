/** 真 Host 的 Guest 主体全链：强制 ask、跨会话读写/搜索/事件隔离和运行期撤销。 */
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { RpcResponse, SessionSummary } from '../../src/protocol'
import { closeLoopback, chunk, initEngine, listenLoopback, makeTempDir, removeDir, sse, startEngine, type EngineHandle } from './_support/harness'

let home: string, base: string, engine: EngineHandle, mock: Server
const sockets: WebSocket[] = []

beforeAll(async () => {
  home = makeTempDir('cogent-guest-auth-')
  mock = createServer((req, res) => {
    req.resume(); req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse(chunk({ content: 'guest-visible-response' })))
      res.write(sse(chunk({}, 'stop'))); res.end('data: [DONE]\n\n')
    })
  })
  const port = await listenLoopback(mock)
  engine = startEngine(home, { COGENT_HTTP_RPC: '1' })
  const init = await initEngine(engine, { client: 'guest-auth-it', providers: [
    { id: 'custom/mock', name: 'Guest Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'], modelDefs: [{ id: 'mock', contextWindow: 64000 }] }
  ] })
  expect(init.httpPort).toBeTypeOf('number')
  base = `http://127.0.0.1:${init.httpPort}`
})

afterAll(async () => {
  sockets.forEach(socket => socket.terminate())
  await engine.stop(); await closeLoopback(mock)
  removeDir(home)
})

const rpc = (token: string, method: string, params: unknown = {}) => fetch(base + '/rpc', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
const exchange = (ticket: string) => fetch(base + '/auth/exchange', { method: 'POST', body: JSON.stringify({ ticket }) })
async function grant(subjectId: string): Promise<string> {
  const issued = await engine.send<{ ticket: string }>('capability.issue', { scope: 'write', constraints: { kind: 'guest', subjectId } })
  expect(issued.error).toBeUndefined()
  const response = await exchange(issued.result!.ticket)
  expect(response.status).toBe(200)
  return (await response.json() as { token: string }).token
}
async function create(token: string, title: string): Promise<SessionSummary> {
  const response = await rpc(token, 'session.create', { title })
  expect(response.status).toBe(200)
  const frame = await response.json() as RpcResponse
  expect(frame.error).toBeUndefined()
  return frame.result as SessionSummary
}
async function connect(token: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${token}`)
  sockets.push(ws)
  const events: Array<{ method?: string; params?: { sessionId?: string; summary?: SessionSummary } }> = []
  ws.on('message', data => {
    const frame = JSON.parse((data as Buffer).toString()) as typeof events[number]
    if (frame.method !== undefined) events.push(frame)
  })
  await once(ws, 'open')
  let id = 0
  return { ws, events, request: (method: string, params: unknown = {}): Promise<RpcResponse> => {
    const requestId = ++id
    return new Promise((resolve, reject) => {
      const receive = (data: Buffer) => {
        const frame = JSON.parse(data.toString()) as RpcResponse
        if (frame.id !== requestId) return
        clearTimeout(timer); ws.off('message', receive); resolve(frame)
      }
      const timer = setTimeout(() => { ws.off('message', receive); reject(new Error('Guest WS response timed out')) }, 5000)
      ws.on('message', receive); ws.send(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }))
    })
  } }
}

it('Guest 在全局 auto 下仍建 ask；两个 Guest 对原生与彼此会话的请求、搜索和事件均隔离', async () => {
  expect((await engine.send('session.defaults.set', { defaultPermissionMode: 'auto' })).error).toBeUndefined()
  const native = (await engine.send<SessionSummary>('session.create', { title: 'native-global' })).result!
  expect(native.permissionMode).toBe('auto')
  const a = await grant('integration-a'), b = await grant('integration-b'), aw = await connect(a), bw = await connect(b)
  const own = await create(a, 'guest-a'), other = await create(b, 'guest-b')
  expect(own.permissionMode).toBe('ask'); expect(other.permissionMode).toBe('ask')
  for (const sessionId of [native.id, other.id]) {
    for (const method of ['session.messages', 'agent.submit', 'session.continue']) {
      const params = { sessionId, text: 'forbidden', model: 'mock', provider: 'custom/mock' }
      expect((await rpc(a, method, params)).status, method).toBe(403)
      expect(await aw.request(method, params)).toMatchObject({ error: { code: -32003 } })
    }
    expect((await rpc(a, 'session.search', { query: '', sessionId })).status).toBe(403)
  }
  for (const mode of ['auto', 'autonomous']) {
    expect((await rpc(a, 'session.create', { permissionMode: mode })).status).toBe(403)
    expect((await rpc(a, 'session.setPermission', { sessionId: own.id, mode })).status).toBe(403)
  }
  // draftId 可能指向宿主用户已准备的草稿目录，幂等回执会把别人的会话交给 Guest：同样拒绝
  for (const params of [{ projectId: 'native' }, { cwd: home }, { draftId: native.id }, { draftId: 'prepared-by-owner' }]) {
    expect((await rpc(a, 'session.create', params)).status).toBe(403)
    expect(await aw.request('session.create', params)).toMatchObject({ error: { code: -32003 } })
  }
  for (const method of ['session.prepareDraft', 'approval.respond', 'question.respond', 'plan.respond', 'session.setPlanMode', 'project.create', 'capability.issue', 'capability.revoke']) {
    expect((await rpc(a, method, { sessionId: own.id })).status, method).toBe(403)
    expect(await aw.request(method, { sessionId: own.id })).toMatchObject({ error: { code: -32003 } })
  }
  expect(await (await rpc(a, 'session.list')).json()).toMatchObject({ result: [{ id: own.id }] })
  expect(await bw.request('session.list')).toMatchObject({ result: [{ id: other.id }] })
  const submitted = await aw.request('agent.submit', { sessionId: own.id, text: 'guest-search-needle', model: 'mock', provider: 'custom/mock' })
  expect(submitted.error).toBeUndefined()
  await engine.waitEvent('run.completed', params => params.sessionId === own.id)
  // 同一连接的响应排在此前通知之后，作为事件已送达的屏障。
  await aw.request('session.list'); await bw.request('session.list')
  expect(aw.events.some(frame => frame.method === 'run.completed' && frame.params?.sessionId === own.id)).toBe(true)
  expect(aw.events.some(frame => frame.method === 'message.delta' && frame.params?.sessionId === own.id)).toBe(true)
  expect(bw.events.some(frame => frame.params?.sessionId === own.id || frame.params?.summary?.id === own.id)).toBe(false)
  const messages = await rpc(a, 'session.messages', { sessionId: own.id })
  expect(await messages.text()).toContain('guest-visible-response')
  const scoped = await rpc(a, 'session.search', { query: 'guest-search-needle' })
  expect(await scoped.json()).toMatchObject({ result: { items: [{ session: { id: own.id } }] } })
  expect(await (await rpc(b, 'session.search', { query: 'guest-search-needle' })).json()).toMatchObject({ result: { items: [] } })
  const all = await engine.send<{ items: Array<{ session: SessionSummary }> }>('session.search', { query: '' })
  expect(all.result?.items.map(item => item.session.id)).toEqual(expect.arrayContaining([native.id, own.id, other.id]))
  expect(await (await rpc(a, 'session.search', { query: '' })).json()).toMatchObject({ result: { items: [{ session: { id: own.id } }] } })
  expect((await engine.send<{ items: unknown[] }>('session.search', { query: '' })).result?.items).toHaveLength(all.result!.items.length)
  expect((await engine.send('session.setPermission', { sessionId: own.id, mode: 'auto' })).error).toBeUndefined()
  for (const method of ['agent.submit', 'session.continue']) {
    expect((await rpc(a, method, { sessionId: own.id, text: 'elevated' })).status).toBe(403)
    expect(await aw.request(method, { sessionId: own.id, text: 'elevated' })).toMatchObject({ error: { code: -32003 } })
  }
  expect(await bw.request('session.messages', { sessionId: other.id })).not.toHaveProperty('error')
})

it('stdio 撤销废除待兑票据和已兑 token，已有 WS 退出且其他主体不受影响', async () => {
  const a = await grant('revoke-a'), b = await grant('revoke-b'), aw = await connect(a), bw = await connect(b)
  const closed = once(aw.ws, 'close')
  expect((await engine.send('capability.revoke', { subjectId: 'revoke-a' })).result).toEqual({ revoked: true })
  await closed
  expect((await rpc(a, 'session.list')).status).toBe(401)
  expect((await rpc(b, 'session.list')).status).toBe(200)
  expect(await bw.request('session.list')).toMatchObject({ result: [] })
  const pending = await engine.send<{ ticket: string }>('capability.issue', { scope: 'write', constraints: { kind: 'guest', subjectId: 'pending-a' } })
  expect((await engine.send('capability.revoke', { subjectId: 'pending-a' })).result).toEqual({ revoked: true })
  expect((await exchange(pending.result!.ticket)).status).toBe(401)
  expect((await engine.send('session.list')).error).toBeUndefined()
})
