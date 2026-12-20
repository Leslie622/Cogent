/** 只提取阅读面实际文本节点，避开工具按钮与隐藏的辅助节点。 */
function readableText(root: HTMLElement) {
  const parts: Array<{ node: Text; from: number }> = []
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let text = ''
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.parentElement?.closest('button,script,style,[hidden],[aria-hidden="true"]')) continue
    parts.push({ node: node as Text, from: text.length })
    text += (node as Text).data
  }
  return { parts, text }
}

function rangeFor(root: HTMLElement, parts: ReturnType<typeof readableText>['parts'], from: number, to: number): Range | undefined {
  const first = parts.find(part => from >= part.from && from < part.from + part.node.length)
  const last = parts.find(part => to > part.from && to <= part.from + part.node.length)
  if (first === undefined || last === undefined) return
  const range = root.ownerDocument.createRange()
  range.setStart(first.node, from - first.from)
  range.setEnd(last.node, to - last.from)
  return range
}

export function readTextSurface(root: HTMLElement) {
  const { parts, text } = readableText(root)
  return { text, range: (from: number, to: number) => rangeFor(root, parts, from, to) }
}

export function readSurfaceSelection(root: HTMLElement) {
  const selection = root.ownerDocument.getSelection()
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return
  let range: Range | StaticRange = selection.getRangeAt(0)
  const tree = root.getRootNode()
  if (tree instanceof ShadowRoot && !root.contains(range.startContainer)) {
    const composed: { getComposedRanges?: (options: { shadowRoots: ShadowRoot[] }) => StaticRange[] } = selection
    range = composed.getComposedRanges?.({ shadowRoots: [tree] })[0] ?? range
  }
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
  const { parts, text } = readableText(root)
  const selected = root.ownerDocument.createRange()
  selected.setStart(range.startContainer, range.startOffset)
  selected.setEnd(range.endContainer, range.endOffset)
  let start: number | undefined
  let end: number | undefined
  for (const { node, from } of parts) {
    if (selected.comparePoint(node, node.length) < 0 || selected.comparePoint(node, 0) > 0) continue
    const first = node === range.startContainer ? range.startOffset : 0
    const last = node === range.endContainer ? range.endOffset : node.length
    if (first === last) continue
    start ??= from + first
    end = from + last
  }
  if (start === undefined || end === undefined) return
  return { text, start, end, range: selected }
}
