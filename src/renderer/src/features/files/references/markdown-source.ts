/** Markdown 预览保存解析器的原文块位置。完整块逐字对应时才给出精确列号。 */
import type { Element, Root } from 'hast'
import type { TextReferenceTarget } from '@shared/workspace-context'
import { readSurfaceSelection, readTextSurface } from './dom-text'
import { fileReferenceDigest } from '@/lib/files/reference-identity'

const blocks = /^(?:h[1-6]|p|pre|td|th)$/

export function markdownSourcePositions() {
  return (tree: Root) => {
    const visit = (parent: Root | Element) => {
      for (const node of parent.children) {
        if (node.type !== 'element') continue
        const position = node.position
        if (blocks.test(node.tagName) && position?.start.offset !== undefined && position.end.offset !== undefined) {
          const { start, end } = position
          node.properties.dataReferenceSource = [start.offset, end.offset, start.line, end.line, start.column].join(':')
        }
        visit(node)
      }
    }
    visit(tree)
  }
}

export function markdownSourceSpan(content: string, range: Range): TextReferenceTarget['sourceSpan'] {
  const block = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-reference-source]')
  const first = block(range.startContainer), last = block(range.endContainer)
  const start = first?.dataset.referenceSource?.split(':').map(Number)
  const end = last?.dataset.referenceSource?.split(':').map(Number)
  if (first === undefined || first === null || start?.length !== 5 || end?.length !== 5 ||
    ![...start, ...end].every(Number.isSafeInteger) || start[0] < 0 || end[1] > content.length || end[1] <= start[0]) return
  const span = { start: start[0], end: end[1], line: start[2], endLine: end[3] }
  if (first !== last || span.line !== span.endLine || readTextSurface(first).text !== content.slice(span.start, span.end)) return span
  const selection = readSurfaceSelection(first)
  if (selection === undefined) return span
  return { ...span, start: span.start + selection.start, end: span.start + selection.end,
    column: start[4] + selection.start, endColumn: start[4] + selection.end - 1 }
}

export function markdownSection(root: HTMLElement, range: Range) {
  const trail: Array<{ level: number; text: string }> = []
  for (const node of root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    if (!node.contains(range.startContainer) && !(node.compareDocumentPosition(range.startContainer) & Node.DOCUMENT_POSITION_FOLLOWING)) break
    const level = Number(node.tagName[1])
    while (trail.at(-1) !== undefined && trail.at(-1)!.level >= level) trail.pop()
    trail.push({ level, text: node.textContent.trim() })
  }
  return fileReferenceDigest(JSON.stringify(trail))
}
