/** 页面准备：视口单位与根节点满高的拒绝、图表库与本地图片的内联、预览列出而发布致命的依赖问题。 */
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { HTML_RENDER_LIMITS } from '../../../../src/protocol'
import type { HtmlRenderLibraryCatalog } from '../../../../src/host/runtime/html-render/libraries'
import { decodeHtmlSourceFile, prepareHtmlPage, resolveLiteralPath } from '../../../../src/host/runtime/html-render/prepare'

const LIBRARY = 'https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js'
const catalog = {
  resolve: (url: string) => url === LIBRARY ? { name: 'echarts', version: '6.1.0', urls: [LIBRARY], script: 'window.echarts = { version: "6.1.0" };', bridges: [{ script: '/* theme bridge */', usage: '随包主题' }] } : undefined
} as unknown as HtmlRenderLibraryCatalog
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const signal = (): AbortSignal => new AbortController().signal
const prepare = (source: string, mode: 'preview' | 'render', readImage: (path: string) => Promise<Uint8Array> = () => Promise.resolve(PNG)) =>
  prepareHtmlPage({ source, base: join(tmpdir(), 'pages'), libraries: catalog, mode, readImage, signal: signal() })
const page = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`

afterEach(() => { (HTML_RENDER_LIMITS as { pageBytes: number }).pageBytes = 16 * 1024 ** 2 })

it('文件模式只收 UTF-8、无二进制内容、以 doctype 或 <html 开头且不超过上限的页面', () => {
  expect(decodeHtmlSourceFile(Buffer.from('\n<!doctype html><html></html>'))).toBe('\n<!doctype html><html></html>')
  expect(decodeHtmlSourceFile(Buffer.from(' <HTML lang="zh"><body></body>'))).toContain('<HTML')
  expect(() => decodeHtmlSourceFile(Buffer.from([0x3c, 0x64, 0x69, 0x76, 0x3e, 0xff, 0xfe]))).toThrow('不是有效的 UTF-8')
  expect(() => decodeHtmlSourceFile(Buffer.from('<html>\0</html>'))).toThrow('含二进制内容')
  // 改了扩展名的文件、JSON 与片段都不当页面渲染
  for (const text of ['<div>x</div>', '{"a":1}', '<htmlx><body></body></htmlx>', 'text']) expect(() => decodeHtmlSourceFile(Buffer.from(text)), text).toThrow('须以 <!doctype html> 或 <html 开头')
  const limit = HTML_RENDER_LIMITS.sourceBytes
  expect(() => decodeHtmlSourceFile(Buffer.alloc(limit + 1, 0x20))).toThrow(`HTML 文件超过 ${limit / 1024 / 1024} MiB 上限`)
})

it('模型给的是字面路径：相对路径基于 base，~ 展开；网络共享、设备命名空间与超长路径在读取前就拒绝', () => {
  expect(resolveLiteralPath('a/b.html', join(tmpdir(), 'x'))).toBe(join(tmpdir(), 'x', 'a', 'b.html'))
  expect(resolveLiteralPath('~', tmpdir())).toBe(homedir())
  expect(resolveLiteralPath('~/a.png', tmpdir())).toBe(join(homedir(), 'a.png'))
  expect(() => resolveLiteralPath('\\\\server\\share\\a.png', tmpdir())).toThrow('不允许网络共享')
  expect(() => resolveLiteralPath('//server/share/a.png', tmpdir())).toThrow('不允许网络共享')
  expect(() => resolveLiteralPath('', tmpdir())).toThrow('路径为空或过长')
  expect(() => resolveLiteralPath('a'.repeat(32769), tmpdir())).toThrow('路径为空或过长')
})

it('随包图表库的 script 元素整体换成内联脚本，本地图片换成 data URI 并带上登记序号', async () => {
  const source = page(`<h3>季度销量</h3><img src="./a.png" alt="a"><script src="${LIBRARY}"></script><img src="pics/b.svg#icon"><style>body{background:url(./c.png)}</style>`)
  const read = (path: string) => Promise.resolve(path.endsWith('.svg') ? Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') : PNG)
  const result = await prepareHtmlPage({ source, base: join(tmpdir(), 'site'), libraries: catalog, mode: 'render', readImage: read, signal: signal() })
  expect(result.issues).toEqual([])
  expect(result.html).not.toContain(LIBRARY)
  // 库在前、随包桥接脚本紧随其后，各自成一个内联 script 元素
  expect(result.html).toContain('<script>window.echarts = { version: "6.1.0" };</script><script>/* theme bridge */</script>')
  expect(result.html).toContain(`<img data-cogent-image="0" src="data:image/png;base64,${PNG.toString('base64')}" alt="a">`)
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
  expect(result.html).toContain(`<img data-cogent-image="1" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}#icon">`)
  expect(result.html).toContain(`background:url(data:image/png;base64,${PNG.toString('base64')})`)
  // 登记表按读到的文件顺序：样式里的背景图也内嵌并登记，但它不是 <img>，没有放大序号
  expect(result.images).toEqual([{ mime: 'image/png', bytes: PNG.byteLength }, { mime: 'image/svg+xml', bytes: Buffer.byteLength(svg) }, { mime: 'image/png', bytes: PNG.byteLength }])
  expect(result.html).not.toContain('data-cogent-image="2"')
  expect(result.bytes).toBe(Buffer.byteLength(result.html))
  expect(result.sha256).toBe(createHash('sha256').update(result.html).digest('hex'))
  // 替换自后向前进行：先出现的图片与靠后的库各自落在自己的位置上，互不错位
  expect(result.html.indexOf('data-cogent-image="0"')).toBeLessThan(result.html.indexOf('window.echarts'))
  expect(result.html.indexOf('data-cogent-image="1"')).toBeGreaterThan(result.html.indexOf('window.echarts'))
  // charset 必须在预扫窗口内，主题与 bootstrap 在页面自己的样式之前
  expect(result.html.slice(0, 1024)).toContain('<meta charset="utf-8">')
  expect(result.html.indexOf('id="cogent-theme"')).toBeLessThan(result.html.indexOf('<title>'))
})

it('预览把缺失的图片与不支持的依赖列成问题继续出图；发布时同样的问题致命并带可修改的原因', async () => {
  const source = page(`<img src="./missing.png"><script src="https://cdn.example.com/other.js"></script><script src="./app.js"></script><link rel="stylesheet" href="style.css"><iframe src="a.png"></iframe>`)
  const preview = await prepare(source, 'preview', () => Promise.reject(new Error('文件不在已授权工作区、目录或真实消息引用中')))
  expect(preview.issues).toEqual([
    '外部脚本 https://cdn.example.com/other.js：请内联脚本，或改用随包图表库',
    '相邻脚本 ./app.js：请内联脚本',
    '样式表 style.css：请改用 data URI，或去掉这项引用',
    '嵌入文档或媒体 a.png：请改用 data URI，或去掉这项引用',
    '图片 ./missing.png：文件不在已授权工作区、目录或真实消息引用中'
  ])
  expect(preview.html).toContain('<img src="./missing.png">')
  await expect(prepare(source, 'render')).rejects.toThrow('页面依赖了首发不支持的资源（不联网、不读相邻文件），未发布：\n- 外部脚本 https://cdn.example.com/other.js：请内联脚本，或改用随包图表库\n- 相邻脚本 ./app.js：请内联脚本')
  await expect(prepare(page('<img src="./missing.png">'), 'render', () => Promise.reject(new Error('文件不在已授权工作区、目录或真实消息引用中')))).rejects.toThrow('图片 ./missing.png：文件不在已授权工作区、目录或真实消息引用中，未发布')
})

it('读不出图片字节时预览列出原因，发布失败；同一文件只报一次', async () => {
  const source = page('<img src="./a.png"><img src="./a.png"><img src="./b.png">')
  const preview = await prepare(source, 'preview', (path) => path.endsWith('b.png') ? Promise.reject(new Error('不是可识别的图片字节')) : Promise.resolve(PNG))
  expect(preview.issues).toEqual(['图片 ./b.png：不是可识别的图片字节'])
  expect(preview.html.match(/data-cogent-image="0"/g)).toHaveLength(2)
  await expect(prepare(page('<img src="./a.png">'), 'render', () => Promise.resolve(Buffer.from('not an image')))).rejects.toThrow(/^图片 \.\/a\.png：不是可识别的图片字节（支持 [^）]+），未发布$/)
})

it('依赖视口高度的单位与根节点满高是布局反馈环：预览与发布都拒绝，样式、属性与脚本拼出的样式都算', async () => {
  for (const source of [
    page('<style>.a{height:100vh}</style>'), page('<div style="height: 50dvh">x</div>'), page(`<script>document.body.innerHTML = "<p style='min-height:calc(10px + 2svh)'>x</p>"</script>`),
    page('<style>html{height:100%}</style>'), page('<style>@media (max-width: 600px){body{block-size: 100.0%}}</style>'), page('<body2></body2>').replace('<body>', '<body style="height:100%">')
  ]) {
    await expect(prepare(source, 'preview'), source).rejects.toThrow()
    await expect(prepare(source, 'render'), source).rejects.toThrow()
  }
  await expect(prepare(page('<style>.a{height:100vh}</style>'), 'render')).rejects.toThrow('页面使用了依赖视口高度的单位 100vh：请改成固定像素高度，或让内容自然撑开，未发布')
  await expect(prepare(page('<style>body{height:100%}</style>'), 'render')).rejects.toThrow('页面的 body{height:100%} 依赖容器高度：请去掉根节点的 100% 高度，让内容自然撑开，未发布')
  // 与视口高度无关的不受影响
  expect((await prepare(page('<style>.a{width:100vw;height:100px}.b{height:50vmin}</style>'), 'render')).issues).toEqual([])
})

it('内联库与图片后超过成品页上限的不发布；预览不带"未发布"后缀', async () => {
  ;(HTML_RENDER_LIMITS as { pageBytes: number }).pageBytes = 1200
  await expect(prepare(page(`<script src="${LIBRARY}"></script>`), 'render')).rejects.toThrow(/MiB 上限：请压缩图片或精简页面，未发布$/)
  await expect(prepare(page(`<script src="${LIBRARY}"></script>`), 'preview')).rejects.toThrow('内联图表库与图片后页面达到')
})

it('调用已取消时不再读写', async () => {
  const controller = new AbortController()
  controller.abort(new Error('用户取消了本次调用'))
  await expect(prepareHtmlPage({ source: page('<p>x</p>'), base: tmpdir(), libraries: catalog, mode: 'render', readImage: () => Promise.resolve(PNG), signal: controller.signal })).rejects.toThrow('用户取消了本次调用')
})
