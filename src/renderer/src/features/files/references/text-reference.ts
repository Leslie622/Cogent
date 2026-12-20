/** UTF-16 半开区间和局部上下文。换版时穷尽有界候选，证据不足就停止定位。 */
import type { TextReferenceTarget } from '@shared/workspace-context'
import { fileReferenceDigest } from '@/lib/files/reference-identity'
import type { FileRevealMaterial } from '@/lib/files/reference-views'

const contextSize = 48
const maxMatches = 64

function textContext(text: string, start: number, end: number) {
  return fileReferenceDigest(JSON.stringify([text.slice(Math.max(0, start - contextSize), start), text.slice(end, end + contextSize)]))
}

function splitsSurrogate(text: string, offset: number): boolean {
  return /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(offset))
}

export async function selectedText(text: string, start: number, end: number, kind: TextReferenceTarget['kind'], line: number, endLine: number) {
  if (splitsSurrogate(text, start)) start--
  if (splitsSurrogate(text, end)) end++
  const excerpt = text.slice(start, end)
  if (!excerpt.trim()) throw new Error('请先选择一段文字')
  if (excerpt.length > 64 * 1024) throw new Error('选区过大，请缩小范围')
  // 隔离文档只有同版回跳，按整份字节和实际文字复核。opaque 沙箱无 SubtleCrypto。
  const context = kind === 'office-text' || kind === 'slide-text' ? undefined : await textContext(text, start, end)
  const target: TextReferenceTarget = { kind, start, end, line, endLine, ...(context !== undefined && { context }) }
  return { target, excerpt }
}

export async function findQuotedText(text: string, target: TextReferenceTarget, excerpt: string, sameContent: boolean, signal: AbortSignal) {
  if (!excerpt) throw new Error('缺少可核对的原文')
  if (sameContent) {
    if (text.slice(target.start, target.end) !== excerpt ||
      (target.context !== undefined && await textContext(text, target.start, target.end) !== target.context)) throw new Error('原选区内容无法核实')
    signal.throwIfAborted()
    return { from: target.start, to: target.end }
  }
  if (target.context === undefined) throw new Error('新版缺少可核对的位置')
  const matches: Array<{ from: number; to: number }> = []
  for (let from = text.indexOf(excerpt); from !== -1; from = text.indexOf(excerpt, from + 1)) {
    if (matches.length >= maxMatches) throw new Error('新版存在多处相同文字，请打开新版辨认')
    matches.push({ from, to: from + excerpt.length })
  }
  const contexts = await Promise.all(matches.map(match => textContext(text, match.from, match.to)))
  signal.throwIfAborted()
  const verified = matches.filter((_, index) => contexts[index] === target.context)
  if (verified.length !== 1) throw new Error(matches.length === 0 ? '新版已找不到原摘录' : '新版文字的上下文已变化或有歧义，请打开新版辨认')
  return verified[0]
}

export async function findRelatedText(text: string,
  items: NonNullable<FileRevealMaterial['together']>['others'] | undefined,
  signal: AbortSignal) {
  if (items === undefined) return []
  const related = await Promise.all(items.map(async ({ target, excerpt }) => {
    if (!('start' in target)) return undefined
    try { return await findQuotedText(text, target, excerpt, true, signal) }
    catch { return undefined }
  }))
  signal.throwIfAborted()
  return related.filter(match => match !== undefined)
}
