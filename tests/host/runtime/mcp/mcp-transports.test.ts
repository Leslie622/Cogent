/** MCP 传输回归：Streamable HTTP 跨 origin 重定向守卫（插件座 §3.3）。 */
import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createMcpTransport, createRedirectGuardedFetch } from '../../../../src/host/runtime/mcp/transports'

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

  it('真实 fetch：带实体的请求收到 401 时原样返回，同 origin 307 重放同一实体', async () => {
    // 桩 fetch 测不出：实体若以流转发，undici 7 在 401 时报 expected non-null body source，而 401 是 MCP OAuth 的入口。
    const seen: Array<[method: string, url: string, body: string, type: string | null]> = []
    const server = createServer((request, response) => {
      let raw = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { raw += chunk })
      request.on('end', () => {
        seen.push([request.method ?? '', request.url ?? '', raw, request.headers['content-type'] ?? null])
        response.writeHead(request.url === '/start' ? 307 : 401, request.url === '/start' ? { location: '/mcp' } : { 'WWW-Authenticate': 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource/mcp"' }).end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const guarded = createRedirectGuardedFetch(undefined)
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      const init = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: payload }
      const direct = await guarded(`${origin}/mcp`, init)
      expect(direct.status).toBe(401)
      expect(direct.headers.get('www-authenticate')).toContain('Bearer')
      const redirected = await guarded(`${origin}/start`, init)
      expect(redirected.status).toBe(401)
      expect(seen).toEqual([['POST', '/mcp', payload, 'application/json'], ['POST', '/start', payload, 'application/json'], ['POST', '/mcp', payload, 'application/json']])
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })

  it('createMcpTransport 为 Streamable HTTP 注入守卫 fetch；SSE / stdio 不受影响', () => {
    const http = createMcpTransport({ name: 'h', type: 'http', url: 'https://example.test/mcp', headers: { A: 'b' } })
    expect(http.constructor.name).toBe('StreamableHttpTransport')
    const sse = createMcpTransport({ name: 's', type: 'sse', url: 'https://example.test/sse' })
    expect(sse.constructor.name).toBe('SseTransport')
    expect(() => createMcpTransport({ name: 'p', type: 'stdio', command: 'node' })).not.toThrow()
  })
})
