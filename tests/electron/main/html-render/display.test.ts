/** 展示授权登记与 cogent-html: 协议响应。真实 iframe 的沙箱、CSP、导航与权限另由 scripts/probes/check-html-render-electron.mjs 在真壳核对。 */
import { createHash, randomUUID } from 'node:crypto'
import { beforeEach, expect, it, vi } from 'vitest'
import { HTML_RENDER_LIMITS, HTML_RENDER_PLUGIN_SCHEME, HTML_RENDER_SCHEME } from '../../../../src/protocol'
const mock = vi.hoisted(() => ({ handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() }))
vi.mock('electron', () => ({ protocol: { registerSchemesAsPrivileged: mock.registerSchemesAsPrivileged }, session: { defaultSession: { protocol: { handle: mock.handle } } } }))
import { HtmlRenderGrants, extractHtmlRenderImages, htmlRenderAssetCsp, htmlRenderImageUrl, htmlRenderPageCsp, htmlRenderPageUrl, htmlRenderToken } from '../../../../src/electron/main/html-render/grants'
import { HtmlRenderDisplay } from '../../../../src/electron/main/html-render/display-protocol'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const IMAGE = `<img data-cogent-image="0" src="data:image/png;base64,${PNG}" alt="a">`
const html = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`
const leaseOf = (page: string, extra: Record<string, unknown> = {}) => ({ leaseId: `lease-${randomUUID()}`, renderId: randomUUID(), title: '季度销量', sha256: createHash('sha256').update(page).digest('hex'), height: 300, html: page, images: [{ mime: 'image/png' }], ...extra })
const binding = (extra: Record<string, unknown> = {}) => ({ sessionId: 's1', windowId: 1, docGen: 0, hostGeneration: 3, ...extra })
beforeEach(() => { mock.handle.mockClear(); mock.registerSchemesAsPrivileged.mockClear() })

it('响应头 CSP 是策略真源：只放开脚本，没有同源、eval、Worker、嵌套网页与任何网络来源', () => {
  const policy = htmlRenderPageCsp("cogent-html://grant")
  expect(policy).toBe("sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: cogent-html://grant/font/; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'")
  // 字体来源只多一个本协议；cogent: 本身（应用主文档的来源）仍然不在任何指令里
  for (const forbidden of ['unsafe-eval', 'allow-same-origin', 'allow-forms', 'allow-popups', 'allow-top-navigation', 'https:', 'http:', 'cogent:', 'file:']) expect(policy).not.toContain(forbidden)
  // 受控资源只作字节交付
  expect(htmlRenderAssetCsp()).toBe("default-src 'none'; sandbox")
})

it('地址里的 grant 只认本协议加 48 位十六进制主机名', () => {
  const token = 'a'.repeat(48)
  expect(htmlRenderToken(new URL(`${HTML_RENDER_SCHEME}://${token}/page.html`))).toBe(token)
  expect(HTML_RENDER_SCHEME).toBe('cogent-html')
  for (const url of [`https://${token}/page.html`, `${HTML_RENDER_SCHEME}://${token.toUpperCase()}/page.html`, `${HTML_RENDER_SCHEME}://${token.slice(1)}/page.html`, `${HTML_RENDER_SCHEME}://not-a-token/page.html`, `${HTML_RENDER_SCHEME}://${token}:8080/page.html`, `${HTML_RENDER_SCHEME}://user@${token}/page.html`]) {
    expect(htmlRenderToken(new URL(url)), url).toBeUndefined()
  }
})

it('IM3 沙箱协议只认本实例的可视化域名和授权，导航还要核对窗口', async () => {
  const ports = { hostGeneration: () => 3, documentAlive: () => true }
  const first = new HtmlRenderDisplay(ports, HTML_RENDER_PLUGIN_SCHEME)
  const second = new HtmlRenderDisplay(ports, HTML_RENDER_PLUGIN_SCHEME)
  const grant = first.issue(leaseOf(html(IMAGE)), binding())
  const url = first.pageUrl(grant)
  expect(url).toMatch(/^cogent-sandbox:\/\/[a-f0-9]{48}\.html-render\/page\.html$/)
  expect(first.matches('cogent-sandbox://shell-abc/index.html')).toBe(false)
  const shared = await first.handler()(new Request(url))
  expect(shared.headers.get('Content-Security-Policy')).toContain(`font-src data: ${grant.origin}/font/`)
  expect(await shared.text()).toBe(grant.html)
  expect((await second.handler()(new Request(url))).status).toBe(403)
  expect(first.navigationAllowed({ url, frameUrl: 'about:blank' }, 1)).toBe(true)
  expect(first.navigationAllowed({ url, frameUrl: 'about:blank' }, 2)).toBe(false)
})

it('租约换成 grant：页面字节先按租约摘要核对，核对不了或登记表损坏的不签', () => {
  const grants = new HtmlRenderGrants()
  const page = html(IMAGE)
  const grant = grants.issue(leaseOf(page), binding())
  expect(grant.token).toMatch(/^[a-f0-9]{48}$/)
  expect(grant.leaseId).toMatch(/^lease-/)
  expect(grant).toMatchObject({ title: '季度销量', html: page, binding: { sessionId: 's1', windowId: 1, docGen: 0, hostGeneration: 3 } })
  expect(Object.isFrozen(grant)).toBe(true)
  expect(grants.size).toBe(1)
  expect(() => grants.issue({ ...leaseOf(page), sha256: '0'.repeat(64) }, binding())).toThrow('可视化页面与租约摘要不符')
  expect(() => grants.issue(leaseOf('x'.repeat(HTML_RENDER_LIMITS.pageBytes + 1)), binding())).toThrow('可视化页面超出展示预算')
  expect(() => grants.issue({ ...leaseOf(page), images: [{ mime: 'text/html' }] }, binding())).toThrow('可视化图片登记表损坏')
  expect(() => grants.issue({ ...leaseOf(page), html: 7 as unknown as string }, binding())).toThrow('可视化页面超出展示预算')
  expect(grants.size).toBe(1)
  expect(grants.issue(leaseOf(page), binding()).leaseId).not.toBe(grant.leaseId)
  grants.clear()
  const only = grants.issue(leaseOf(page, { leaseId: 'only' }), binding())
  // 每次签发的 grant 都不同，同一租约再签一次以新的为准
  const again = grants.issue(leaseOf(page, { leaseId: 'only' }), binding())
  expect(again.token).not.toBe(only.token)
  expect(grants.byLease('only')?.token).toBe(again.token)
  expect(grants.get(only.token)).toBeUndefined()
  expect(grants.size).toBe(1)
})

it('只提取 Host 登记写法的内嵌图片：序号与类型同登记表逐项对上，页面自己写的同名属性取不到字节', () => {
  const registry = [{ mime: 'image/png' }, { mime: 'image/svg+xml' }, { mime: 'image/png' }]
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')
  const page = html([
    IMAGE,
    `<img data-cogent-image="1" src="data:image/svg+xml;base64,${svg}">`,
    `<img data-cogent-image="0" src="data:image/png;base64,${PNG}">`,
    '<img data-cogent-image="2" src="data:image/webp;base64,AAAA">',
    '<img data-cogent-image="7" src="data:image/png;base64,AAAA">',
    '<img data-cogent-image="1" src="data:image/png;base64,AAAA">',
    '<img src="data:image/png;base64,AAAA" data-cogent-image="2">',
    '<div data-cogent-image="2" src="data:image/png;base64,AAAA"></div>',
    '<img data-cogent-image="2" src="https://evil.test/a.png">',
    `<script>const fake = '<img data-cogent-image="2" src="data:image/png;base64,${PNG}">';</script>`
  ].join(''))
  const images = extractHtmlRenderImages(page, registry)
  expect(images[0]?.toString('base64')).toBe(PNG)
  expect(images[1]?.toString()).toBe('<svg xmlns="http://www.w3.org/2000/svg"/>')
  expect(images[2]).toBeUndefined()
  expect(images).toHaveLength(3)
})

it('授权按租约、窗口文档与整体撤销；地址对应的租约查不到已失效的', () => {
  const grants = new HtmlRenderGrants()
  const page = html(IMAGE)
  const a = grants.issue(leaseOf(page, { leaseId: 'a' }), binding())
  grants.issue(leaseOf(page, { leaseId: 'b' }), binding({ windowId: 1, docGen: 0 }))
  grants.issue(leaseOf(page, { leaseId: 'old' }), binding({ docGen: 1 }))
  grants.issue(leaseOf(page, { leaseId: 'w2' }), binding({ windowId: 2, docGen: 0 }))
  expect(grants.size).toBe(4)
  expect(grants.leaseOf(htmlRenderPageUrl(a))).toBe('a')
  expect(grants.leaseOf('https://evil.test/')).toBeUndefined()
  expect(grants.leaseOf('cogent-html://nope/x')).toBeUndefined()
  expect(grants.release('a')).toBe(a)
  expect(grants.release('a')).toBeUndefined()
  expect(grants.byLease('a')).toBeUndefined()
  expect(grants.leaseOf(htmlRenderPageUrl(a))).toBeUndefined()
  // 重载后旧代文档的授权全部失效
  expect(grants.releaseWindowExcept(1, 0).map((grant) => grant.leaseId)).toEqual(['old'])
  expect(grants.releaseDocument(1, 0).map((grant) => grant.leaseId)).toEqual(['b'])
  expect(grants.clear().map((grant) => grant.leaseId)).toEqual(['w2'])
  expect(grants.size).toBe(0)
  expect(grants.releaseWindowExcept(1, -1)).toEqual([])
})

function display() {
  const state = { generation: 3, alive: true }
  const shown = new HtmlRenderDisplay({ hostGeneration: () => state.generation, documentAlive: () => state.alive })
  shown.install()
  const handle = mock.handle.mock.calls.at(-1)![1] as (request: Request) => Promise<Response>
  const issue = (page = html(IMAGE), extra: Record<string, unknown> = {}) => {
    const lease = leaseOf(page, extra)
    const grant = shown.issue(lease, { sessionId: 's1', windowId: 1, docGen: 0, hostGeneration: state.generation })
    return { lease, grant, url: htmlRenderPageUrl(grant) }
  }
  return { shown, state, handle, issue }
}
const fetch = (handle: (request: Request) => Promise<Response>, url: string, init?: RequestInit): Promise<Response> => handle(new Request(url, init))

it('展示协议在 app ready 前登记为带 fetch 支持的安全 scheme，安装到默认 Session', () => {
  HtmlRenderDisplay.registerScheme()
  expect(mock.registerSchemesAsPrivileged).toHaveBeenCalledExactlyOnceWith([{ scheme: 'cogent-html', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
  display()
  expect(mock.handle).toHaveBeenCalledExactlyOnceWith('cogent-html', expect.any(Function))
  // 也能装到别的 Session（隐藏执行器装在自己的非持久分区上），响应规则是同一个处理器
  const target = { protocol: { handle: vi.fn() } }
  new HtmlRenderDisplay({ hostGeneration: () => 0, documentAlive: () => true }).install(target as never)
  expect(target.protocol.handle).toHaveBeenCalledExactlyOnceWith('cogent-html', expect.any(Function))
  expect(mock.handle).toHaveBeenCalledOnce()
})

it('受控字体按 grant 经 /font/<id> 交付：清单外的 404，opaque 来源的请求带 CORS 放行头，没有字体源的实例一律 404', async () => {
  const fonts = vi.fn((id: string) => Promise.resolve(id === 'inter' ? { bytes: Buffer.from('woff2-bytes'), mime: 'font/woff2' } : undefined))
  const shown = new HtmlRenderDisplay({ hostGeneration: () => 1, documentAlive: () => true, fonts })
  shown.install()
  const handle = mock.handle.mock.calls.at(-1)![1] as (request: Request) => Promise<Response>
  const grant = shown.issue(leaseOf(html(IMAGE)), binding({ hostGeneration: 1 }))
  const base = `${HTML_RENDER_SCHEME}://${grant.token}`
  const call = (path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> => handle(new Request(`${base}${path}`, { headers, method }))
  // opaque 来源的页面（展示 iframe 与隐藏执行器都是）取字体：响应要带 Origin: null 的放行头
  const font = await call('/font/inter', { origin: 'null' })
  expect([font.status, font.headers.get('Content-Type'), font.headers.get('Content-Security-Policy'), font.headers.get('Access-Control-Allow-Origin'), font.headers.get('Vary'), font.headers.get('Cache-Control'), Buffer.from(await font.arrayBuffer()).toString()]).toEqual([200, 'font/woff2', htmlRenderAssetCsp(), 'null', 'Origin', 'no-store', 'woff2-bytes'])
  const head = await call('/font/inter', { origin: 'null' }, 'HEAD')
  expect([head.status, head.headers.get('Access-Control-Allow-Origin'), await head.text()]).toEqual([200, 'null', ''])
  // 不带 Origin 的请求（主进程经 net.fetch 取）不需要 CORS 头
  expect((await call('/font/inter')).headers.get('Access-Control-Allow-Origin')).toBeNull()
  // 字节源只被问清单内的 id
  expect(fonts.mock.calls.map((call) => call[0])).toEqual(['inter', 'inter', 'inter'])
  // 清单外、路径多一截、不是 GET/HEAD
  for (const path of ['/font/not-a-font', '/font/1', '/font/inter/extra', '/font/INTER', '/fontx/inter']) expect((await call(path)).status, path).toBe(404)
  expect((await call('/font/inter', {}, 'POST')).status).toBe(405)
  // 字节源里没有的字体与没有接字体源的实例：一律 404，页面按系统字体回退
  expect((await call('/font/jetbrains-mono')).status).toBe(404)
  const bare = display()
  const plain = bare.issue().grant
  expect((await bare.handle(new Request(`${HTML_RENDER_SCHEME}://${plain.token}/font/inter`))).status).toBe(404)
  // grant 失效之后字体也取不到：字体与页面同一份授权
  shown.grants.release(grant.leaseId)
  expect((await call('/font/inter', { origin: 'null' })).status).toBe(403)
})

it('协议只提供本 grant 的页面与登记图片：策略写在响应头，其余一律拒绝', async () => {
  const { handle, issue } = display()
  const { grant, url } = issue()
  const page = await fetch(handle, `${url}#cogent-theme=x`)
  expect(page.status).toBe(200)
  expect(page.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
  expect(page.headers.get('Content-Security-Policy')).toBe(htmlRenderPageCsp(grant.origin))
  expect(page.headers.get('Cache-Control')).toBe('no-store')
  expect(page.headers.get('X-Content-Type-Options')).toBe('nosniff')
  expect(page.headers.get('Referrer-Policy')).toBe('no-referrer')
  expect(await page.text()).toBe(grant.html)
  const head = await fetch(handle, url, { method: 'HEAD' })
  expect([head.status, head.headers.get('Content-Security-Policy'), await head.text()]).toEqual([200, htmlRenderPageCsp(grant.origin), ''])
  const image = await fetch(handle, htmlRenderImageUrl(grant, 0))
  expect([image.status, image.headers.get('Content-Type'), image.headers.get('Content-Security-Policy'), Buffer.from(await image.arrayBuffer()).toString('base64')]).toEqual([200, 'image/png', htmlRenderAssetCsp(), PNG])
  // 越界序号、未登记的路径、别的 HTTP 方法
  expect((await fetch(handle, htmlRenderImageUrl(grant, 1))).status).toBe(404)
  expect((await fetch(handle, htmlRenderImageUrl(grant, 999999))).status).toBe(404)
  expect((await fetch(handle, `${url.slice(0, -'page.html'.length)}image/1234567`)).status).toBe(404)
  expect((await fetch(handle, `${url.slice(0, -'page.html'.length)}font/1`)).status).toBe(404)
  expect((await fetch(handle, `${url}/extra`)).status).toBe(404)
  expect((await fetch(handle, url, { method: 'POST', body: 'x' })).status).toBe(405)
  expect((await fetch(handle, url, { method: 'DELETE' })).status).toBe(405)
  // 未知、形状不对、已释放的 grant 一律 403
  expect((await fetch(handle, `${HTML_RENDER_SCHEME}://${'0'.repeat(48)}/page.html`)).status).toBe(403)
  expect((await fetch(handle, `${HTML_RENDER_SCHEME}://nope/page.html`)).status).toBe(403)
  const second = issue()
  expect((await fetch(handle, second.url)).status).toBe(200)
  expect((await fetch(handle, url)).status).toBe(200)
  expect((await fetch(handle, `${HTML_RENDER_SCHEME}://${'f'.repeat(48)}/image/0`)).status).toBe(403)
})

it('授权随 Host 代次与窗口文档代次失效；失效的请求顺手摘掉授权，不占页面字节', async () => {
  const { shown, state, handle, issue } = display()
  const { url } = issue()
  expect(shown.allows(url)).toBe(true)
  state.alive = false
  expect(shown.allows(url)).toBe(false)
  expect((await fetch(handle, url)).status).toBe(403)
  state.alive = true
  // 摘掉的授权不会因为文档又"活过来"而恢复
  expect((await fetch(handle, url)).status).toBe(403)
  expect(shown.grants.size).toBe(0)
  const next = issue()
  state.generation = 4
  expect(shown.allows(next.url)).toBe(false)
  expect((await fetch(handle, next.url)).status).toBe(403)
  state.generation = 3
  expect(shown.grants.size).toBe(0)
  const last = issue()
  expect(shown.hostDisconnected().map((grant) => grant.token)).toEqual([last.grant.token])
  expect(shown.allows(last.url)).toBe(false)
  shown.dispose()
  expect(shown.grants.size).toBe(0)
})

it('子 frame 的导航规则：首次装载与重载自己的 grant 可以，换成别的文档不行', () => {
  const { shown, issue } = display()
  const { url } = issue()
  const other = issue()
  expect(shown.navigationAllowed({ url, frameUrl: undefined }, 1)).toBe(true)
  expect(shown.navigationAllowed({ url, frameUrl: '' }, 1)).toBe(true)
  expect(shown.navigationAllowed({ url, frameUrl: 'about:blank' }, 1)).toBe(true)
  expect(shown.navigationAllowed({ url, frameUrl: 'about:srcdoc' }, 1)).toBe(true)
  expect(shown.navigationAllowed({ url, frameUrl: url }, 1)).toBe(true)
  expect(shown.navigationAllowed({ url, frameUrl: `${url}#section` }, 1)).toBe(true)
  // 另一个仍然有效的 grant、未知 grant、外部地址：都不行
  expect(shown.allows(other.url)).toBe(true)
  expect(shown.navigationAllowed({ url: other.url, frameUrl: url }, 1)).toBe(false)
  expect(shown.navigationAllowed({ url: `${HTML_RENDER_SCHEME}://${'0'.repeat(48)}/page.html`, frameUrl: url }, 1)).toBe(false)
  // 同一 grant 下的受控资源、带查询串或路径多一截的地址也不能当文档装进 frame
  const base = url.slice(0, -'page.html'.length)
  for (const target of ['https://evil.test/', 'file:///C:/Windows/win.ini', 'about:blank', 'data:text/html,x', 'javascript:1', `${base}image/0`, `${url}?from=self`, `${base}page.html/`]) {
    expect(shown.navigationAllowed({ url: target, frameUrl: url }, 1), target).toBe(false)
  }
  // 外部网页里的 frame 想装进 grant 页面也不行：守卫不认它发起过
  expect(shown.navigationAllowed({ url, frameUrl: 'https://evil.test/' }, 1)).toBe(false)
})
