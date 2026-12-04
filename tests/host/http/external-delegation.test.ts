/** 真回环HTTP/WS：委托只覆盖已注册工具，撤销同时终止已连接通道。 */
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { expect, it } from 'vitest'
import { startHttpRpc } from '../../../src/host/http/server'
import { createCapabilityStore, createRootSecret, signPrincipalToken, verifyPrincipalToken } from '../../../src/host/http/auth'
import type { RpcRequest } from '../../../src/protocol'

it('外部MCP写委托不能删除会话/改项目/管理密钥/签票，降权后旧token与WS失效', async () => {
  const secret = createRootSecret(), store = createCapabilityStore(), called: string[] = []
  const server = await startHttpRpc(raw => { const frame = JSON.parse(raw) as RpcRequest; called.push(frame.method); return Promise.resolve({ jsonrpc: '2.0', id: frame.id, result: {} }) }, { rootSecret: secret, store })
  const issue = (write: boolean) => {
    const principal = store.consumePrincipal(store.issue(write ? 'write' : 'readonly', { kind: 'external-mcp', subjectId: 'external', allowWrites: write }).ticket)!
    const token = signPrincipalToken(secret, principal)
    expect(verifyPrincipalToken(secret, token)).toEqual(principal)
    return token
  }
  const token = issue(true)
  const rpc = (token: string, method: string) => fetch(`http://127.0.0.1:${server.port}/rpc`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: '1', method, params: {} }) })
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?token=${token}`)
  try {
    await once(ws, 'open')
    for (const method of ['session.delete', 'project.create', 'session.defaults.set', 'credentials.list', 'capability.issue', 'mcp.list']) expect((await rpc(token, method)).status).toBe(403)
    expect(called).toEqual([])
    for (const method of ['initialize', 'session.list', 'session.create', 'agent.submit', 'approval.respond', 'session.setPermission']) expect((await rpc(token, method)).status).toBe(200)
    const closed = once(ws, 'close')
    const readonly = issue(false)
    await closed
    expect((await rpc(token, 'session.list')).status).toBe(401)
    expect((await rpc(readonly, 'agent.submit')).status).toBe(403)
    expect((await rpc(readonly, 'session.messages')).status).toBe(200)
    store.revoke('external')
    expect((await rpc(readonly, 'session.list')).status).toBe(401)
  } finally { ws.terminate(); await server.close() }
})
