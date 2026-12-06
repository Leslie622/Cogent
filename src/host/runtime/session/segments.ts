/** 续写段的纯呈现合并，直播与终态复用同一规则。 */
import type {
  ChatMessage
} from '../../../protocol'
import { accumulateUsage, sumOptional } from '../message-projection'
import { StreamingState } from './state'
export function displaySegments(streaming: StreamingState): ChatMessage[] {
  // merge会原位并相邻文本；克隆片段，不能改写已保存的旧回答或重复累加其用量。
  const source = [...streaming.baseSegments, ...streaming.segments]
  // 以宿主消息开头的段不并：它回答的是另一条消息（历史投影对同一位置也隔断）。序号偏移掉手动续写带回的前缀段
  const barriers = streaming.hostInputs === undefined
    ? undefined
    : new Set([...streaming.hostInputs.barriers].map((index) => index + streaming.baseSegments.length))
  const segments = mergeContinuedSegments(source.map((segment) => ({ ...segment })), barriers)
  // 费用按全部显示段求和，上下文估算只描述末次请求后的转录，不能随费用累加丢失。
  const contextEstimate = source.findLast((segment) => segment.usage !== undefined)?.usage?.contextEstimate
  const last = segments.findLast((segment) => segment.usage !== undefined)
  if (last?.usage !== undefined && contextEstimate !== undefined) last.usage = { ...last.usage, contextEstimate }
  return segments
}

/** barriers = 不得与前段相并的段序号（StreamingState.hostInputs.barriers；没有隔断传 undefined） */
export function mergeContinuedSegments(segments: ChatMessage[], barriers: ReadonlySet<number> | undefined): ChatMessage[] {
  let merged: ChatMessage[] | undefined
  for (let i = 0;i < segments.length;i++) {
    // i=0 无前段;其后取"已并结果末位 ?? 原数组前一位"(尚未发生合并时两者同源)
    const prev: ChatMessage | undefined = i > 0 ? (merged?.at(-1) ?? segments[i - 1]) : undefined
    const cur = segments[i]
    const adjacent =
      barriers?.has(i) !== true &&
      prev !== undefined &&
      prev.role === 'assistant' &&
      cur.role === 'assistant' &&
      (prev.toolCalls ?? []).length === 0 &&
      (cur.toolCalls ?? []).length === 0
    if (!adjacent) {
      ; (merged ??= [...segments.slice(0, i)]).push(cur)
      continue
    }
    if (merged === undefined) merged = segments.slice(0, i)
    const offset = prev.content.length
    if (cur.sources !== undefined) prev.sources = [...(prev.sources ?? []), ...cur.sources.map((source) => ({ ...source, start: source.start + offset, end: source.end + offset }))]
    prev.content += cur.content
    if (cur.thinking) prev.thinking = (prev.thinking ?? '') + cur.thinking
    // 相邻门保证双方都无工具卡,这里只并正文/思考/账目
    if (cur.usage !== undefined) prev.usage = accumulateUsage(prev.usage, cur.usage)
    prev.durationMs = sumOptional(prev.durationMs, cur.durationMs)
    prev.model = cur.model
  }
  return merged ?? segments
}
