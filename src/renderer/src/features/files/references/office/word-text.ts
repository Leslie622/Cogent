/** 在 Word 的两种视图之间只匹配同版、全篇唯一的文字。空白可能随排版改变。 */
import type { PDFDocumentProxy } from 'pdfjs-dist'

const maxText = 2_000_000
const maxPages = 96
const compact = (text: string) => text.replace(/\s/gu, '')

export function uniqueWordRange(text: string, excerpt: string) {
  const needle = compact(excerpt)
  if (needle.length < 8 || text.length > maxText) return
  const normalized = compact(text)
  const first = normalized.indexOf(needle)
  if (first < 0 || normalized.indexOf(needle, first + 1) !== -1) return
  const last = first + needle.length - 1
  let from = 0, offset = 0
  for (let index = 0; index < text.length; index++) {
    if (/\s/u.test(text.charAt(index))) continue
    if (offset === first) from = index
    if (offset === last) return { from, to: index + 1 }
    offset++
  }
}

export async function uniqueWordPage(document: PDFDocumentProxy, excerpt: string, signal: AbortSignal): Promise<number | undefined> {
  const needle = compact(excerpt)
  if (needle.length < 8 || document.numPages > maxPages) return
  let found: number | undefined, length = 0
  for (let number = 1; number <= document.numPages; number++) {
    signal.throwIfAborted()
    const page = await document.getPage(number)
    const content = await page.getTextContent()
    signal.throwIfAborted()
    const text = compact(content.items.flatMap(item => 'str' in item ? [item.str] : []).join(''))
    length += text.length
    if (length > maxText) return
    const first = text.indexOf(needle)
    if (first < 0) continue
    if (found !== undefined || text.indexOf(needle, first + 1) !== -1) return
    found = number
  }
  return found
}
