/** 用量账本的 wire 契约（设置页「用量」）。账本是转录派生物，可重建。 */

export type UsageBucket = 'hour' | 'day' | 'week' | 'auto'

export interface UsageFilters {
  provider?: string
  model?: string
  projectId?: string
}

export interface UsageSummaryParams {
  from: number
  to: number
  bucket: UsageBucket
  filters: UsageFilters
  /** 关 = 把重试省略的失败尝试从请求/失败里去掉（默认开） */
  includeRetryOmissions?: boolean
}

export interface UsageTotals {
  requests: number
  failures: number
  stopped: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  tokens: number
  cost: number
  unpriced: number
  timed: number
  ttftSum: number
  /** 每请求 output/(duration−ttft) 的中位数（token/秒），样本不足为 null */
  speed: number | null
}

export interface UsageBucketRow {
  t: number
  requests: number
  failures: number
  stopped: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  tokens: number
  cost: number
  unpriced: number
  timed: number
  ttftSum: number
  speed: number | null
}

export type UsageSeriesKind = 'model' | 'provider' | 'project' | 'type'

export interface UsageSeriesPoint {
  t: number
  tokens: number
  cost: number
  requests: number
}

export interface UsageSeries {
  key: string
  label: string
  kind: UsageSeriesKind
  points: UsageSeriesPoint[]
}

export interface UsageModelSpeed {
  key: string
  label: string
  requests: number
  timed: number
  speed: number | null
  ttft: number | null
}

export interface UsageDay {
  /** 本地日期 YYYY-MM-DD */
  day: string
  tokens: number
  requests: number
  cost: number
}

export interface UsageSummaryResult {
  from: number
  to: number
  bucket: Exclude<UsageBucket, 'auto'>
  totals: UsageTotals
  buckets: UsageBucketRow[]
  series: UsageSeries[]
  models: UsageModelSpeed[]
  days: UsageDay[]
  /** 尚未同步完成的会话数（首次回填时 > 0） */
  pending: number
}

export interface UsageSessionsParams {
  from: number
  to: number
  filters: UsageFilters
  includeRetryOmissions?: boolean
}

export interface UsageSessionRow {
  sessionId: string
  title: string
  projectId?: string
  projectName?: string
  cwd?: string
  provider?: string
  model?: string
  servedModel?: string
  thinkingLevel?: string
  lastTs?: number
  activeMs?: number
  prompts?: number
  replies?: number
  toolCalls?: number
  requests: number
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  tokens: number
  cost: number
  unpriced?: number
  peak: number | null
  window: number | null
  series: Array<{ t: number; tokens: number }>
}

export interface UsageSessionBreakdownItem {
  key: string
  label: string
  filterValue?: string
  tokens: number
  cost: number
  unpriced: number
}

export interface UsageSessionDayPoint {
  day: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  tokens: number
  cost: number
  sessions: number
  messages: number
  activeMs: number
}

export interface UsageSessionShape {
  edges: number[]
  counts: number[]
  total: number
}

export interface UsageSessionToolStat {
  name: string
  category: string
  calls: number
  sessions: number
}

export interface UsageSessionToolWeek {
  start: string
  calls: Record<string, number>
}

export interface UsageSessionSkillStat {
  name: string
  calls: number
  sessions: number
  last: string
  projects: Array<{ key: string; name: string; calls: number }>
}

export interface UsageSessionsOverview {
  count: number
  medianTokens: number
  p90Tokens: number
  totals: {
    requests: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    tokens: number
    cost: number
    unpriced: number
    activeMs: number
    activeDays: number
  }
  days: UsageSessionDayPoint[]
  hours: number[][]
  projects: UsageSessionBreakdownItem[]
  models: UsageSessionBreakdownItem[]
  top: {
    tokens: UsageSessionRow[]
    cost: UsageSessionRow[]
    active: UsageSessionRow[]
  }
  shape: {
    messages: UsageSessionShape
    minutes: UsageSessionShape
    autonomy: UsageSessionShape
  }
  tools: {
    calls: number
    sessions: number
    top: UsageSessionToolStat[]
    categories: UsageSessionToolStat[]
    weeks: UsageSessionToolWeek[]
  }
  skills: {
    calls: number
    count: number
    top: UsageSessionSkillStat[]
  }
}

export interface UsageSessionsResult {
  sessions: UsageSessionRow[]
  pending: number
  overview?: UsageSessionsOverview
}

export interface UsageRebuildResult {
  ok: true
}

/** 账本请求行（worker 内部聚合共用） */
export interface UsageRequestRow {
  sessionId: string
  entryId: string
  ts: number
  kind: string
  provider: string | null
  model: string | null
  requestedModel?: string | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number
  costFromProvider: boolean
  stopReason: string | null
  durationMs: number | null
  promptTokens: number
  contextWindow: number
  omitted: boolean
}
