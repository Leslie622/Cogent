/**
 * HTML 安全清洗与 Markdown 转换（参考 deepseek-harness 841f76d3c519 tool-web/src/fetch.ts）：
 * - 转换前先按 524,288 字符截断并记录 sourceTruncated；
 * - 嵌套超过 512 层或转换异常立即拒转，不回传裸 HTML；
 * - 单次 domino 解析后先整棵剔除脚本、样式、嵌入对象、隐藏节点、SVG 与 data: 图片，
 *   再提取可见的 main/article，正文过短时回退清洗后的全页 body；
 * - 表格忽略 colspan/rowspan 展开，保持开销与输入规模成正比。
 */
import { createDocument, type DominoNode } from '@mixmark-io/domino'
import TurndownService from 'turndown'
import { gfm } from '@joplin/turndown-plugin-gfm'
import { sliceHeadSafe } from '../tool-spill'
import { WEB_FETCH_MAX_HTML_CHARS } from './types'

const MAX_CONVERSION_DEPTH = 512
const MIN_MAIN_EXTRACT_CHARS = 120
const ELEMENT_NODE = 1

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
])
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'noscript'])
const REMOVED_ELEMENTS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG'])

function isNonVisibleElement(node: DominoNode): boolean {
  const name = node.nodeName.toUpperCase()
  if (REMOVED_ELEMENTS.has(name)) return true
  if (name === 'IMG') {
    const src = (node.getAttribute('src') ?? '').trim().toLowerCase()
    if (src.startsWith('data:')) return true
  }
  if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden')?.toLowerCase() === 'true') return true
  if (name === 'INPUT' && node.getAttribute('type')?.toLowerCase() === 'hidden') return true
  const declarations = node.getAttribute('style')?.split(';') ?? []
  return declarations.some((declaration: string) => {
    const sep = declaration.indexOf(':')
    if (sep === -1) return false
    const property = declaration.slice(0, sep).trim().toLowerCase()
    const value = declaration.slice(sep + 1).trim().toLowerCase().replace(/\s*!important\s*$/u, '')
    return (property === 'display' && value === 'none')
      || (property === 'visibility' && (value === 'hidden' || value === 'collapse'))
  })
}

function pruneNonVisibleNodes(root: DominoNode): void {
  const stack: DominoNode[] = [root]
  while (stack.length > 0) {
    const current = stack.pop()!
    const children = current.childNodes
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]
      if (child.nodeType !== ELEMENT_NODE) continue
      if (isNonVisibleElement(child)) {
        child.parentNode?.removeChild(child)
      } else {
        stack.push(child)
      }
    }
  }
}

function selectTopLevelNodes(nodes: ArrayLike<DominoNode>): DominoNode[] {
  const list = Array.from(nodes)
  const set = new Set<DominoNode>(list)
  return list.filter((node) => {
    let ancestor = node.parentNode
    while (ancestor !== null) {
      if (set.has(ancestor)) return false
      ancestor = ancestor.parentNode
    }
    return true
  })
}

function createConverter(): TurndownService {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-'
  })
  service.use(gfm)

  const renderTableCell = (content: string, index: number): string => {
    const prefix = index === 0 ? '| ' : ' '
    const escaped = content.trim().replace(/\r?\n/g, '<br>').replace(/\|+/g, '\\|').padEnd(3, ' ')
    return `${prefix}${escaped} |`
  }

  const isTableHeadingRow = (row: DominoNode): boolean => {
    const cells = row.cells === undefined ? [] : Array.from(row.cells)
    const section = row.parentElement
    const table = section?.parentElement ?? null
    if (section === null || table === null || cells.length === 0) return false
    return (section.nodeName.toUpperCase() === 'THEAD' || table.rows?.[0] === row) && cells.every((cell) => cell.nodeName.toUpperCase() === 'TH')
  }

  const tableBorder = (cell: DominoNode): string => {
    const alignment = (cell.getAttribute('align') || cell.style?.textAlign || '').toLowerCase()
    if (alignment === 'left') return ':---'
    if (alignment === 'right') return '---:'
    if (alignment === 'center') return ':---:'
    return '---'
  }

  service.addRule('tableCellWithoutSpanExpansion', {
    filter: ['th', 'td'],
    replacement(content, rawNode) {
      const cell = rawNode as unknown as DominoNode
      const row = cell.parentNode
      if (row === null) return content
      return renderTableCell(content, Array.prototype.indexOf.call(row.childNodes, cell))
    }
  })

  service.addRule('tableRowWithoutSpanExpansion', {
    filter: 'tr',
    replacement(content, rawNode) {
      const row = rawNode as unknown as DominoNode
      const border = isTableHeadingRow(row) && row.cells !== undefined
        ? Array.from(row.cells, (cell, index) => renderTableCell(tableBorder(cell), index)).join('')
        : ''
      return `\n${content}${border.length > 0 ? `\n${border}` : ''}`
    }
  })

  return service
}

const turndown = createConverter()

function isTagBoundary(char: string | undefined): boolean {
  return char === undefined || char === '>' || char === '/' || /\s/.test(char)
}

function findRawTextEnd(lowerHtml: string, name: string, from: number): number {
  const prefix = `</${name}`
  let candidate = lowerHtml.indexOf(prefix, from)
  while (candidate !== -1 && !isTagBoundary(lowerHtml[candidate + prefix.length])) {
    candidate = lowerHtml.indexOf(prefix, candidate + prefix.length)
  }
  return candidate
}

/** 词法级单遍检查元素栈深度：防未闭合深层嵌套让 domino/turndown 长时间阻塞事件循环或栈溢出。 */
export function exceedsHtmlConversionDepth(html: string, limit = MAX_CONVERSION_DEPTH): boolean {
  const lowerHtml = html.toLowerCase()
  const openElements: string[] = []
  let offset = 0
  let inComment = false

  while (offset < html.length) {
    const start = html.indexOf('<', offset)
    if (inComment) {
      const end = html.indexOf('-->', offset)
      if (end !== -1 && (start === -1 || end < start)) {
        inComment = false
        offset = end + 3
        continue
      }
    }
    if (start === -1) break
    if (!inComment && html.startsWith('<!--', start)) {
      inComment = true
      offset = start + 4
      continue
    }

    let cursor = start + 1
    const closing = html[cursor] === '/'
    if (closing) cursor += 1
    const nameStart = cursor
    while (/[a-zA-Z0-9-]/.test(html[cursor] ?? '')) cursor += 1
    if (cursor === nameStart || !/[a-zA-Z]/.test(html.charAt(nameStart))) {
      offset = start + 1
      continue
    }

    const name = lowerHtml.slice(nameStart, cursor)
    let quote: '"' | "'" | undefined
    while (cursor < html.length) {
      const char = html[cursor]
      cursor += 1
      if (quote !== undefined) {
        if (char === quote) quote = undefined
      } else if (char === '"' || char === "'") {
        quote = char
      } else if (char === '>') {
        break
      }
    }
    if (html[cursor - 1] !== '>') break

    if (closing) {
      if (!inComment && openElements.at(-1) === name) openElements.pop()
    } else {
      let last = cursor - 2
      while (/\s/.test(html.charAt(last))) last -= 1
      if (!VOID_ELEMENTS.has(name) && html[last] !== '/') {
        openElements.push(name)
        if (openElements.length > limit) return true
        if (!inComment && RAW_TEXT_ELEMENTS.has(name)) {
          const end = findRawTextEnd(lowerHtml, name, cursor)
          if (end === -1) break
          offset = end
          continue
        }
      }
    }
    offset = cursor
  }
  return false
}

export type HtmlConversionResult =
  | {
      readonly ok: true
      readonly markdown: string
      readonly title?: string
      readonly sourceTruncated: boolean
      readonly hint?: 'script-shell' | 'login-page'
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly sourceTruncated: boolean
    }

function normalizeTitle(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/\s+/g, ' ').trim()
  return text === '' ? undefined : sliceHeadSafe(text, 120)
}

function collapseBlankLines(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

function detectPageHint(html: string, markdown: string, hasVisiblePasswordInput: boolean, title?: string): 'script-shell' | 'login-page' | undefined {
  const plainLen = markdown.replace(/\s+/g, '').length
  if (hasVisiblePasswordInput && plainLen < 400) {
    return 'login-page'
  }
  if (plainLen === 0 && /login|sign\s*in|登录|登陆/i.test(title ?? '')) {
    return 'login-page'
  }
  const hasSpaRoot = /<(?:div|main)\b[^>]*\bid\s*=\s*(?:"(?:root|app|__next|__nuxt)"|'(?:root|app|__next|__nuxt)')[^>]*>\s*<\/(?:div|main)>/i.test(html)
  const hasScript = /<script\b/i.test(html)
  const noscriptMentionsJs = /<noscript\b[^>]*>[\s\S]*?(?:javascript|enable\s+js|启用\s*脚本|开启\s*javascript)[\s\S]*?<\/noscript>/i.test(html)
  if (plainLen < 80 && hasScript && (hasSpaRoot || noscriptMentionsJs || plainLen === 0)) {
    return 'script-shell'
  }
  return undefined
}

/** 将 HTML 文本安全转换为 Markdown；先清洗隐藏子树再优先提取可见 main/article，过短时回退 body。 */
export function convertHtmlToMarkdown(rawHtml: string, maxInputChars = WEB_FETCH_MAX_HTML_CHARS): HtmlConversionResult {
  const truncatedHtml = sliceHeadSafe(rawHtml, maxInputChars)
  const sourceTruncated = truncatedHtml.length !== rawHtml.length
  if (exceedsHtmlConversionDepth(truncatedHtml)) {
    return { ok: false, reason: '页面 HTML 嵌套超过 512 层，已停止安全转换', sourceTruncated }
  }
  try {
    const doc = createDocument(truncatedHtml)
    const title = normalizeTitle(doc.querySelector('title')?.textContent ?? doc.title)
    const body = doc.body
    let chosen = ''
    let hasVisiblePasswordInput = false
    if (body !== null && !(doc.documentElement !== null && isNonVisibleElement(doc.documentElement)) && !isNonVisibleElement(body)) {
      pruneNonVisibleNodes(body)
      hasVisiblePasswordInput = Array.from(body.querySelectorAll('input'))
        .some((input) => input.getAttribute('type')?.trim().toLowerCase() === 'password')
      const renderNodes = (nodes: readonly DominoNode[]): string =>
        collapseBlankLines(nodes.map((node) => turndown.turndown(node)).join('\n\n'))
      const mainNodes = selectTopLevelNodes(body.querySelectorAll('main'))
      if (mainNodes.length > 0) {
        const extracted = renderNodes(mainNodes)
        if (extracted.length >= MIN_MAIN_EXTRACT_CHARS) chosen = extracted
      }
      if (chosen === '') {
        const articleNodes = selectTopLevelNodes(body.querySelectorAll('article'))
        if (articleNodes.length > 0) {
          const extracted = renderNodes(articleNodes)
          if (extracted.length >= MIN_MAIN_EXTRACT_CHARS) chosen = extracted
        }
      }
      if (chosen === '') {
        chosen = collapseBlankLines(turndown.turndown(body))
      }
    }
    const hint = detectPageHint(truncatedHtml, chosen, hasVisiblePasswordInput, title)
    return {
      ok: true,
      markdown: chosen,
      ...(title !== undefined && { title }),
      sourceTruncated,
      ...(hint !== undefined && { hint })
    }
  } catch {
    return { ok: false, reason: '页面 HTML 结构异常，无法安全转换为 Markdown', sourceTruncated }
  }
}
