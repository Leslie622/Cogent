/**
 * 页面准备（对话内 HTML 可视化）：模型给的源页面 → 冻结的自包含成品字节。
 *
 * 顺序固定（方案 §6.1）：视口单位检查与 bootstrap 注入只跑模型给的源页面，图表库与图片内联在其后，
 * 扫描不经过库与图片字节。预览、展示与另存用的都是这一份字节，快照因此不随应用升级或源文件变化。
 * 这里的扫描只识别资源与约束布局，不是安全净化器——安全来自响应头 CSP 与 sandbox。
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { HTML_RENDER_LIMITS } from '../../../protocol'
import { injectHtmlRenderBootstrap } from '../../../shared/html-render/bootstrap'
import { analyzePageResources, literalFilePath } from '../../../shared/html-render/resources'
import { findRootFullHeight, findViewportHeightUnit } from '../../../shared/html-render/viewport-units'
import { assertLocalPath } from '../../../node/local-path'
import { imageDataUri, readHtmlImage } from './image'
import type { HtmlRenderLibraryCatalog } from './libraries'

export interface PreparedHtmlPage {
  html: string
  /** 成品的 UTF-8 字节数 */
  bytes: number
  /** 成品字节的 SHA-256 */
  sha256: string
  /** 内嵌图片登记表：页内 `data-cogent-image` 的序号就是这里的下标 */
  images: Array<{ mime: string; bytes: number }>
  /** 预览时列出、发布时致命的问题（缺失或被拒的图片、首发不支持的依赖） */
  issues: string[]
}

const DOCUMENT_START = /^\s*(?:<!doctype\s+html|<html(?=[\s/>]))/i
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** 文件模式的页面：限 UTF-8、须以 doctype 或 `<html` 开头（同 T3 `HtmlRender.ts:50、618`），改过扩展名的文件不当页面渲染。 */
export function decodeHtmlSourceFile(bytes: Uint8Array): string {
  if (bytes.byteLength > HTML_RENDER_LIMITS.sourceBytes) throw new Error(`HTML 文件超过 ${HTML_RENDER_LIMITS.sourceBytes / 1024 / 1024} MiB 上限，请拆分或精简`)
  let html: string
  try { html = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new Error('HTML 文件不是有效的 UTF-8 文本') }
  if (html.includes('\0')) throw new Error('文件含二进制内容，不是 HTML 页面')
  if (!DOCUMENT_START.test(html)) throw new Error('HTML 文件须以 <!doctype html> 或 <html 开头')
  return html
}

/** 模型给的路径是字面路径：`~` 展开，相对路径基于 base（文件模式的页面目录，内联模式的当轮 cwd）；不做 Markdown URI 解析。 */
export function resolveLiteralPath(raw: string, base: string): string {
  const api = process.platform === 'win32' ? win32 : posix
  if (raw.length === 0 || raw.length > 32768) throw new Error('路径为空或过长')
  let path = raw
  if (path === '~') path = homedir()
  else if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) path = api.join(homedir(), path.slice(2))
  const absolute = api.resolve(base, path)
  assertLocalPath(absolute)
  return absolute
}

interface Edit { at: number; end: number; text: string }
interface Embedded { mime: string; dataUri: string; index: number }

/**
 * 源页面 → 自包含成品。mode=preview 时读不到的图片与不支持的依赖留在 issues 里继续出图；
 * mode=render 时任一问题都抛出可修改的原因（正式发布不交付破图）。
 */
export async function prepareHtmlPage(options: {
  source: string
  base: string
  libraries: Pick<HtmlRenderLibraryCatalog, 'resolve'>
  mode: 'preview' | 'render'
  /** 按当轮来源授权读取并核验一个本地图片；拒绝或缺失时抛错 */
  readImage: (path: string) => Promise<Uint8Array>
  signal: AbortSignal
}): Promise<PreparedHtmlPage> {
  const { source, mode, signal } = options
  const fail = (problem: string): Error => new Error(mode === 'render' ? `${problem}，未发布` : problem)
  signal.throwIfAborted()

  // 依赖视口高度的单位与根节点满高是布局约束：可视化块的高度跟着页面走，页面再跟着块走就是反馈环
  const unit = findViewportHeightUnit(source)
  if (unit !== undefined) throw fail(`页面使用了依赖视口高度的单位 ${unit}：请改成固定像素高度，或让内容自然撑开`)
  const root = findRootFullHeight(source)
  if (root !== undefined) throw fail(`页面的 ${root} 依赖容器高度：请去掉根节点的 100% 高度，让内容自然撑开`)

  const injected = injectHtmlRenderBootstrap(source)
  const resources = analyzePageResources(injected, (url) => options.libraries.resolve(url) !== undefined)
  const issues: string[] = []
  if (resources.unsupported.length > 0) {
    if (mode === 'render') throw new Error(`页面依赖了首发不支持的资源（不联网、不读相邻文件），未发布：\n- ${resources.unsupported.join('\n- ')}`)
    issues.push(...resources.unsupported)
  }

  const edits: Edit[] = []
  const images: PreparedHtmlPage['images'] = []
  const embedded = new Map<string, Embedded | undefined>()
  const reported = new Set<string>()
  for (const image of resources.images) {
    signal.throwIfAborted()
    let path: string
    try { path = resolveLiteralPath(literalFilePath(image.path), options.base) }
    catch (error) {
      if (mode === 'render') throw fail(`图片 ${image.path}：${message(error)}`)
      if (!reported.has(image.path)) { reported.add(image.path); issues.push(`图片 ${image.path}：${message(error)}`) }
      continue
    }
    if (!embedded.has(path)) {
      try {
        const bytes = await options.readImage(path)
        const { mime } = readHtmlImage(bytes)
        const entry: Embedded = { mime, dataUri: imageDataUri(mime, bytes), index: images.length }
        images.push({ mime, bytes: bytes.byteLength })
        embedded.set(path, entry)
      } catch (error) {
        embedded.set(path, undefined)
        const reason = `图片 ${image.path}：${message(error)}`
        if (mode === 'render') throw fail(reason)
        if (!reported.has(image.path)) { reported.add(image.path); issues.push(reason) }
      }
    }
    const entry = embedded.get(path)
    if (entry === undefined) continue
    edits.push({ at: image.start, end: image.end, text: entry.dataUri })
    if (image.imgAttributeAt !== undefined) edits.push({ at: image.imgAttributeAt, end: image.imgAttributeAt, text: ` data-cogent-image="${entry.index}"` })
  }
  for (const library of resources.libraries) {
    const found = options.libraries.resolve(library.url)!
    // 库在前、桥接脚本紧随其后：桥接要用的全局（如页面主题桥）在 bootstrap 里，更早就位
    const scripts = [found.script, ...found.bridges.map((bridge) => bridge.script)]
    edits.push({ at: library.start, end: library.end, text: scripts.map((script) => `<script>${script}</script>`).join('') })
  }
  // 自后向前替换：前面的偏移不受影响
  edits.sort((left, right) => right.at - left.at || right.end - left.end)
  let html = injected
  for (const edit of edits) html = html.slice(0, edit.at) + edit.text + html.slice(edit.end)
  signal.throwIfAborted()

  const bytes = Buffer.byteLength(html, 'utf8')
  if (bytes > HTML_RENDER_LIMITS.pageBytes) throw fail(`内联图表库与图片后页面达到 ${(bytes / 1024 / 1024).toFixed(1)} MiB，超过 ${HTML_RENDER_LIMITS.pageBytes / 1024 / 1024} MiB 上限：请压缩图片或精简页面`)
  return { html, bytes, sha256: createHash('sha256').update(html, 'utf8').digest('hex'), images, issues }
}
