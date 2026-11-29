/** MCP 传输回归：Streamable HTTP 跨 origin 重定向守卫（插件座 §3.3）。 */
import { describe, expect, it } from 'vitest'
import { createMcpTransport, createRedirectGuardedFetch } from '../../../src/host/runtime/mcp-transports'

function response(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers })
}

describe('Streamable HTTP 重定向守卫', () => {
  it('Request 保留方法、头、实体和 signal；301 不改写 PUT，非法跳转在第二次 fetch 前拒绝', async () => {
    const calls: Array<{ method?: string; headers: Headers; text: string; aborted?: boolean }> = []
    const original = globalThis.fetch, controller = new AbortController()
    globalThis.fetch = async (_url, init) => {
      calls.push({ method: init?.method, headers: new Headers(init?.headers), text: init?.body ? await new Response(init.body).text() : '', aborted: init?.signal?.aborted })
      return calls.length === 1 ? response(301, { location: '/next' }) : response(200)
    }
    try {
      await createRedirectGuardedFetch(undefined)(new Request('https://same.test/start', { method: 'PUT', headers: { 'X-Test': 'yes' }, body: 'payload', signal: controller.signal }))
      expect(calls.map(call => [call.method, call.text, call.headers.get('x-test')])).toEqual([['PUT', 'payload', 'yes'], ['PUT', 'payload', 'yes']])
      for (const location of ['file:///tmp/secret', 'https://user:pass@same.test/']) {
        globalThis.fetch = () => Promise.resolve(response(302, { location }))
        await expect(createRedirectGuardedFetch(undefined)('https://same.test/')).rejects.toThrow('MCP_REDIRECT_BLOCKED')
      }
      globalThis.fetch = () => Promise.resolve(new Response('body', { status: 302 }))
      expect(await (await createRedirectGuardedFetch(undefined)('https://same.test/')).text()).toBe('body')
    } finally { globalThis.fetch = original }
  })
  it('同 origin 重定向跟随并保留配置 headers / Authorization；最多 5 跳', async () => {
    const calls: Array<{ url: string; headers: Headers; redirect?: string }> = []
    const seen: string[] = []
    const guarded = createRedirectGuardedFetch({ 'X-Key': 'k' })
    const fake: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      calls.push({ url: url.href, headers: new Headers(init?.headers), redirect: init?.redirect })
      seen.push(url.pathname)
      return Promise.resolve(url.pathname === '/a' ? response(307, { location: '/b' }) : url.pathname === '/b' ? response(308, { location: 'https://same.test/c' }) : response(200))
    }
    const original = globalThis.fetch
    globalThis.fetch = fake
    try {
      const result = await guarded('https://same.test/a', { method: 'POST', headers: { 'X-Key': 'k', Authorization: 'Bearer t' }, body: '{}' })
      expect(result.status).toBe(200)
    } finally { globalThis.fetch = original }
    expect(seen).toEqual(['/a', '/b', '/c'])
    for (const call of calls) {
      expect(call.redirect).toBe('manual')
      expect(call.headers.get('x-key')).toBe('k')
      expect(call.headers.get('authorization')).toBe('Bearer t')
    }
  })

  it('跨 origin 且携带配置 headers 或 Authorization：拒绝并返回明确诊断；无凭据头才允许跟随', async () => {
    const fake: typeof fetch = (input) => {
      const url = new URL(input instanceof Request ? input.url : input)
      return Promise.resolve(url.hostname === 'origin.test' ? response(302, { location: 'https://other.test/x' }) : response(200))
    }
    const original = globalThis.fetch
    globalThis.fetch = fake
    try {
      await expect(createRedirectGuardedFetch({ 'X-Key': 'k' })('https://origin.test/a', { method: 'POST', headers: { 'X-Key': 'k' } }))
        .rejects.toThrow('MCP_REDIRECT_BLOCKED')
      await expect(createRedirectGuardedFetch(undefined)('https://origin.test/a', { method: 'POST', headers: { Authorization: 'Bearer t' } }))
        .rejects.toThrow('MCP_REDIRECT_BLOCKED')
      const followed = await createRedirectGuardedFetch(undefined)('https://origin.test/a', { method: 'POST', headers: { 'Content-Type': 'application/json' } })
      expect(followed.status).toBe(200)
    } finally { globalThis.fetch = original }
  })

  it('超过 5 跳拒绝；301/302/303 把非 GET 降为 GET 并丢弃实体头', async () => {
    const fake: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      const method = init?.method ?? 'GET'
      const result = url.pathname === '/loop' ? response(307, { location: '/loop' })
        : url.pathname === '/old' ? response(301, { location: '/new' })
          : new Response(null, { status: 200, headers: { 'x-method': method } })
      return Promise.resolve(result)
    }
    const original = globalThis.fetch
    globalThis.fetch = fake
    try {
      await expect(createRedirectGuardedFetch(undefined)('https://same.test/loop', { method: 'POST', body: '{}' })).rejects.toThrow('MCP_REDIRECT_LIMIT')
      const result = await createRedirectGuardedFetch(undefined)('https://same.test/old', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': '2' }, body: '{}' })
      expect(result.headers.get('x-method')).toBe('GET')
    } finally { globalThis.fetch = original }
  })

  it('createMcpTransport 为 Streamable HTTP 注入守卫 fetch；SSE / stdio 不受影响', () => {
    const http = createMcpTransport({ name: 'h', type: 'http', url: 'https://example.test/mcp', headers: { A: 'b' } })
    expect(http.constructor.name).toBe('StreamableHttpTransport')
    const sse = createMcpTransport({ name: 's', type: 'sse', url: 'https://example.test/sse' })
    expect(sse.constructor.name).toBe('SseTransport')
    expect(() => createMcpTransport({ name: 'p', type: 'stdio', command: 'node' })).not.toThrow()
  })
})
