/**
 * 控制台的运行期派生量（纯函数，无 DOM / 无 React）：run 总账、时间线行的相对偏移与
 * 瀑布条跨度、遥测条指标、详情的关键指标挑选。
 *
 * overview 是条目唯一的结构化副信息载体（host 侧 inspector.record 写入），这里只读不改；
 * 取值口径与 host 的 turnOverview / runCompleted 对齐 —— 缺项返回 undefined，不猜 0。
 */
import type { InspectEntrySummary } from '@/env.d'

/** overview 键值位取值（trace-model 与本文件共用） */
export function overviewValue(entry: InspectEntrySummary, label: string): string | undefined {
  return entry.overview?.find((item) => item.label === label)?.value
}

/** "18,432" / "≈ $0.018000" → 数字；非数值返回 undefined（缺项不参与汇总） */
function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const digits = value.replace(/[^0-9.]/g, '')
  if (digits === '') return undefined
  const parsed = Number.parseFloat(digits)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 子会话条目：host 的 subagentSource 在 overview 首位写「子智能体 X（type）」 */
export function isSubagentEntry(entry: InspectEntrySummary): boolean {
  return overviewValue(entry, '来源')?.startsWith('子智能体 ') === true
}

export interface RunStats {
  /** 主会话轮次数（run.completed 记的总账优先，否则数 turn.started） */
  turns: number | null
  /** run 起点到终点（运行中到 now）的时长 */
  durationMs: number
  totalTokens: number | null
  cost: number | null
}

/**
 * 一个 run 的总账。已完成且 run.completed 记了总账时直接取它（含子会话用量）；
 * 运行中或旧记录没有总账时累加各轮 turn.completed 的终态用量。
 */
export function runStats(list: InspectEntrySummary[], now: number, running: boolean): RunStats {
  const started = list[0]?.ts ?? now
  const ended = running ? now : (list.at(-1)?.ts ?? started)
  const completed = list.findLast((entry) => entry.kind === 'run.completed')
  const total = completed === undefined ? undefined : parseNumber(overviewValue(completed, '总 tokens'))
  const cost = completed === undefined ? undefined : parseNumber(overviewValue(completed, '总成本'))
  const turns = completed === undefined ? undefined : parseNumber(overviewValue(completed, '轮次'))

  let tokens = total
  let amount = cost
  if (tokens === undefined || amount === undefined) {
    for (const entry of list) {
      if (entry.kind !== 'turn.completed') continue
      tokens = (tokens ?? 0) + (parseNumber(overviewValue(entry, '总 tokens')) ?? 0)
      amount = (amount ?? 0) + (parseNumber(overviewValue(entry, '成本')) ?? 0)
    }
  }
  if (tokens === 0 && total === undefined) tokens = undefined
  if (amount === 0 && cost === undefined) amount = undefined

  return {
    turns: turns ?? list.filter((entry) => entry.kind === 'turn.started' && !isSubagentEntry(entry)).length,
    durationMs: Math.max(0, ended - started),
    totalTokens: tokens ?? null,
    cost: amount ?? null
  }
}

export interface TimelineRow {
  entry: InspectEntrySummary
  /** 相对 run 起点的偏移（行尾 +0.04 与瀑布条左缘） */
  offsetMs: number
  /** 到下一条的间隔（运行中的末条到 now），瀑布条宽度 */
  spanMs: number
}

/**
 * 一个 run 内的行与瀑布条刻度。条目的耗时 host 侧只在 overview 里零散记录，
 * 这里统一用「到下一条的间隔」—— 工具行因此正好等于它的执行时长。
 */
export function timelineRows(list: InspectEntrySummary[], now: number, running: boolean): { rows: TimelineRow[]; totalMs: number } {
  if (list.length === 0) return { rows: [], totalMs: 0 }
  const started = list[0].ts
  const ended = running ? Math.max(now, list.at(-1)!.ts) : list.at(-1)!.ts
  const totalMs = Math.max(1, ended - started)
  const rows = list.map((entry, index) => {
    const next = list.at(index + 1)
    const until = next !== undefined ? next.ts : running ? Math.max(now, entry.ts) : entry.ts
    return { entry, offsetMs: entry.ts - started, spanMs: Math.max(0, until - entry.ts) }
  })
  return { rows, totalMs }
}

/** 最近 windowMs 内的条目速率（遥测条「事件 /秒」）；窗口内无条目为 0 */
export function eventsPerSecond(entries: InspectEntrySummary[], now: number, windowMs = 5000): number {
  const since = now - windowMs
  let count = 0
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].ts < since) break
    count += 1
  }
  return count / (windowMs / 1000)
}

/** 最近一条 SSE 流的首块延迟（host 在 api.stream 的 overview 里记「首块延迟」） */
export function firstChunkDelay(entries: InspectEntrySummary[]): string | undefined {
  const stream = entries.findLast((entry) => entry.kind === 'api.stream')
  return stream === undefined ? undefined : overviewValue(stream, '首块延迟')
}

/** 关键指标的取用顺序：总账与耗时优先，其余数值项按原序垫后 */
const METRIC_PRIORITY = ['总成本', '成本', '总 tokens', '输出 tokens', '输入 tokens', '耗时', '模型耗时', '首块延迟', '请求体', '分片数']

const NUMERIC_VALUE = /^\s*(≈\s*)?\$?\d/

/**
 * 详情顶部的关键指标：overview 里的数值项（tokens / 成本 / 耗时 / 规模）最多取四项。
 * 数值项不足三个时不返回 —— 稀疏概览留在记录信息里读，不为凑卡片把非数值项搬上来。
 */
export function pickKeyMetrics(overview: Array<{ label: string; value: string }> | undefined): Array<{ label: string; value: string }> {
  const numeric = (overview ?? []).filter((item) => NUMERIC_VALUE.test(item.value))
  if (numeric.length < 3) return []
  const rank = (label: string): number => {
    const index = METRIC_PRIORITY.indexOf(label)
    return index === -1 ? METRIC_PRIORITY.length : index
  }
  return numeric
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item.label) - rank(b.item.label) || a.index - b.index)
    .slice(0, 4)
    .map(({ item }) => item)
}
