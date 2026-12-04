/** 兑换限流不采信Origin/代理头，不消耗被限流的合法票据；已有token的RPC继续可用。 */
import { afterEach, expect, it, vi } from 'vitest'
import { createCapabilityStore, createRootSecret, ExchangeBudget, signToken } from '../../../src/host/http/auth'
import { startHttpRpc, type HttpRpcServer } from '../../../src/host/http/server'

let server: HttpRpcServer | undefined
afterEach(async () => { vi.restoreAllMocks(); await server?.close(); server = undefined })
it('固定预算初始60次，每秒补1次，时钟回拨不能补额或制造负Retry-After', () => {
  let at = 100_000
  const budget = new ExchangeBudget(() => at)
  for (let i = 0; i < 60; i++) expect(budget.take()).toBe(0)
  expect(budget.take()).toBe(1)
  at += 999; expect(budget.take()).toBe(1)
  at++; expect(budget.take()).toBe(0)
  at -= 5_000; expect(budget.take()).toBe(1)
  at += 6_000; expect(budget.take()).toBe(0)
})
it('真回环达到预算返回429与Retry-After；预检不计数，票据重试仍能兑换', async () => {
  let at = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => at)
  const rootSecret = createRootSecret(), store = createCapabilityStore()
  const handler = vi.fn(() => Promise.resolve({ jsonrpc: '2.0' as const, id: 1, result: { ok: true } }))
  server = await startHttpRpc(handler, { rootSecret, store })
  const base = `http://127.0.0.1:${server.port}`
  const exchange = (ticket: string) => fetch(base + '/auth/exchange', {
    method: 'POST', headers: { origin: 'https://changing.invalid', 'x-forwarded-for': '203.0.113.1' }, body: JSON.stringify({ ticket })
  })
  for (let i = 0; i < 60; i++) expect((await exchange('invalid-' + i)).status).toBe(401)
  expect((await fetch(base + '/auth/exchange', { method: 'OPTIONS', headers: { origin: 'https://page.test', 'access-control-request-method': 'POST' } })).status).toBe(204)
  const { ticket } = store.issue('readonly')
  const limited = await exchange(ticket)
  expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('1')
  const rpc = await fetch(base + '/rpc', { method: 'POST', headers: { authorization: `Bearer ${signToken(rootSecret, 'readonly')}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: {} }) })
  expect(rpc.status).toBe(200); expect(handler).toHaveBeenCalledOnce()
  at += 1000
  const retried = await exchange(ticket)
  expect(retried.status).toBe(200)
  const exchanged: unknown = await retried.json()
  expect(exchanged).toMatchObject({ scope: 'readonly' })
  expect(typeof (exchanged as { token?: unknown }).token).toBe('string')
  at += 1000; expect((await exchange(ticket)).status).toBe(401)
})
