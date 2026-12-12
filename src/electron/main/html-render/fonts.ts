/**
 * 受控字体的字节来源（对话内 HTML 可视化，方案 §8.2）：应用随包的渲染端 Web 字体，经
 * `cogent-html://<grant>/font/<id>` 交给页面，预览与显示同源。
 *
 * 只认有限清单（shared/html-render/theme.ts 的 HTML_RENDER_FONTS）：源文件名或带构建哈希的产物名对得上才提供，
 * 清单外或读不到的一律没有——页面按系统字体栈回退，不拿别的文件顶替。字节读进内存后不再碰磁盘；
 * 读取异步进行，不占主进程事件循环。
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HTML_RENDER_FONT_IDS, type HtmlRenderFontId } from '../../../shared/html-render/theme'

export interface HtmlRenderFontBytes { readonly bytes: Buffer; readonly mime: string }

/** id → 源文件名、构建产物名（Vite 的 `[name]-[hash:8].[ext]`）与响应 MIME；与 styles/tokens.css 的 @font-face 逐项对应。 */
const FILES: Record<HtmlRenderFontId, { source: string; built: RegExp; mime: string }> = {
  inter: { source: 'InterVariable.woff2', built: /^InterVariable-[A-Za-z0-9_-]{8}\.woff2$/, mime: 'font/woff2' },
  'harmonyos-sans-sc-400': { source: 'HarmonyOS_Sans_SC_Regular.ttf', built: /^HarmonyOS_Sans_SC_Regular-[A-Za-z0-9_-]{8}\.ttf$/, mime: 'font/ttf' },
  'harmonyos-sans-sc-500': { source: 'HarmonyOS_Sans_SC_Medium.ttf', built: /^HarmonyOS_Sans_SC_Medium-[A-Za-z0-9_-]{8}\.ttf$/, mime: 'font/ttf' },
  'harmonyos-sans-sc-700': { source: 'HarmonyOS_Sans_SC_Bold.ttf', built: /^HarmonyOS_Sans_SC_Bold-[A-Za-z0-9_-]{8}\.ttf$/, mime: 'font/ttf' },
  'jetbrains-mono': { source: 'JetBrainsMonoVariable.ttf', built: /^JetBrainsMonoVariable-[A-Za-z0-9_-]{8}\.ttf$/, mime: 'font/ttf' }
}

export class HtmlRenderFonts {
  /** 同一字体的并发首读共用一次结果；读到与读不到都记下，缺文件不反复列目录 */
  private readonly loaded = new Map<string, Promise<HtmlRenderFontBytes | undefined>>()

  /** dirs 按优先级排列（app-paths.ts 的 rendererFontDirs）。 */
  constructor(private readonly dirs: readonly string[]) {}

  get(id: string): Promise<HtmlRenderFontBytes | undefined> {
    if (!HTML_RENDER_FONT_IDS.has(id)) return Promise.resolve(undefined)
    let loading = this.loaded.get(id)
    if (loading === undefined) {
      loading = this.load(id as HtmlRenderFontId)
      this.loaded.set(id, loading)
    }
    return loading
  }

  private async load(id: HtmlRenderFontId): Promise<HtmlRenderFontBytes | undefined> {
    const file = FILES[id]
    for (const dir of this.dirs) {
      let path: string | undefined
      try {
        const name = (await readdir(dir)).find((entry) => entry === file.source || file.built.test(entry))
        if (name === undefined) continue
        path = join(dir, name)
        const bytes = await readFile(path)
        return Object.freeze({ bytes, mime: file.mime })
      } catch (error) {
        console.warn(`[html-render] 随包字体 ${id} 读取失败${path === undefined ? '' : `（${path}）`}：`, error instanceof Error ? error.message : String(error))
      }
    }
    console.warn(`[html-render] 随包字体 ${id} 不在渲染端字体目录里，页面将按系统字体回退`)
    return undefined
  }
}
