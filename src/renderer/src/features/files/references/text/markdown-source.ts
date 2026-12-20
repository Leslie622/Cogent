/** Markdown 预览历史回跳的标题层级摘要。 */
import { fileReferenceDigest } from '@/lib/files/reference-identity'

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
