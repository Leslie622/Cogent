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
  // HTML 资源只作数据：直接导航到 /resource 不能在本实例 origin 下当文档执行
  expect(entry.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
  expect(entry.headers.get('Content-Security-Policy')).toBe("default-src 'none'; form-action 'none'; base-uri 'none'")
  expect((await handle(new Request(url.replace('index.html', 'resource?uri=ui://office/other.txt')))).status).toBe(413)
  const shell = await handle(new Request(url))
  expect(shell.headers.has('Access-Control-Allow-Origin')).toBe(false)
  expect(await shell.text()).toContain('<iframe id="app" sandbox="allow-scripts" allow="" referrerpolicy="no-referrer">')
  const initial = await handle(new Request(url.replace('index.html', 'app.html')))
  expect(initial.headers.has('Access-Control-Allow-Origin')).toBe(false)
  // 初始 HTML 以 nosniff 纯文本交付：只有代理壳读文本后注入 CSP，直接导航不能当 HTML 执行
  expect(initial.headers.get('Content-Type')).toBe('text/plain; profile=mcp-app')
  expect(initial.headers.get('Content-Security-Policy')).toBe("default-src 'none'")
  expect(initial.headers.get('X-Content-Type-Options')).toBe('nosniff')
  expect(await initial.text()).toBe('initial')
  length = 10
  const resource = await handle(new Request(url.replace('index.html', 'ui/asset.txt'), { headers: { Origin: 'null' } }))
  expect(resource.headers.get('Access-Control-Allow-Origin')).toBe('null')
  expect((await handle(new Request(url.replace('index.html', 'ui/asset.txt'), { headers: { Origin: 'https://untrusted.test' } }))).headers.has('Access-Control-Allow-Origin')).toBe(false)
  // 代理壳 CSP 固定：保留同源/data/blob 供内层 srcdoc 继承，不继承 App 声明的外部资源域，也不因 allowWasm 放开脚本评估
  const shellResponse = await handle(new Request(url))
  const shellPolicy = shellResponse.headers.get('Content-Security-Policy') ?? ''
  expect(shellPolicy).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; frame-src 'self' about:; child-src 'self' about:; form-action 'none'; base-uri 'self'; object-src 'none'")
  expect(shellPolicy).not.toContain('wasm-unsafe-eval')
  expect(shellPolicy).not.toContain('https:')
  sandbox.dispose()
})
it('HTML MIME 大小写混写仍按数据交付，不能借 Content-Type 绕过降级', async () => {
  const sandbox = new McpAppsSandbox(({ uri }) => Promise.resolve({ contents: [{ uri, mimeType: 'Text/Html', text: '<script>alert(1)</script>' }] }))
  const url = sandbox.register({ instanceId: 'instance', generation: 1, sandboxId: 'abc123', windowId: 1, docGen: 1, token: 'token', serverName: 'office', resourceUri: 'ui://office/panel.html', html: 'initial', sessionId: 's', protocolVersion: '1', hostCapabilities: { experimental: {} } })
  sandbox.install()
  const handle = mock.handle.mock.calls[0][1] as (request: Request) => Promise<Response>
  const response = await handle(new Request(url.replace('index.html', 'resource?uri=ui://office/panel.html')))
  expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
  expect(response.headers.get('Content-Security-Policy')).toContain("form-action 'none'")
  sandbox.dispose()
})
it('资源入口只接受本实例 ui://<resourceHost>/…：协议相对、file:、http: 与其他 host 一律 400', async () => {
  const read = vi.fn(({ uri }: { uri: string }) => Promise.resolve({ contents: [{ uri, mimeType: 'text/plain', text: 'ok' }] }))
  const sandbox = new McpAppsSandbox(read)
  const url = sandbox.register({ instanceId: 'instance', generation: 1, sandboxId: 'abc123', windowId: 1, docGen: 1, token: 'token', serverName: 'office', resourceUri: 'ui://office/panel.html', html: 'initial', sessionId: 's', protocolVersion: '1', hostCapabilities: { experimental: {} } })
  sandbox.install()
  const handle = mock.handle.mock.calls[0][1] as (request: Request) => Promise<Response>
  const base = url.replace('index.html', '')
  for (const path of ['ui/file:///C:/Windows/win.ini', 'ui/http://127.0.0.1:1/x', 'ui///other/secret.txt', 'resource?uri=ui://other/secret.txt', 'resource?uri=file:///C:/Windows/win.ini', 'resource?uri=ui://office:pass@evil/x']) {
    expect((await handle(new Request(base + path))).status, path).toBe(400)
  }
  expect(read).not.toHaveBeenCalled()
  expect((await handle(new Request(base + 'ui/sub/../asset.txt'))).status).toBe(200)
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ uri: 'ui://office/asset.txt' }))
  // 双斜杠与 %2F%2F 只是同 host 下的路径字符：解析结果仍是本实例资源；三斜杠才是协议相对
  read.mockClear()
  expect((await handle(new Request(base + 'ui//office/asset.txt'))).status).toBe(200)
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ uri: 'ui://office/office/asset.txt' }))
  read.mockClear()
  expect((await handle(new Request(base + 'ui/%2F%2Foffice/asset.txt'))).status).toBe(200)
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ uri: 'ui://office/%2F%2Foffice/asset.txt' }))
  sandbox.dispose()
})
it('WASM 仅明确声明时允许且不放开 unsafe-eval', () => {
  expect(sandboxCsp(false)).not.toContain('wasm-unsafe-eval')
  expect(sandboxCsp(true)).toContain('wasm-unsafe-eval')
  expect(sandboxCsp(true)).not.toContain("'unsafe-eval'")
})

it('壳出口也拒绝octet-stream、缺MIME二进制和非法参数，入口资源不豁免', async () => {
  let mimeType: string | undefined = 'application/octet-stream'
  const sandbox = new McpAppsSandbox(({ uri }) => Promise.resolve({ contents: [{ uri, ...(mimeType !== undefined && { mimeType }), blob: 'AA==' }] }))
  const url = sandbox.register({ instanceId: 'instance', generation: 1, sandboxId: 'abc123', windowId: 1, docGen: 1, token: 'token', serverName: 'office', resourceUri: 'ui://office/panel.html', html: 'initial', sessionId: 's', protocolVersion: '1', hostCapabilities: { experimental: {} } })
  sandbox.install()
  const handle = mock.handle.mock.calls[0][1] as (request: Request) => Promise<Response>
  for (const value of ['application/octet-stream', undefined, 'text/css; charset=utf-8\r\nX-Test: injected']) {
    mimeType = value
    expect((await handle(new Request(url.replace('index.html', 'resource?uri=ui://office/panel.html')))).status).toBe(415)
  }
  mimeType = 'application/wasm'
  const wasm = await handle(new Request(url.replace('index.html', 'ui/app.wasm')))
  expect(wasm.status).toBe(200)
  expect(wasm.headers.get('Content-Type')).toBe('application/wasm')
  expect(new Uint8Array(await wasm.arrayBuffer())).toEqual(new Uint8Array([0]))
  sandbox.dispose()
})
