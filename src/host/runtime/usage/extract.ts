/**
 * 从 pi 转录分支提取请求行：主对话、工具用量、compaction/branch_summary、usage 条目。
 * 首字耗时不在转录里，由 Host 事件侧单独记入账本的 timings 表（按会话 + 请求时间戳）。
 */
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import type { UsageRequestRow } from '../../../protocol'

const tsOf = (entry: SessionEntry): number => {
  const parsed = Date.parse(entry.timestamp)
  return Number.isFinite(parsed) ? parsed : 0
}

const rowOf = (
  entry: SessionEntry,
  kind: string,
  provider: string,
  model: string,
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total: number; totalFromProvider?: boolean } },
  stopReason: string | null,
  durationMs: number | null,
  omitted: Set<string>,
  windows: Record<string, number>
): UsageRequestRow => {
  const key = `${provider}/${model}`
  return {
    sessionId: '',
    entryId: entry.id,
    ts: tsOf(entry),
    kind,
    provider: provider === '' ? null : provider,
    model: model === '' ? null : model,
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cost: usage.cost?.total ?? 0,
    costFromProvider: usage.cost?.totalFromProvider === true,
    stopReason,
    durationMs,
    promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
    contextWindow: windows[key] ?? 0,
    omitted: omitted.has(entry.id)
  }
}

export function extractUsage(sessionId: string, entries: readonly SessionEntry[], windows: Record<string, number>): UsageRequestRow[] {
  const omitted = new Set<string>()
  for (const entry of entries) {
    if (entry.type === 'context_edit' && entry.replacement === null) omitted.add(entry.targetId)
  }
  const rows: UsageRequestRow[] = []
  for (const entry of entries) {
    if (entry.type === 'message') {
      const message = entry.message
      if (message.role === 'assistant') {
        rows.push(rowOf(entry, 'main', message.provider, message.responseModel ?? message.model, message.usage, message.stopReason, message.durationMs ?? null, omitted, windows))
      } else if (message.role === 'toolResult' && message.usage !== undefined) {
        rows.push(rowOf(entry, 'tool', '', '', message.usage, null, message.durationMs ?? null, omitted, windows))
      }
      continue
    }
    if (entry.type === 'usage') {
      rows.push(rowOf(entry, entry.kind, entry.provider, entry.model, entry.usage, null, null, omitted, windows))
      continue
    }
    if (entry.type === 'compaction' && entry.usage !== undefined) {
      rows.push(rowOf(entry, 'compaction', '', '', entry.usage, null, null, omitted, windows))
      continue
    }
    if (entry.type === 'branch_summary' && entry.usage !== undefined) {
      rows.push(rowOf(entry, 'summary', '', '', entry.usage, null, null, omitted, windows))
    }
  }
  return rows.map((row) => ({ ...row, sessionId }))
}
