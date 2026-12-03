/** 壳协议资源预算与 CORS；实际 HTML 解析/CSP 另由 Electron 探针验证。 */
import { beforeEach, expect, it, vi } from 'vitest'
const mock = vi.hoisted(() => ({ handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() }))
vi.mock('electron', () => ({ protocol: { registerSchemesAsPrivileged: mock.registerSchemesAsPrivileged }, session: { defaultSession: { protocol: { handle: mock.handle } } } }))
import { McpAppsSandbox, sandboxCsp } from '../../src/electron/main/sandbox-protocol'
beforeEach(() => mock.handle.mockClear())
it('入口 HTML 使用 16 MiB 限额，其他资源仍为 8 MiB，CORS 仅向 opaque 资源请求开放', async () => {
  let length = 10 * 1024 * 1024
  const sandbox = new McpAppsSandbox(({ uri }) => Promise.resolve({ contents: [{ uri, mimeType: uri.endsWith('.html') ? 'text/html' : 'text/plain', text: 'x'.repeat(length) }] }))
  const url = sandbox.register({ instanceId: 'instance', generation: 1, sandboxId: 'abc123', windowId: 1, docGen: 1, token: 'token', serverName: 'office', resourceUri: 'ui://office/panel.html', html: 'initial', sessionId: 's', protocolVersion: '1', hostCapabilities: { experimental: {} }, resourceCsp: { allowWasm: true } })
  sandbox.install()
  const handle = mock.handle.mock.calls[0][1] as (request: Request) => Promise<Response>
  const entry = await handle(new Request(url.replace('index.html', 'resource?uri=ui://office/panel.html')))
  expect(entry.status).toBe(200)
  expect((await handle(new Request(url.replace('index.html', 'resource?uri=ui://office/other.txt')))).status).toBe(413)
  const shell = await handle(new Request(url))
  expect(shell.headers.has('Access-Control-Allow-Origin')).toBe(false)
  expect(await shell.text()).toContain('<iframe id="app" sandbox="allow-scripts" allow="" referrerpolicy="no-referrer">')
  expect((await handle(new Request(url.replace('index.html', 'app.html')))).headers.has('Access-Control-Allow-Origin')).toBe(false)
  length = 10
  const resource = await handle(new Request(url.replace('index.html', 'ui/asset.txt'), { headers: { Origin: 'null' } }))
  expect(resource.headers.get('Access-Control-Allow-Origin')).toBe('null')
  expect((await handle(new Request(url.replace('index.html', 'ui/asset.txt'), { headers: { Origin: 'https://untrusted.test' } }))).headers.has('Access-Control-Allow-Origin')).toBe(false)
  expect((await handle(new Request(url))).headers.get('Content-Security-Policy')).toContain("'wasm-unsafe-eval'")
  sandbox.dispose()
})
it('WASM 仅明确声明时允许且不放开 unsafe-eval', () => {
  expect(sandboxCsp(false)).not.toContain('wasm-unsafe-eval')
  expect(sandboxCsp(true)).toContain('wasm-unsafe-eval')
  expect(sandboxCsp(true)).not.toContain("'unsafe-eval'")
})
