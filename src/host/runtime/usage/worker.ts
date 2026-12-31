/**
 * 用量 worker：独占派生账本；按会话修订增量提取转录，聚合汇总 / 会话。
 * Host 事件侧的首字耗时经 op=timing 写入（按会话 + 请求时间戳，不依赖条目 id）。
 */
import { readdirSync, readFileSync, statSync, unlinkSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import type {
  UsageBucket, UsageBucketRow, UsageDay, UsageModelSpeed,
  UsageSeries, UsageSeriesKind, UsageSeriesPoint, UsageSessionsParams,
  UsageSessionsResult, UsageSummaryParams, UsageSummaryResult, UsageTotals
} from '../../../protocol'
import { findPiTranscriptFile, PI_AGENT_DIR_NAME, piSubagentsDir, readSessionBranch } from '../../kernel/transcript'
import { extractSessionUsage } from './extract'
import { UsageLedger, type RequestDbRow } from './ledger'
import { buildSessionsResult } from './sessions-overview'

export interface UsageDescriptor {
  id: string
  title: string
  projectId?: string
  projectName?: string
  workspaceCwd?: string
  cwd: string
}

export interface UsageWorkerRequest {
  id: number
  op: 'summary' | 'sessions' | 'rebuild' | 'timing'
  descriptors: UsageDescriptor[]
  windows: Record<string, number>
  params?: UsageSummaryParams | UsageSessionsParams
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

/** 列出父会话目录下的全部子转录文件（只读扫描，不触发索引旁置或修改） */
function listSubagentTranscriptFiles(parentSessionId: string): string[] {
  const dir = join(piSubagentsDir(join(root, PI_AGENT_DIR_NAME)), parentSessionId)
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => join(dir, entry.name))
    .sort()
}

function readTranscriptHeader(file: string, fallbackCwd: string): { id: string; cwd: string } {
  const firstLine = readFileSync(file, 'utf8').split('\n', 1)[0] ?? ''
  const parsed = JSON.parse(firstLine) as { type?: unknown; id?: unknown; cwd?: unknown } | null
  if (parsed?.type !== 'session' || typeof parsed.id !== 'string' || parsed.id === '') {
    throw new Error(`子会话转录头损坏：${file}`)
  }
  return { id: parsed.id, cwd: typeof parsed.cwd === 'string' && parsed.cwd !== '' ? parsed.cwd : fallbackCwd }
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
      const meta = {
        sessionId: descriptor.id,
        title: descriptor.title,
        ...(descriptor.projectId !== undefined ? { projectId: descriptor.projectId } : {}),
        ...(descriptor.projectName !== undefined ? { projectName: descriptor.projectName } : {}),
        ...(descriptor.workspaceCwd !== undefined ? { workspaceCwd: descriptor.workspaceCwd } : {})
      }
      const childFiles = listSubagentTranscriptFiles(descriptor.id)
      const revision = [revisionOf(file), ...childFiles.map(revisionOf)].join('\n')
      if (ledger!.revision(descriptor.id) === revision) {
        ledger!.updateMeta(meta)
        continue
      }
      const entries = readSessionBranch(file, descriptor.cwd, descriptor.id)
      const extracted = extractSessionUsage(descriptor.id, entries, windows)
      // 直接扫描子转录真实请求行（跳过父转录里的聚合摘要），同时覆盖前后台、嵌套子智能体与技能 fork
      let childFailed = false
      for (const childFile of childFiles) {
        try {
          const header = readTranscriptHeader(childFile, descriptor.cwd)
          const childEntries = readSessionBranch(childFile, header.cwd, header.id)
          const childExtracted = extractSessionUsage(descriptor.id, childEntries, windows, {
            entryIdPrefix: `${header.id}:`,
            mainKind: 'subagent',
            includePrompts: false,
            includeActive: false
          })
          extracted.requests.push(...childExtracted.requests)
          extracted.tools.push(...childExtracted.tools)
          extracted.skills.push(...childExtracted.skills)
          if (childExtracted.lastTs > extracted.lastTs) extracted.lastTs = childExtracted.lastTs
        } catch (childError) {
          childFailed = true
          pending += 1
          process.stderr.write(`[usage] 同步子会话失败 ${descriptor.id} (${childFile})：${childError instanceof Error ? childError.message : String(childError)}\n`)
        }
      }
      // 单份子转录损坏时不锁定 revision，以便修复后下次同步自动补齐
      ledger!.syncSession(meta, childFailed ? '' : revision, extracted)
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

type Row = RequestDbRow

const folderLabel = (cwd: string | null): string | null => {
  if (cwd === null || cwd === '') return null
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  const slash = normalized.lastIndexOf('/')
  return (slash >= 0 ? normalized.slice(slash + 1) : normalized) || cwd
}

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
      const label = kind === 'model'
        ? row.model ?? '未知模型'
        : kind === 'provider'
          ? row.provider ?? '未知供应商'
          : kind === 'project'
            ? row.projectName ?? folderLabel(row.workspaceCwd) ?? row.projectId ?? '未归属'
            : typeLabel(row.kind)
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
  if (kind === 'subagent') return '子智能体'
  if (kind === 'compaction') return '压缩摘要'
  if (kind === 'summary') return '分支摘要'
  if (kind === 'tool') return '工具'
  if (kind === 'aux_title') return '标题生成'
  if (kind === 'aux_web_search') return '联网搜索'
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
  // 「全部」的 params.from 是 0；桶粒度按最早一条请求的实际跨度选，不能拿 1970 当起点。
  const from = params.from > 0 ? params.from : (rows[0]?.ts ?? params.to)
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
  return buildSessionsResult(ledger!, params)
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
      : { ...sessions(request.params as UsageSessionsParams), pending }
    parentPort!.postMessage({ id: request.id, result } satisfies UsageWorkerResponse)
  } catch (error) {
    parentPort!.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies UsageWorkerResponse)
  }
}

parentPort!.on('message', (request: UsageWorkerRequest) => handle(request))
