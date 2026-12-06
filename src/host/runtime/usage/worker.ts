/**
 * 用量 worker：独占派生账本；按会话修订增量提取转录，聚合汇总 / 会话 / 导出。
 * Host 事件侧的首字耗时经 op=timing 写入（按会话 + 请求时间戳，不依赖条目 id）。
 */
import { statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import type {
  UsageBucket, UsageBucketRow, UsageDay, UsageExportParams, UsageModelSpeed,
  UsageRequestRow, UsageSeries, UsageSeriesKind, UsageSeriesPoint, UsageSessionRow, UsageSessionsParams,
  UsageSessionsResult, UsageSummaryParams, UsageSummaryResult, UsageTotals
} from '../../../protocol'
import { findPiTranscriptFile, readSessionBranch } from '../../kernel/transcript'
import { extractUsage } from './extract'
import { UsageLedger } from './ledger'

export interface UsageDescriptor {
  id: string
  title: string
  projectId?: string
  cwd: string
}

export interface UsageWorkerRequest {
  id: number
  op: 'summary' | 'sessions' | 'export' | 'rebuild' | 'timing'
  descriptors: UsageDescriptor[]
  windows: Record<string, number>
  params?: UsageSummaryParams | UsageSessionsParams | UsageExportParams
  timing?: { sessionId: string; ts: number; ttft: number }
}

export type UsageWorkerResponse = { id: number; result: unknown } | { id: number; error: string }

const root = (workerData as { root: string }).root
const ledgerPath = join(root, 'usage', 'v1.sqlite')
let ledger: UsageLedger | undefined

function revisionOf(file: string): string {
  const info = statSync(file, { bigint: true })
  return `${file}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

function sync(descriptors: UsageDescriptor[], windows: Record<string, number>): { pending: number } {
  const active = new Set(descriptors.map((descriptor) => descriptor.id))
  let pending = 0
  for (const descriptor of descriptors) {
    try {
      const file = findPiTranscriptFile(descriptor.cwd, root, descriptor.id)
      if (file === undefined) {
        ledger!.remove(descriptor.id)
        continue
      }
      const revision = revisionOf(file)
      if (ledger!.revision(descriptor.id) === revision) continue
      const entries = readSessionBranch(file, descriptor.cwd, descriptor.id)
      const rows = extractUsage(descriptor.id, entries, windows)
      ledger!.sync(
        { sessionId: descriptor.id, title: descriptor.title, ...(descriptor.projectId !== undefined ? { projectId: descriptor.projectId } : {}) },
        revision,
        rows
      )
    } catch (error) {
      pending += 1
      process.stderr.write(`[usage] 同步会话失败 ${descriptor.id}：${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  // 已删除/归档的会话：归档仍保留花费，只清掉不存在的会话
  for (const id of ledger!.sessionIds()) if (!active.has(id)) ledger!.remove(id)
  return { pending }
}

// ———— 聚合 ————

const DAY = 86_400_000
const WEEK = 7 * DAY

const startOf = (t: number, bucket: Exclude<UsageBucket, 'auto'>): number => {
  const date = new Date(t)
  if (bucket === 'hour') {
    date.setMinutes(0, 0, 0)
    return date.getTime()
  }
  date.setHours(0, 0, 0, 0)
  if (bucket === 'week') {
    const day = (date.getDay() + 6) % 7
    date.setDate(date.getDate() - day)
  }
  return date.getTime()
}

const chooseBucket = (from: number, to: number): Exclude<UsageBucket, 'auto'> => {
  const span = Math.max(DAY, to - from)
  if (span <= 2 * DAY) return 'hour'
  if (span <= 60 * DAY) return 'day'
  return 'week'
}

const median = (values: number[]): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[sorted.length >> 1] ?? null
}

const decodeSpeed = (row: { output: number; durationMs: number | null; ttft: number | null }): number | null => {
  if (row.durationMs === null || row.ttft === null || row.durationMs <= row.ttft) return null
  const decodeMs = row.durationMs - row.ttft
  if (decodeMs < 100) return null
  return row.output / (decodeMs / 1000)
}

const dayKey = (t: number): string => {
  const date = new Date(t)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

type Row = UsageRequestRow & { projectId: string | null; title: string; ttft: number | null }

function totalsOf(rows: readonly Row[]): UsageTotals {
  const totals: UsageTotals = { requests: 0, failures: 0, stopped: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, unpriced: 0, timed: 0, ttftSum: 0, speed: null }
  const speeds: number[] = []
  for (const row of rows) {
    totals.requests += 1
    if (row.stopReason === 'error') totals.failures += 1
    if (row.stopReason === 'aborted') totals.stopped += 1
    totals.input += row.input
    totals.output += row.output
    totals.cacheRead += row.cacheRead
    totals.cacheWrite += row.cacheWrite
    totals.tokens += row.input + row.output + row.cacheRead + row.cacheWrite
    totals.cost += row.cost
    if (!row.costFromProvider && row.cost === 0 && row.input + row.output + row.cacheRead + row.cacheWrite > 0) totals.unpriced += 1
    if (row.ttft !== null) { totals.timed += 1; totals.ttftSum += row.ttft }
    const speed = decodeSpeed(row)
    if (speed !== null) speeds.push(speed)
  }
  totals.speed = median(speeds)
  return totals
}

function bucketRows(rows: readonly Row[], bucket: Exclude<UsageBucket, 'auto'>): UsageBucketRow[] {
  const map = new Map<number, Row[]>()
  for (const row of rows) {
    const key = startOf(row.ts, bucket)
    const list = map.get(key)
    if (list === undefined) map.set(key, [row])
    else list.push(row)
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, list]) => {
      const totals = totalsOf(list)
      return {
        t,
        requests: totals.requests,
        failures: totals.failures,
        stopped: totals.stopped,
        input: totals.input,
        output: totals.output,
        cacheRead: totals.cacheRead,
        cacheWrite: totals.cacheWrite,
        tokens: totals.tokens,
        cost: totals.cost,
        unpriced: totals.unpriced,
        timed: totals.timed,
        ttftSum: totals.ttftSum,
        speed: totals.speed
      }
    })
}

const SERIES_KINDS: UsageSeriesKind[] = ['model', 'provider', 'project', 'type']

function seriesOf(rows: readonly Row[], bucket: Exclude<UsageBucket, 'auto'>): UsageSeries[] {
  const out: UsageSeries[] = []
  for (const kind of SERIES_KINDS) {
    const groups = new Map<string, { label: string; points: Map<number, UsageSeriesPoint> }>()
    for (const row of rows) {
      const key = kind === 'model' ? `${row.provider ?? ''}/${row.model ?? ''}` : kind === 'provider' ? row.provider ?? '' : kind === 'project' ? row.projectId ?? '' : row.kind
      const label = kind === 'model' ? row.model ?? '未知模型' : kind === 'provider' ? row.provider ?? '未知供应商' : kind === 'project' ? row.projectId ?? '未归属' : typeLabel(row.kind)
      let group = groups.get(key)
      if (group === undefined) {
        group = { label, points: new Map() }
        groups.set(key, group)
      }
      const t = startOf(row.ts, bucket)
      const point = group.points.get(t) ?? { t, tokens: 0, cost: 0, requests: 0 }
      point.tokens += row.input + row.output + row.cacheRead + row.cacheWrite
      point.cost += row.cost
      point.requests += 1
      group.points.set(t, point)
    }
    for (const [key, group] of groups) {
      out.push({ key: `${kind}:${key}`, label: group.label, kind, points: [...group.points.values()].sort((a, b) => a.t - b.t) })
    }
  }
  return out
}

const typeLabel = (kind: string): string => {
  if (kind === 'main') return '主对话'
  if (kind === 'compaction') return '压缩摘要'
  if (kind === 'summary') return '分支摘要'
  if (kind === 'tool') return '工具'
  if (kind === 'aux_title') return '标题生成'
  return kind
}

function modelsOf(rows: readonly Row[]): UsageModelSpeed[] {
  const groups = new Map<string, Row[]>()
  for (const row of rows) {
    const key = `${row.provider ?? ''}/${row.model ?? ''}`
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [row])
    else list.push(row)
  }
  return [...groups.entries()].map(([key, list]) => {
    const speeds: number[] = []
    const ttfts: number[] = []
    for (const row of list) {
      if (row.ttft !== null) ttfts.push(row.ttft)
      if (row.output >= 100) {
        const speed = decodeSpeed(row)
        if (speed !== null) speeds.push(speed)
      }
    }
    return {
      key,
      label: list[0]?.model ?? '未知模型',
      requests: list.length,
      timed: speeds.length,
      speed: median(speeds),
      ttft: median(ttfts)
    }
  }).sort((a, b) => (b.speed ?? -1) - (a.speed ?? -1))
}

function daysOf(rows: readonly Row[]): UsageDay[] {
  const map = new Map<string, UsageDay>()
  for (const row of rows) {
    const day = dayKey(row.ts)
    const entry = map.get(day) ?? { day, tokens: 0, requests: 0, cost: 0 }
    entry.tokens += row.input + row.output + row.cacheRead + row.cacheWrite
    entry.requests += 1
    entry.cost += row.cost
    map.set(day, entry)
  }
  return [...map.values()].sort((a, b) => a.day.localeCompare(b.day))
}

function summary(params: UsageSummaryParams): UsageSummaryResult {
  const includeOmitted = params.includeRetryOmissions === true
  const rows = ledger!.rowsBetween(params.from, params.to, params.filters, includeOmitted)
  const from = rows.length > 0 ? Math.min(params.from, rows[0].ts) : params.from
  const bucket = params.bucket === 'auto' ? chooseBucket(from, params.to) : params.bucket
  const daysFrom = Date.now() - 53 * WEEK
  const days = daysOf(ledger!.rowsBetween(daysFrom, Date.now(), params.filters, includeOmitted))
  return {
    from,
    to: params.to,
    bucket,
    totals: totalsOf(rows),
    buckets: bucketRows(rows, bucket),
    series: seriesOf(rows, bucket),
    models: modelsOf(rows),
    days,
    pending: 0
  }
}

function sessions(params: UsageSessionsParams): UsageSessionsResult {
  const rows = (ledger!.rowsBetween(params.from, params.to, params.filters, params.includeRetryOmissions === true) as Row[])
  const groups = new Map<string, Row[]>()
  for (const row of rows) {
    const list = groups.get(row.sessionId)
    if (list === undefined) groups.set(row.sessionId, [row])
    else list.push(row)
  }
  const result: UsageSessionRow[] = [...groups.entries()].map(([sessionId, list]) => {
    let tokens = 0
    let cost = 0
    let peak = 0
    let window = 0
    for (const row of list) {
      tokens += row.input + row.output + row.cacheRead + row.cacheWrite
      cost += row.cost
      if (row.contextWindow > 0) {
        peak = Math.max(peak, (row.promptTokens / row.contextWindow) * 100)
        window = row.contextWindow
      }
    }
    return {
      sessionId,
      title: list[0]?.title ?? '未命名会话',
      ...(list[0]?.projectId != null ? { projectId: list[0].projectId } : {}),
      ...(list[0]?.model != null ? { model: list[0].model } : {}),      requests: list.length,
      tokens,
      cost,
      peak: window > 0 ? Math.round(peak) : null,
      window: window > 0 ? window : null,
      series: list.slice(-120).map((row) => ({ t: row.ts, tokens: row.input + row.output + row.cacheRead + row.cacheWrite }))
    }
  })
  return { sessions: result.sort((a, b) => b.tokens - a.tokens).slice(0, 100), pending: 0 }
}

function exportCsv(params: UsageExportParams): { csv: string; rows: number } {
  const rows = ledger!.rowsBetween(params.from, params.to, params.filters, params.includeRetryOmissions === true) as Row[]
  const header = ['时间', '会话', '项目', '类型', '供应商', '模型', '输入', '输出', '缓存读', '缓存写', '费用', '停止原因', '耗时ms', '首字ms']
  const escape = (value: string): string => `"${value.replace(/"/g, '""')}"`
  const lines = [header.join(',')]
  for (const row of rows) {
    lines.push([
      new Date(row.ts).toISOString(), escape(row.title), escape(row.projectId ?? ''), typeLabel(row.kind),
      escape(row.provider ?? ''), escape(row.model ?? ''), row.input, row.output, row.cacheRead, row.cacheWrite,
      row.cost.toFixed(6), escape(row.stopReason ?? ''), row.durationMs ?? '', row.ttft ?? ''
    ].join(','))
  }
  return { csv: lines.join('\n'), rows: rows.length }
}

function handle(request: UsageWorkerRequest): void {
  try {
    if (request.op === 'rebuild') {
      ledger?.close()
      ledger = undefined
      for (const suffix of ['', '-wal', '-shm']) {
        try { unlinkSync(ledgerPath + suffix) } catch { /* 不存在 */ }
      }
      ledger = new UsageLedger(ledgerPath)
      parentPort!.postMessage({ id: request.id, result: { ok: true } } satisfies UsageWorkerResponse)
      return
    }
    ledger ??= new UsageLedger(ledgerPath)
    if (request.op === 'timing' && request.timing !== undefined) {
      ledger.recordTiming(request.timing.sessionId, request.timing.ts, request.timing.ttft)
      parentPort!.postMessage({ id: request.id, result: { ok: true } } satisfies UsageWorkerResponse)
      return
    }
    const { pending } = sync(request.descriptors, request.windows)
    const result = request.op === 'summary'
      ? { ...summary(request.params as UsageSummaryParams), pending }
      : request.op === 'sessions'
        ? { ...sessions(request.params as UsageSessionsParams), pending }
        : exportCsv(request.params as UsageExportParams)
    parentPort!.postMessage({ id: request.id, result } satisfies UsageWorkerResponse)
  } catch (error) {
    parentPort!.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies UsageWorkerResponse)
  }
}

parentPort!.on('message', (request: UsageWorkerRequest) => handle(request))
