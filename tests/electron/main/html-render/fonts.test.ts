/** 受控字体的字节来源与字体目录解析：只认有限清单，读不到的不拿别的文件顶替。 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HtmlRenderFonts } from '../../../../src/electron/main/html-render/fonts'
import { resolveRendererFontDirs } from '../../../../src/electron/main/app-paths'

const roots: string[] = []
const makeDir = async (): Promise<string> => { const dir = await mkdtemp(join(tmpdir(), 'cogent-html-fonts-')); roots.push(dir); return dir }
const put = (dir: string, name: string, text: string): Promise<void> => writeFile(join(dir, name), text, 'utf8')
/** 五个字体的源文件名与构建产物名（Vite 的 8 位哈希）。 */
const SOURCE_FILES = ['InterVariable.woff2', 'HarmonyOS_Sans_SC_Regular.ttf', 'HarmonyOS_Sans_SC_Medium.ttf', 'HarmonyOS_Sans_SC_Bold.ttf', 'JetBrainsMonoVariable.ttf']
const BUILT_FILES = ['InterVariable-DiVDrmQJ.woff2', 'HarmonyOS_Sans_SC_Regular-DdsgBYS9.ttf', 'HarmonyOS_Sans_SC_Medium-C0JYcCxp.ttf', 'HarmonyOS_Sans_SC_Bold-DTtO5jJ5.ttf', 'JetBrainsMonoVariable-DgTxpPXt.ttf']
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

it('字体目录候选：打包态只有应用根目录下的渲染层构建产物（主进程代码在 app.asar.unpacked 里，不能从它往上找）；开发态先看源字体目录', () => {
  // 打包后的真实布局：main 在 app.asar.unpacked/out/main，渲染层产物在 app.asar/out/renderer/assets（没有 fonts 子目录）
  const packaged = { mainDir: join('app', 'resources', 'app.asar.unpacked', 'out', 'main'), appPath: join('app', 'resources', 'app.asar') }
  expect(resolveRendererFontDirs({ ...packaged, isPackaged: true })).toEqual([join('app', 'resources', 'app.asar', 'out', 'renderer', 'assets')])
  const dev = { mainDir: join('app', 'out', 'main'), appPath: join('app') }
  expect(resolveRendererFontDirs({ ...dev, isPackaged: false })).toEqual([join('app', 'src', 'renderer', 'src', 'assets', 'fonts'), join('app', 'out', 'renderer', 'assets')])
})

it('清单外的 id 不碰磁盘；源文件名与带构建哈希的产物名都认，按目录优先级找', async () => {
  const empty = await makeDir(), source = await makeDir(), built = await makeDir()
  for (const name of SOURCE_FILES) await put(source, name, `source:${name}`)
  for (const name of BUILT_FILES) await put(built, name, `built:${name}`)
  const fonts = new HtmlRenderFonts([empty, built])
  expect(await fonts.get('not-a-font')).toBeUndefined()
  expect(await fonts.get('../InterVariable.woff2')).toBeUndefined()
  expect(await fonts.get('INTER')).toBeUndefined()
  expect(console.warn).not.toHaveBeenCalled()
  const inter = await fonts.get('inter')
  expect(inter?.bytes.toString()).toBe('built:InterVariable-DiVDrmQJ.woff2')
  expect(inter?.mime).toBe('font/woff2')
  expect(Object.isFrozen(inter)).toBe(true)
  expect((await fonts.get('harmonyos-sans-sc-700'))?.bytes.toString()).toBe('built:HarmonyOS_Sans_SC_Bold-DTtO5jJ5.ttf')
  expect((await fonts.get('harmonyos-sans-sc-700'))?.mime).toBe('font/ttf')
  // 源目录排在前面时用源文件
  const dev = new HtmlRenderFonts([source, built])
  for (const [index, id] of ['inter', 'harmonyos-sans-sc-400', 'harmonyos-sans-sc-500', 'harmonyos-sans-sc-700', 'jetbrains-mono'].entries()) {
    expect((await dev.get(id))?.bytes.toString(), id).toBe(`source:${SOURCE_FILES[index]}`)
  }
  // 形似产物名但对不上清单的文件不顶替：另一个哈希长度或别的字体
  const odd = await makeDir()
  await put(odd, 'InterVariable-short.woff2', 'odd')
  await put(odd, 'SomeOtherFont-AbCd1234.ttf', 'odd')
  expect(await new HtmlRenderFonts([odd]).get('inter')).toBeUndefined()
})

it('字节读进内存后不再碰磁盘；同一字体的并发首读只读一次；读不到的记下结果且只告警一次', async () => {
  const dir = await makeDir()
  for (const name of SOURCE_FILES) await put(dir, name, `source:${name}`)
  const fonts = new HtmlRenderFonts([dir])
  // 并发首读共用一次结果
  const [first, second] = await Promise.all([fonts.get('jetbrains-mono'), fonts.get('jetbrains-mono')])
  expect(first).toBe(second)
  // 读过之后文件没了也照样拿得到：字节在内存里
  await rm(join(dir, 'JetBrainsMonoVariable.ttf'))
  expect((await fonts.get('jetbrains-mono'))?.bytes.toString()).toBe('source:JetBrainsMonoVariable.ttf')
  // 目录里没有的字体：undefined，告警一次，之后再问也不重新找
  const partial = await makeDir()
  await put(partial, 'InterVariable.woff2', 'x')
  const sparse = new HtmlRenderFonts([partial, join(dir, 'no-such-dir')])
  expect((await sparse.get('inter'))?.bytes.toString()).toBe('x')
  expect(await sparse.get('harmonyos-sans-sc-400')).toBeUndefined()
  expect(await sparse.get('harmonyos-sans-sc-400')).toBeUndefined()
  const warnings = vi.mocked(console.warn).mock.calls.map((call) => String(call[0]))
  expect(warnings.filter((text) => text.includes('harmonyos-sans-sc-400 不在渲染端字体目录里'))).toHaveLength(1)
})
