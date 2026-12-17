/**
 * 对话内 HTML 可视化在打包态依赖的受控字体位置，对着真实构建产物核对（node 工程的单测只对着合成目录）。
 *
 * 打包后的布局与开发态不一样：主进程代码整个在 app.asar.unpacked/out/main（Host 由官方 Node 启动，读不了 asar），
 * 渲染层构建产物在 app.asar/out/renderer/assets。受控字体必须从应用根目录往下取。本机实包链路
 * （npm run test:html-render-product -- --packaged）抓到过「从主进程目录往上找、还多一层 fonts 子目录」的解析错误：
 * 开发态先看源字体目录所以没事，单测又把同一个假设写进了断言。这条回归用仓库根目录顶替应用根目录，读真实的 out/。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { resolveRendererFontDirs } from '../../src/electron/main/app-paths'
import { HtmlRenderFonts } from '../../src/electron/main/html-render/fonts'
import { HTML_RENDER_FONT_IDS } from '../../src/shared/html-render/theme'

const repo = process.cwd()
/** 与 fonts.ts 的清单同一组字体对应的源文件（src/renderer/src/assets/fonts） */
const SOURCE: Record<string, string> = {
  inter: 'InterVariable.woff2',
  'harmonyos-sans-sc-400': 'HarmonyOS_Sans_SC_Regular.ttf',
  'harmonyos-sans-sc-500': 'HarmonyOS_Sans_SC_Medium.ttf',
  'harmonyos-sans-sc-700': 'HarmonyOS_Sans_SC_Bold.ttf',
  'jetbrains-mono': 'JetBrainsMonoVariable.ttf',
}

it('打包态的受控字体目录对着真实构建产物解析：五个字体都读得到，字节与源字体同一份', async () => {
  // 仓库根目录顶替应用根目录（打包后是 resources/app.asar）；主进程目录按 app.asar.unpacked/out/main 摆，解析不得依赖它
  const dirs = resolveRendererFontDirs({ isPackaged: true, mainDir: join(repo, 'out', 'main'), appPath: repo })
  expect(dirs).toEqual([join(repo, 'out', 'renderer', 'assets')])
  const fonts = new HtmlRenderFonts(dirs)
  expect([...HTML_RENDER_FONT_IDS].sort()).toEqual(Object.keys(SOURCE).sort())
  for (const id of HTML_RENDER_FONT_IDS) {
    const got = await fonts.get(id)
    expect(got?.mime, id).toMatch(/^font\//)
    expect(got?.bytes.equals(readFileSync(join(repo, 'src', 'renderer', 'src', 'assets', 'fonts', SOURCE[id] ?? ''))), id).toBe(true)
  }
})

it('开发态两个候选目录都真实存在：源字体目录排在前面，构建产物目录排在后面', async () => {
  const dirs = resolveRendererFontDirs({ isPackaged: false, mainDir: join(repo, 'out', 'main'), appPath: repo })
  expect(dirs).toEqual([join(repo, 'src', 'renderer', 'src', 'assets', 'fonts'), join(repo, 'out', 'renderer', 'assets')])
  const fonts = new HtmlRenderFonts(dirs)
  for (const id of HTML_RENDER_FONT_IDS) {
    expect((await fonts.get(id))?.bytes.equals(readFileSync(join(repo, 'src', 'renderer', 'src', 'assets', 'fonts', SOURCE[id] ?? ''))), id).toBe(true)
  }
})

it('渲染层构建产物携带图表与受控字体的许可正文', () => {
  const output = join(repo, 'out', 'renderer', 'licenses')
  for (const [source, build] of [
    ['licenses/html-render/echarts-LICENSE.txt', 'html-render/echarts-LICENSE.txt'],
    ['licenses/html-render/echarts-NOTICE.txt', 'html-render/echarts-NOTICE.txt'],
    ['src/renderer/src/assets/fonts/LICENSE-HarmonyOS-Sans.txt', 'fonts/LICENSE-HarmonyOS-Sans.txt'],
    ['src/renderer/src/assets/fonts/LICENSE-Inter.txt', 'fonts/LICENSE-Inter.txt'],
    ['src/renderer/src/assets/fonts/OFL.txt', 'fonts/OFL.txt']
  ]) {
    expect(readFileSync(join(output, build)).equals(readFileSync(join(repo, source))), build).toBe(true)
  }
})
