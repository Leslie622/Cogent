/** Host 和正文共用 CommonMark 目标解释；只遍历已解析 AST，不从代码/HTML/未使用定义猜路径。 */
import { parseFileTarget } from './file-target'

export interface MarkdownFileNode {
  type: string
  url?: string
  value?: string
  title?: string | null
  children?: MarkdownFileNode[]
  alt?: string | null
  identifier?: string
  position?: { start: { offset?: number }; end: { offset?: number } }
}
const unescape = (value: string) => value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
export function rawWindowsDestination(node: MarkdownFileNode, source: string): string | undefined {
  if (node.url === undefined || !/^(?:[a-z]:[\\/]|\\|file:\/\/)/i.test(node.url)) return undefined
  const start = node.position?.start.offset, end = node.position?.end.offset
  if (start === undefined || end === undefined) return undefined
  const span = source.slice(start, end)
  const match = node.type === 'definition' ? /^\s*\[[\s\S]*?\]:\s*/.exec(span) : /^!?\[[\s\S]*\]\(\s*/.exec(span)
  if (match === null) return undefined
  const rest = span.slice(match[0].length)
  let raw = ''
  if (rest.startsWith('<')) {
    const close = rest.indexOf('>')
    if (close < 0) return undefined
    raw = rest.slice(1, close)
  } else {
    let depth = 0
    for (let i = 0; i < rest.length; i++) {
      const char = rest[i]
      if (char === '\\' && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(rest[i + 1] ?? '')) { raw += char + rest[++i]; continue }
      if ((char === ')' && depth === 0) || /\s/.test(char)) break
      if (char === '(') depth++
      if (char === ')') depth--
      raw += char
    }
  }
  return raw !== '' && unescape(raw) === node.url ? raw : undefined
}
export function fileTargetDefinitions(tree: MarkdownFileNode, source: string): Map<string, string> {
  const definitions = new Map<string, string>()
  const visit = (node: MarkdownFileNode): void => {
    if (node.type === 'definition' && node.identifier !== undefined && node.url !== undefined && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, rawWindowsDestination(node, source) ?? node.url)
    }
    node.children?.forEach(visit)
  }
  visit(tree)
  return definitions
}
export function explicitFileTargets(tree: MarkdownFileNode, source: string): string[] {
  const definitions = fileTargetDefinitions(tree, source), targets = new Set<string>()
  const visit = (node: MarkdownFileNode): void => {
    if (node.type === 'code' || node.type === 'html' || node.type === 'inlineCode' || node.type === 'definition') return
    const raw = node.type === 'link' || node.type === 'image' ? rawWindowsDestination(node, source) ?? node.url :
      (node.type === 'linkReference' || node.type === 'imageReference') && node.identifier !== undefined ? definitions.get(node.identifier) : undefined
    if (raw !== undefined && raw !== 'streamdown:incomplete-link' && parseFileTarget(raw) !== undefined) targets.add(raw)
    node.children?.forEach(visit)
  }
  visit(tree)
  return [...targets]
}
