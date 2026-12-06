import { describe, expect, it } from 'vitest'
import { extractUsage } from '../../../src/host/runtime/usage/extract'
import { UsageLedger } from '../../../src/host/runtime/usage/ledger'
import type { UsageRequestRow } from '../../../src/protocol'

const row = (entryId: string, ts: number, overrides: Partial<UsageRequestRow> = {}): UsageRequestRow => ({
  sessionId: '', entryId, ts, kind: 'main', provider: 'demo', model: 'm',
  input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.01, costFromProvider: false,
  stopReason: 'stop', durationMs: 1000, promptTokens: 100, contextWindow: 2000, omitted: false,
  ...overrides
})

describe('extractUsage', () => {
  it('提取主对话、工具用量与 usage 条目，并标记重试省略', () => {
    const entries = [
      { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-05T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-05T00:00:01.000Z', message: { role: 'assistant', content: [], api: 'openai', provider: 'demo', model: 'm', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } }, stopReason: 'stop', timestamp: 2 } },
      { type: 'message', id: 't1', parentId: 'a1', timestamp: '2026-12-05T00:00:02.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [], isError: false, timestamp: 3, usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
      { type: 'usage', id: 'x1', parentId: 't1', timestamp: '2026-12-05T00:00:03.000Z', kind: 'aux_title', provider: 'demo', model: 'm', usage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
      { type: 'context_edit', id: 'e1', parentId: 'x1', timestamp: '2026-12-05T00:00:04.000Z', targetId: 'a1', replacement: null }
    ] as never
    const rows = extractUsage('s1', entries, { 'demo/m': 2000 })
    expect(rows.map((r) => r.kind)).toEqual(['main', 'tool', 'aux_title'])
    expect(rows[0]?.omitted).toBe(true)
    expect(rows[0]?.contextWindow).toBe(2000)
  })
})

describe('UsageLedger', () => {
  it('存行、去重会话、按范围筛选并关联首字', () => {
    const ledger = new UsageLedger(':memory:')
    ledger.sync({ sessionId: 's1', title: '会话一', projectId: 'p1' }, 'rev1', [row('a1', 1000), row('a2', 2000, { omitted: true })])
    ledger.recordTiming('s1', 1000, 123)
    const all = ledger.rowsBetween(0, 3000, {}, true)
    expect(all).toHaveLength(2)
    expect(all[0]?.ttft).toBe(123)
    expect(ledger.rowsBetween(0, 3000, {}, false)).toHaveLength(1)
    expect(ledger.rowsBetween(0, 3000, { projectId: 'p1' }, true)).toHaveLength(2)
    expect(ledger.rowsBetween(0, 3000, { projectId: 'other' }, true)).toHaveLength(0)
    ledger.remove('s1')
    expect(ledger.rowsBetween(0, 3000, {}, true)).toHaveLength(0)
    ledger.close()
  })
})
