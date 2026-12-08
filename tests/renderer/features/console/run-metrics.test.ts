/** 控制台派生量：run 总账、时间线瀑布条刻度、遥测指标与详情关键指标挑选。 */
import { describe, expect, it } from 'vitest'
import { eventsPerSecond, firstChunkDelay, pickKeyMetrics, runStats, timelineRows } from '@/features/console/run-metrics'
import type { InspectEntrySummary } from '@/env.d'

const entry = (
  seq: number,
  kind: InspectEntrySummary['kind'],
  ts: number,
  overview?: Array<{ label: string; value: string }>
): InspectEntrySummary => ({ seq, kind, ts, run: 1, title: kind, hasDetail: false, ...(overview !== undefined ? { overview } : {}) })

describe('run 总账', () => {
  it('空列表不抛错，也不编造用量', () => {
    expect(runStats([], 5000, true)).toEqual({ turns: 0, durationMs: 0, totalTokens: null, cost: null })
  })

  it('运行中累加各轮终态用量，耗时按 now 现算', () => {
    const list = [
      entry(1, 'run.started', 1000),
      entry(2, 'turn.started', 1100),
      entry(3, 'turn.completed', 2000, [
        { label: '总 tokens', value: '1,204' },
        { label: '成本', value: '≈ $0.012000' }
      ]),
      entry(4, 'turn.started', 2100)
    ]
    expect(runStats(list, 5000, true)).toEqual({ turns: 2, durationMs: 4000, totalTokens: 1204, cost: 0.012 })
  })

  it('已完成且记了总账时直接取总账（含子会话用量），耗时定格在末条', () => {
    const list = [
      entry(1, 'run.started', 1000),
      entry(2, 'turn.completed', 2000, [
        { label: '总 tokens', value: '500' },
        { label: '成本', value: '$0.001000' }
      ]),
      entry(3, 'run.completed', 3000, [
        { label: '轮次', value: '3' },
        { label: '总 tokens', value: '9,000' },
        { label: '总成本', value: '$0.045000' }
      ])
    ]
    expect(runStats(list, 9999, false)).toEqual({ turns: 3, durationMs: 2000, totalTokens: 9000, cost: 0.045 })
  })
})

describe('时间线瀑布条刻度', () => {
  it('偏移按 run 起点算，跨度到下一条；末条运行中拉到 now', () => {
    const list = [entry(1, 'run.started', 1000), entry(2, 'tool.started', 1500), entry(3, 'tool.completed', 2500)]
    const { rows, totalMs } = timelineRows(list, 4000, true)
    expect(rows.map((row) => [row.offsetMs, row.spanMs])).toEqual([[0, 500], [500, 1000], [1500, 1500]])
    expect(totalMs).toBe(3000)
  })

  it('空列表返回零刻度（不做除零）', () => {
    expect(timelineRows([], 1000, false)).toEqual({ rows: [], totalMs: 0 })
  })
})

describe('遥测指标', () => {
  it('速率只数窗口内的条目', () => {
    const list = [entry(1, 'run.started', 1000), entry(2, 'turn.started', 2000), entry(3, 'turn.completed', 9000)]
    // 窗口 5s：now=10000 只剩末条；now=2000 三条都在窗口内；now=9000 只剩末条
    expect(eventsPerSecond(list, 10_000)).toBeCloseTo(0.2)
    expect(eventsPerSecond(list, 2000)).toBeCloseTo(0.6)
    expect(eventsPerSecond(list, 9000)).toBeCloseTo(0.2)
  })

  it('首块延迟取最近一条 SSE 流', () => {
    const list = [
      entry(1, 'api.stream', 1000, [{ label: '首块延迟', value: '300 ms' }]),
      entry(2, 'api.stream', 2000, [{ label: '首块延迟', value: '612 ms' }])
    ]
    expect(firstChunkDelay(list)).toBe('612 ms')
    expect(firstChunkDelay([entry(1, 'run.started', 1000)])).toBeUndefined()
  })
})

describe('详情关键指标', () => {
  it('数值项不足三个时不搬上顶部', () => {
    expect(pickKeyMetrics([{ label: '输入 tokens', value: '123' }, { label: '模型', value: 'sonnet' }])).toEqual([])
    expect(pickKeyMetrics(undefined)).toEqual([])
  })

  it('按总账优先取前四项，非数值项不参与', () => {
    const metrics = pickKeyMetrics([
      { label: '模型', value: 'claude-sonnet-4-5' },
      { label: '正文', value: '1,204 字符' },
      { label: '输入 tokens', value: '3,204' },
      { label: '总 tokens', value: '3,616' },
      { label: '成本', value: '≈ $0.018000' },
      { label: '耗时', value: '2,740 ms' }
    ])
    expect(metrics.map((item) => item.label)).toEqual(['成本', '总 tokens', '输入 tokens', '耗时'])
  })
})
