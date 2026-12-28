/**
 * 资源识别（对话内 HTML 可视化）：在「已注入 bootstrap、尚未内联任何字节」的页面上一次找出
 * 本地图片引用、随包图表库脚本与首发不支持的依赖。
 *
 * 图片路径词法与「可见文字里的路径只是文字」的上下文判定移植自 T3 Code 固定提交 33035c322f3
 * `apps/server/src/htmlRender/HtmlRender.ts:256–332`（MIT，归因见 licenses/html-render/来源说明.md）；
 * Cogent 另收相对路径（相对 HTML 所在目录或当轮 cwd），并把不支持的依赖列为可修改的失败原因。
 *
 * 只跑模型给的源页面，扫描不经过库与图片字节。有界扫描只用于识别资源，不是安全净化器；
 * 动态拼接的路径推导不出来——要求模型使用可确定的引用或 data URI，浏览环境不为其补读磁盘。
 */
import { blankRawTextBodies, decodeHtmlAttribute, groupMatches, rawTextEnds, resourceScanText, startTags, tagBodyOffset, type HtmlAttribute, type HtmlTag } from './markup'

const IMAGE_EXTENSIONS = 'png|jpe?g|gif|webp|avif|svg|bmp|ico'
// 本地路径的开头：不是协议（方案名至少两个字符，单字母加冒号是盘符）、不是协议相对 //、不是 # 片段、不是反斜杠。
const LOCAL_START = String.raw`(?!(?:[a-z][a-z0-9+.-]+:|//|#|\\))`
// 引号里的路径可含空格与括号，但不跨行；url() 里的路径到空白、引号或右括号为止。SVG 片段（sprite.svg#icon）随路径保留。
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${LOCAL_START}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#(?:(?!\1)[^\r\n]){0,2048})?\1` +
    String.raw`|url\(\s*(${LOCAL_START}[^\s"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#[^\s"'\x60()]{0,2048})?\s*\)`,
  'gid'
)
const NETWORK_PATH = /^\/\/|^[\\/]{2}(?:[?.]\\)?/
const EXTENSION_ONLY = /^\.[a-z0-9]+$/i
const REMOTE = /^[a-z][a-z0-9+.-]+:|^\/\//i
const CSS_URL = /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s"'()]*))/gi
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(?:(["'])([^"'\n]*)\1|([^\s"';()]+))/gi
const MODULE_IMPORT = /(?:^|[^\w$.])(?:import\s*\(\s*|import\s*(?:[\w*{}\s,]+\s+from\s*)?)(["'])([^"'\n]+)\1/g
const EMBEDDED = new Set(['iframe', 'embed', 'object', 'video', 'audio', 'source', 'track'])

export interface LocalImageReference {
  /** 路径在 html 里的区间 [start, end) */
  start: number
  end: number
  /** 属性里的路径已做字符引用解码；脚本与样式正文里的原样 */
  path: string
  /** 位于 `<img src>` 时，标签名之后的插入点：内嵌时在这里加 data-cogent-image 序号 */
  imgAttributeAt?: number
}

export interface LibraryScript {
  /** 整个 script 元素的区间（含起始与结束标签），替换为内联脚本 */
  start: number
  end: number
  url: string
}

export interface PageResources {
  /** 本地图片引用，按出现序；同一文件可能出现多次 */
  images: LocalImageReference[]
  /** 清单内的随包图表库 script 元素 */
  libraries: LibraryScript[]
  /** 首发不支持的依赖，每项带可修改的原因；非空时页面不能发布 */
  unsupported: string[]
}

const isData = (value: string): boolean => /^data:/i.test(value)
const attribute = (tag: HtmlTag, name: string): HtmlAttribute | undefined => tag.attributes.find((candidate) => candidate.name === name)
const basename = (path: string): string => path.slice(path.search(/[\\/][^\\/]*$/) + 1)

/** 二分找出覆盖 position 的起始标签（tags 按 index 升序且互不嵌套）。 */
function tagAt(tags: HtmlTag[], position: number): HtmlTag | undefined {
  let low = 0
  let high = tags.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const tag = tags[mid]
    if (position < tag.index) high = mid - 1
    else if (position >= tag.index + tag.source.length) low = mid + 1
    else return tag
  }
  return undefined
}

/**
 * 一次扫描给出页面的全部资源事实。acceptLibrary 判断脚本地址是否在随包清单里。
 * 不支持的依赖只认静态标记里写得出的引用（远端脚本与样式、相邻脚本与样式、@import、模块导入、
 * 嵌入文档与媒体、srcset、无法内联的图片地址）；脚本运行时拼出的地址由 CSP 拦截并出现在预览的控制台里。
 */
export function analyzePageResources(html: string, acceptLibrary: (url: string) => boolean): PageResources {
  const scan = blankRawTextBodies(html)
  const resource = resourceScanText(html)
  // 样式依赖检查要读 url() 与 @import 的引号值：同一段文本再取一份保留字符串的
  const cssText = resourceScanText(html, false)
  const tags = [...startTags(scan)]
  const images: LocalImageReference[] = []
  const libraries: LibraryScript[] = []
  const unsupported: string[] = []

  for (const match of groupMatches(resource, LOCAL_IMAGE_PATTERN)) {
    const span = match.indices?.[2] ?? match.indices?.[3]
    if (span === undefined) continue
    const [start, end] = span
    const raw = html.slice(start, end)
    const tag = tagAt(tags, start)
    const path = tag === undefined ? raw : decodeHtmlAttribute(raw, true)
    // 只有扩展名的字符串（".png"）是后缀判断，不是路径
    if (EXTENSION_ONLY.test(basename(path))) continue
    const src = tag?.name === 'img' ? attribute(tag, 'src') : undefined
    // 路径就是 src 值的开头（SVG 片段 #icon 留在原位，不算进路径）
    const valueStart = tag !== undefined && src?.valueAt !== undefined ? tag.index + tagBodyOffset(tag) + src.valueAt : -1
    const inImgSource = valueStart === start && src?.value !== undefined && src.value.startsWith(raw)
    images.push({ start, end, path, ...(tag !== undefined && inImgSource ? { imgAttributeAt: tag.index + 1 + tag.name.length } : {}) })
  }
  // 可内嵌 = 一条图片引用从这里开始，其后至多只跟一个 SVG 片段（#icon 留在原位）
  const inlineableAt = new Map(images.map((image) => [image.start, image.end - image.start]))
  const checkUrl = (value: string, at: number, what: string): void => {
    const decoded = decodeHtmlAttribute(value, true)
    const covered = inlineableAt.get(at)
    if (decoded === '' || isData(decoded) || (covered !== undefined && (covered === value.length || value.charAt(covered) === '#'))) return
    unsupported.push(`${what} ${decoded}：请改用 data URI，或去掉这项引用`)
  }
  const checkCss = (css: string, at: number): void => {
    for (const match of groupMatches(css, CSS_URL)) {
      const value = match[1] ?? match[2] ?? match[3] ?? ''
      checkUrl(value, at + match.index + (match[0] ?? '').indexOf(value, 4), '样式引用的资源')
    }
    for (const match of groupMatches(css, CSS_IMPORT)) unsupported.push(`样式导入 ${match[2] ?? match[3] ?? ''}：请内联 <style>`)
  }

  for (const tag of tags) {
    const base = tag.index + tagBodyOffset(tag)
    if (tag.name === 'script') {
      const src = attribute(tag, 'src')?.value
      if (src === undefined) continue
      const url = decodeHtmlAttribute(src, true)
      if (acceptLibrary(url)) libraries.push({ start: tag.index, end: rawTextEnds(scan, tag).end, url })
      else unsupported.push(REMOTE.test(url) ? `外部脚本 ${url}：请内联脚本，或改用随包图表库` : `相邻脚本 ${url}：请内联脚本`)
      continue
    }
    if (tag.name === 'link') {
      const href = attribute(tag, 'href')
      if (href?.value !== undefined && href.valueAt !== undefined && /(?:^\s*|\s)(?:stylesheet|preload|modulepreload)(?:\s|$)/i.test(attribute(tag, 'rel')?.value ?? '')) checkUrl(href.value, base + href.valueAt, '样式表')
      continue
    }
    for (const { name, value, valueAt } of tag.attributes) {
      if (value === undefined || valueAt === undefined) continue
      if (name === 'srcset') {
        if (value.split(',').some((part) => !isData(part.trim()))) unsupported.push(`srcset 不支持：请只用单个 src，本地图片会被内嵌`)
      } else if ((name === 'src' || name === 'data' || name === 'poster') && (tag.name === 'img' || tag.name === 'input' || EMBEDDED.has(tag.name))) {
        const decoded = decodeHtmlAttribute(value, true)
        if (NETWORK_PATH.test(decoded)) unsupported.push(`网络共享路径不读取：${decoded}`)
        else checkUrl(value, base + valueAt, EMBEDDED.has(tag.name) ? '嵌入文档或媒体' : '图片地址')
      }
    }
  }
  for (const tag of tags) {
    const base = tag.index + tagBodyOffset(tag)
    const { bodyEnd } = rawTextEnds(scan, tag)
    if (tag.name === 'style') { checkCss(cssText.slice(tag.index + tag.source.length, bodyEnd), tag.index + tag.source.length); continue }
    const style = attribute(tag, 'style')
    if (style?.value !== undefined && style.valueAt !== undefined) checkCss(cssText.slice(base + style.valueAt, base + style.valueAt + style.value.length), base + style.valueAt)
    if (tag.name === 'script') {
      for (const match of groupMatches(html.slice(tag.index + tag.source.length, bodyEnd), MODULE_IMPORT)) {
        const url = match[2] ?? ''
        if (!isData(url)) unsupported.push(`${REMOTE.test(url) ? '外部模块' : '相邻模块'} ${url}：请内联脚本，或改用随包图表库`)
      }
    }
  }
  return { images, libraries, unsupported: [...new Set(unsupported)] }
}

/** 在 JS 字符串字面量里，Windows 路径的反斜杠是转义过的。 */
export function literalFilePath(reference: string): string {
  return /^[a-z]:/i.test(reference) ? reference.replaceAll('\\\\', '\\') : reference
}
