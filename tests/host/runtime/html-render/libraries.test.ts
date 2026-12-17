/** 随包图表库清单：只把按摘要核验过的库字节内联进页面；清单外、摘要不符或会截断脚本的库不可用；桥接脚本同样核验。 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { HtmlRenderLibraryCatalog, loadHtmlRenderLibraryCatalog } from '../../../../src/host/runtime/html-render/libraries'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const CDN = 'https://cdn.jsdelivr.net/npm/demo-charts@1.2.3/dist/demo.min.js'
const MIRROR = 'https://unpkg.com/demo-charts@1.2.3/dist/demo.min.js'

async function fixture(files: Record<string, string>, manifest: unknown = undefined) {
  const root = await mkdtemp(join(tmpdir(), 'cogent-html-libraries-')); roots.push(root)
  await mkdir(join(root, 'lib'))
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, 'lib', name), text)
  await writeFile(join(root, 'lib', 'manifest.json'), JSON.stringify(manifest ?? {
    version: 1,
    libraries: [{ name: 'demo-charts', version: '1.2.3', file: 'demo.min.js', bytes: Buffer.byteLength(files['demo.min.js'] ?? ''), sha256: sha(files['demo.min.js'] ?? ''), license: 'MIT', urls: [CDN, MIRROR] }]
  }))
  return join(root, 'lib')
}
const entry = (script: string, extra: Record<string, unknown> = {}) => ({ name: 'demo-charts', version: '1.2.3', file: 'demo.min.js', bytes: Buffer.byteLength(script), sha256: sha(script), license: 'MIT', urls: [CDN], ...extra })

it('装载后按清单里的每个地址解析到同一份核验过的字节', async () => {
  const script = '/* demo library */\nwindow.demoCharts = { version: "1.2.3" };'
  const catalog = await loadHtmlRenderLibraryCatalog(await fixture({ 'demo.min.js': script }))
  expect(catalog.problems).toEqual([])
  expect(catalog.libraries).toHaveLength(1)
  expect(catalog.resolve(CDN)?.script).toBe(script)
  expect(catalog.resolve(MIRROR)).toBe(catalog.resolve(CDN))
  // 清单外的地址一律没有：不解析重定向、不补全版本、不认协议变体
  for (const url of ['https://cdn.jsdelivr.net/npm/demo-charts@1/dist/demo.min.js', 'http://cdn.jsdelivr.net/npm/demo-charts@1.2.3/dist/demo.min.js', 'https://cdn.jsdelivr.net/npm/demo-charts@1.2.3/dist/demo.js', './demo.min.js']) expect(catalog.resolve(url)).toBeUndefined()
  expect(catalog.describe()).toBe(`demo-charts 1.2.3：<script src="${CDN}"></script>`)
})

it('字节数、摘要不符或字节会截断内联脚本的库不可用，原因进 problems；别的库不受影响', async () => {
  const good = 'window.a = 1;'
  const root = await fixture({ 'demo.min.js': good }, {
    version: 1,
    libraries: [
      entry(good, { name: 'good-lib' }),
      entry('window.b = 1;', { name: 'bad-bytes', file: 'bad-bytes.js', bytes: 99 }),
      entry('window.c = 1;', { name: 'bad-sha', file: 'bad-sha.js', sha256: 'a'.repeat(64) }),
      entry('window.d = "</script><script>window.evil = 1</script>";', { name: 'closes-script', file: 'closes.js' }),
      entry('window.f = 1; <!-- comment', { name: 'opens-comment', file: 'comment.js' }),
      entry('window.g = 1;', { name: 'missing-file', file: 'not-there.js' })
    ]
  })
  await writeFile(join(root, 'bad-bytes.js'), 'window.b = 1;')
  await writeFile(join(root, 'bad-sha.js'), 'window.c = 1;')
  await writeFile(join(root, 'closes.js'), 'window.d = "</script><script>window.evil = 1</script>";')
  await writeFile(join(root, 'comment.js'), 'window.f = 1; <!-- comment')
  const catalog = await loadHtmlRenderLibraryCatalog(root)
  expect(catalog.libraries.map((library) => library.name)).toEqual(['good-lib'])
  expect(catalog.problems).toHaveLength(5)
  expect(catalog.problems[0]).toContain('bad-bytes@1.2.3 不可用：库文件字节数与清单不符')
  expect(catalog.problems[1]).toContain('bad-sha@1.2.3 不可用：库文件摘要与清单不符')
  expect(catalog.problems[2]).toContain('不能内联')
  expect(catalog.problems[3]).toContain('不能内联')
  expect(catalog.problems[4]).toContain('missing-file@1.2.3 不可用')
})

it('库可以带随包桥接脚本：同样按字节数与摘要核验，用法进工具说明；桥接坏了只报它自己，库照常可用', async () => {
  const script = 'window.demoCharts = { version: "1.2.3" };'
  const theme = 'window.demoCharts.registerTheme("cogent", {});'
  const closing = 'window.x = "</script>";'
  const root = await fixture({ 'demo.min.js': script, 'theme.js': theme, 'broken.js': closing, 'wrong.js': 'window.y = 1;' }, {
    version: 1,
    libraries: [entry(script, { bridges: [
      { file: 'theme.js', bytes: Buffer.byteLength(theme), sha256: sha(theme), usage: '随包主题 cogent：demoCharts.init(el, "cogent")。' },
      { file: 'broken.js', bytes: Buffer.byteLength(closing), sha256: sha(closing), usage: '坏桥接' },
      { file: 'wrong.js', bytes: 99, sha256: sha('window.y = 1;'), usage: '字节数不符' }
    ] })]
  })
  const catalog = await loadHtmlRenderLibraryCatalog(root)
  expect(catalog.libraries).toHaveLength(1)
  expect(catalog.libraries[0].bridges).toEqual([{ script: theme, usage: '随包主题 cogent：demoCharts.init(el, "cogent")。' }])
  expect(catalog.problems).toEqual([
    '图表库 demo-charts@1.2.3 的桥接 broken.js 不可用：桥接文件含 </script 或 <!--，不能内联',
    '图表库 demo-charts@1.2.3 的桥接 wrong.js 不可用：桥接文件字节数与清单不符（13 ≠ 99）'
  ])
  expect(catalog.describe()).toBe(`demo-charts 1.2.3：<script src="${CDN}"></script>\n  随包主题 cogent：demoCharts.init(el, "cogent")。`)
})

it('清单文件名取不到目录之外的字节；清单缺失、损坏或库名重复时整体报告不可用', async () => {
  const script = 'window.a = 1;'
  const escaped = await fixture({ 'demo.min.js': script }, { version: 1, libraries: [entry(script, { bridges: [{ file: '../demo.min.js', bytes: 1, sha256: 'a'.repeat(64), usage: '越界' }] })] })
  expect((await loadHtmlRenderLibraryCatalog(escaped)).problems[0]).toContain('随包图表库清单不可用')
  expect((await loadHtmlRenderLibraryCatalog(await fixture({ 'demo.min.js': script }, { version: 1, libraries: [entry(script, { file: '../demo.min.js' })] }))).libraries).toEqual([])
  expect((await loadHtmlRenderLibraryCatalog(await fixture({ 'demo.min.js': script }, { version: 1, libraries: [entry(script, { file: 'C:\\demo.min.js' })] }))).libraries).toEqual([])
  const duplicated = await fixture({ 'demo.min.js': script }, { version: 1, libraries: [entry(script), entry(script)] })
  const catalog = await loadHtmlRenderLibraryCatalog(duplicated)
  expect(catalog.libraries).toHaveLength(1)
  expect(catalog.problems).toEqual(['图表库 demo-charts@1.2.3 不可用：清单里库名重复'])
  const broken = await fixture({ 'demo.min.js': script }, { version: 2, libraries: [] })
  expect((await loadHtmlRenderLibraryCatalog(broken)).problems[0]).toContain('随包图表库清单不可用')
})

it('目录未传入时没有任何库，但说明里带上原因；空目录与它同形', async () => {
  const catalog = await loadHtmlRenderLibraryCatalog(undefined)
  expect(catalog.libraries).toEqual([])
  expect(catalog.problems).toEqual(['未提供随包图表库目录'])
  expect(HtmlRenderLibraryCatalog.empty.libraries).toEqual([])
  expect(HtmlRenderLibraryCatalog.empty.resolve(CDN)).toBeUndefined()
  expect(HtmlRenderLibraryCatalog.empty.describe()).toBe('')
})

it('随包的真清单能装载：钉版本的 echarts 与它的全部镜像地址都可用', async () => {
  const catalog = await loadHtmlRenderLibraryCatalog(resolve(import.meta.dirname, '../../../../resources/html-render'))
  expect(catalog.problems).toEqual([])
  expect(catalog.libraries.map((library) => [library.name, library.version, library.urls.length])).toEqual([['echarts', '6.1.0', 7]])
  for (const url of catalog.libraries[0].urls) expect(catalog.resolve(url)).toBe(catalog.libraries[0])
  const script = catalog.libraries[0].script
  expect(script.length).toBeGreaterThan(1_000_000)
  expect(script).not.toMatch(/<\/script|<!--/)
  // 随包的主题桥跟着库走：登记主题 cogent 与页面入口 initCogent，用法进工具说明
  const [bridge] = catalog.libraries[0].bridges
  expect(bridge.script).toContain("registerTheme('cogent'")
  expect(bridge.script).toContain('echarts.initCogent = function')
  expect(bridge.script).not.toMatch(/<\/script|<!--/)
  expect(bridge.usage).toContain('echarts.initCogent(el, () => option)')
  expect(catalog.describe()).toContain(`<script src="${catalog.libraries[0].urls[0]}"></script>\n  ${bridge.usage}`)
})
