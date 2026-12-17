/**
 * HTML 线性扫描的共用词法（对话内 HTML 可视化）。
 *
 * 移植自 T3 Code 固定提交 33035c322f3（MIT，归因见 licenses/html-render/来源说明.md）：
 * `packages/shared/src/htmlRender.ts` 的 blankNonMarkup，`apps/server/src/htmlRender/HtmlRender.ts` 的
 * TAG_BODY / HTML_TAG_END / HTML_COMMENT_CONTEXT / HTML_TAG_ATTR / decodeHtmlAttribute。
 *
 * 边界：只用于识别资源与约束布局，**不是 HTML/JS 安全净化器**——安全来自响应头 CSP 与 sandbox。
 * 未闭合的注释、标签或引号一律消费到文件末尾，匹配对文档长度保持线性；注释、raw-text 元素与
 * `<template>` 内容抹成等长空白，原始偏移不漂移，替换时可以直接按偏移切回原文。
 */

/** 起始标签的属性区：引号里的 `>`（如 `media="(width > 400px)"`）不算标签结束；未闭合时消费到文件末尾。 */
export const TAG_BODY = String.raw`(?:=[\t\n\f\r ]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*`

const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`

/** 注释、raw-text 元素整体（含起始标签与正文）、plaintext、任意一个标签，或标签之间的一段文字。 */
const MARKUP_CONTEXT = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|(<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_END})[\s\S]*?(?:</\2(?=[\s/>])${HTML_TAG_END}|$)|<plaintext(?=[\s/>])[\s\S]*$|<[a-z!/]${HTML_TAG_END}|[^<]+`,
  'gi'
)

/** 其正文按可见文字处理的 raw-text 元素：脚本与样式体里的引号才可能拼出路径或样式。 */
const TEXT_RAW = /^(?:textarea|title|xmp|iframe|noembed|noframes|noscript)$/
const PLAIN_TEXT_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description)$/

const blank = (source: string): string => source.replace(/[^\r\n]+/g, (run) => ' '.repeat(run.length))

/** template 内容整体抹空（含嵌套）；未闭合的 template 抹到文件末尾。 */
function blankTemplates(scan: string): string {
  const parts: string[] = []
  let depth = 0
  let start = 0
  let at = 0
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length
      parts.push(scan.slice(at, start), ' '.repeat(end - start))
      at = end
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), ' '.repeat(scan.length - start))
    at = scan.length
  }
  parts.push(scan.slice(at))
  return parts.join('')
}

function blankContexts(html: string, visit: (source: string, openTag: string | undefined, rawName: string | undefined) => string | undefined): string {
  return html.replace(MARKUP_CONTEXT, (source: string, openTag?: string, rawName?: string) => {
    if (source.startsWith('<!--') || source.startsWith('<plaintext')) return blank(source)
    const replacement = visit(source, openTag, rawName)
    return replacement === undefined ? source : replacement
  })
}

/** 把注释、raw-text 元素（含起始标签）、plaintext 与 template 内容抹成等长空白：用于找插入点。 */
export function blankNonMarkup(html: string): string {
  return blankTemplates(blankContexts(html, (_source, openTag) => (openTag === undefined ? undefined : blank(_source))))
}

/** 同上，但 raw-text 元素只抹正文、保留起始与结束标签：用于逐个读 `<script src>`、`<style>` 并取它们的正文区间。 */
export function blankRawTextBodies(html: string): string {
  return blankTemplates(blankContexts(html, (source, openTag) => {
    if (openTag === undefined) return undefined
    const closingAt = source.lastIndexOf('</')
    const closing = closingAt >= openTag.length && /^<\/[a-z][a-z0-9-]*(?=[\s/>])/i.test(source.slice(closingAt)) ? source.slice(closingAt) : ''
    return openTag + blank(source.slice(openTag.length, source.length - closing.length)) + closing
  }))
}

export const isStartTag = (source: string): boolean => /^<(?!plaintext(?=[\s/>]))[a-z]/i.test(source)

// 正则的捕获组在运行时可能是 undefined（未参与匹配），matchAll 的类型却没有反映这一点。
export type Groups = (string | undefined)[] & { index: number; indices?: Array<[number, number] | undefined> }
export function* groupMatches(text: string, pattern: RegExp): Generator<Groups> {
  for (const match of text.matchAll(pattern)) yield match
}

const isSpace = (code: number): boolean => code === 32 || code === 9 || code === 10 || code === 12 || code === 13

export interface HtmlAttribute {
  name: string
  /** 无值属性缺省；值已去掉引号，未做实体解码 */
  quoted: boolean
  /** 属性（含引号）在 body 里的起点与长度 */
  at: number
  length: number
  /** 值在 body 里的起点与长度；无值属性缺省 */
  value?: string
  valueAt?: number
}

/**
 * 逐个读出标签体里的属性。浏览器对重复属性取第一个，调用方用 find 即同义。
 * 自写词法而不是复用 T3 的 HTML_TAG_ATTR，是为了拿到每个属性值的偏移——替换资源路径时按偏移切回原文。
 */
export function readAttributes(body: string): HtmlAttribute[] {
  const attributes: HtmlAttribute[] = []
  let i = 0
  while (i < body.length) {
    while (i < body.length && isSpace(body.charCodeAt(i))) i++
    if (i >= body.length || body.charCodeAt(i) === 62) break
    const start = i
    while (i < body.length && !isSpace(body.charCodeAt(i)) && body.charCodeAt(i) !== 61 && body.charCodeAt(i) !== 62) i++
    const name = body.slice(start, i).toLowerCase()
    // 名字为空（畸形输入）不产出属性；位置至少前进一格，循环不会停住
    if (name === '') { i = Math.max(i, start + 1); continue }
    let j = i
    while (j < body.length && isSpace(body.charCodeAt(j))) j++
    if (body.charCodeAt(j) === 61) {
      j++
      while (j < body.length && isSpace(body.charCodeAt(j))) j++
      const valueAt = j
      const quote = body.charCodeAt(j)
      if (quote === 34 || quote === 39) {
        j++
        while (j < body.length && body.charCodeAt(j) !== quote) j++
        const end = Math.min(j + 1, body.length)
        attributes.push({ name, value: body.slice(valueAt + 1, j), quoted: true, at: start, length: end - start, valueAt: valueAt + 1 })
        i = end
      } else {
        while (j < body.length && !isSpace(body.charCodeAt(j)) && body.charCodeAt(j) !== 62) j++
        attributes.push({ name, value: body.slice(valueAt, j), quoted: false, at: start, length: j - start, valueAt })
        i = j
      }
    } else {
      attributes.push({ name, quoted: false, at: start, length: i - start })
    }
  }
  return attributes
}

export interface HtmlTag {
  /** 起始标签（含 `<`）在 scan 里的起点 */
  index: number
  /** 整个起始标签 */
  source: string
  name: string
  /** 属性偏移以「标签名之后」为原点 */
  attributes: HtmlAttribute[]
}

/** 起始标签正文（不含 `<` 与标签名）在 source 里的起点 */
export const tagBodyOffset = (tag: HtmlTag): number => 1 + tag.name.length

/** 依次给出 scan 里的每个起始标签；结束标签、注释与 doctype 不产出。入参用 blankRawTextBodies 的产物。 */
export function* startTags(scan: string): Generator<HtmlTag> {
  for (const match of scan.matchAll(new RegExp(String.raw`<([a-z][a-z0-9-]*)(${TAG_BODY})`, 'gi'))) {
    yield { index: match.index, source: match[0], name: match[1].toLowerCase(), attributes: readAttributes(match[2]) }
  }
}

/** raw-text 元素的正文终点与整体终点（配对的结束标签含在内）；没有结束标签就都到文件末尾。 */
export function rawTextEnds(scan: string, tag: HtmlTag): { bodyEnd: number; end: number } {
  const bodyStart = tag.index + tag.source.length
  const closing = new RegExp(String.raw`</${tag.name}(?=[\s/>])${HTML_TAG_END}`, 'i').exec(scan.slice(bodyStart))
  return closing === null ? { bodyEnd: scan.length, end: scan.length } : { bodyEnd: bodyStart + closing.index, end: bodyStart + closing.index + closing[0].length }
}

/** 自后向前替换选中属性的值，前面的偏移不受影响。 */
function replaceAttributes(source: string, name: string, rewrite: (attribute: HtmlAttribute) => string | undefined): string {
  const offset = 1 + name.length
  let result = source
  for (const attribute of readAttributes(source.slice(offset)).reverse()) {
    if (attribute.value === undefined) continue
    const value = rewrite(attribute)
    if (value === undefined) continue
    const at = offset + attribute.valueAt!
    result = result.slice(0, at) + value + result.slice(at + attribute.value.length)
  }
  return result
}

// 样式里的注释总是文字（/* url(b.png) */）；转义先消费，字符串里的 \" 不结束字符串。
const CSS_COMMENT_OR_STRING = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?/g
/** strings=true 时字符串也当文字（content: "a.png" 不是引用）；false 时保留字符串，供读 url() 与 @import 的引号值。 */
const blankCss = (css: string, strings: boolean): string => css.replace(CSS_COMMENT_OR_STRING, (token) => (strings || token.startsWith('/*')) ? blank(token) : token)

/** 纯文本属性（title/alt/placeholder…）是给人看的文字；style 属性值按 CSS 处理。都只抹不移位。 */
function blankTextAttributes(source: string, name: string, cssStrings: boolean): string {
  return replaceAttributes(source, name, (attribute) => PLAIN_TEXT_ATTR.test(attribute.name) ? blank(attribute.value!) : attribute.name === 'style' ? blankCss(attribute.value!, cssStrings) : undefined)
}

/**
 * 资源引用的可扫描文本：注释、标签之间的可见文字、纯文本属性（title/alt/placeholder）与样式里的注释
 * 抹成空白，脚本与样式正文、其他属性保留原样——路径出现在可见文字里只是文字，不是引用。偏移与原文一致。
 * cssStrings=true（找图片引用用）连样式字符串一起抹；false 留着给 url() 与 @import 的引号值。
 */
export function resourceScanText(html: string, cssStrings = true): string {
  return blankTemplates(blankContexts(html, (source, openTag, rawName) => {
    if (openTag === undefined) return isStartTag(source) ? blankTextAttributes(source, /^<([a-z][a-z0-9-]*)/i.exec(source)![1].toLowerCase(), cssStrings) : blank(source)
    const name = (rawName ?? '').toLowerCase()
    if (TEXT_RAW.test(name)) return blank(source)
    return blankTextAttributes(openTag, name, cssStrings) + (name === 'style' ? blankCss(source.slice(openTag.length), cssStrings) : source.slice(openTag.length))
  }))
}

/**
 * 属性值的字符引用解码。数字引用全部解码（含 C1 控制符替换）；命名引用只收值为单个 ASCII 字符的那些
 * （引号、斜杠、反斜杠、星号、冒号等会改变 CSS 或 URL 词法的字符）——HTML 命名引用没有任何一个解码成
 * 字母或数字，扫描器要找的单位与扩展名不会因省略其余命名表而被藏住或凭空出现。
 * html=true 时按 HTML 属性规则：少数旧名不带分号也解码（后面紧跟 `=` 或字母数字时不解码）。
 */
const NAMED_ASCII: Readonly<Record<string, string>> = {
  Tab: '\t', NewLine: '\n', excl: '!', quot: '"', QUOT: '"', num: '#', dollar: '$', percnt: '%', amp: '&', AMP: '&', apos: "'",
  lpar: '(', rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';',
  lt: '<', LT: '<', equals: '=', gt: '>', GT: '>', quest: '?', commat: '@', lbrack: '[', lsqb: '[', bsol: '\\', rbrack: ']', rsqb: ']',
  Hat: '^', lowbar: '_', UnderBar: '_', grave: '`', DiacriticalGrave: '`', lbrace: '{', lcub: '{', verbar: '|', vert: '|',
  Verbar: '|', Vert: '|', rbrace: '}', rcub: '}'
}
const LEGACY_NAMED = new Set(['amp', 'AMP', 'gt', 'GT', 'lt', 'LT', 'quot', 'QUOT'])
const C1_REPLACEMENTS: Readonly<Record<number, number>> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178
}

export function decodeHtmlAttribute(value: string, html: boolean): string {
  return value.replace(/&(?:([a-z][a-z\d]*)([;=]?)|#(?:(\d+)|x([a-f\d]+));?)/gi, (reference, name?: string, terminator?: string, decimal?: string, hex?: string) => {
    if (name !== undefined) {
      const named = terminator === ';' ? NAMED_ASCII[name] : terminator === '' && html && LEGACY_NAMED.has(name) ? NAMED_ASCII[name] : undefined
      return named ?? reference
    }
    const codePoint = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16)
    if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return '\uFFFD'
    return String.fromCodePoint(C1_REPLACEMENTS[codePoint] ?? codePoint)
  })
}
