/**
 * 设置 · 用量：统计（KPI / 趋势 / 模型速度 / 热力图）与会话（每会话峰值 + 走势）。
 * 数据来自 Host 可重建账本（usage.summary / sessions / export）；范围按本地时区算好再传。
 * 新依赖只有日期选择器（shadcn Calendar + React DayPicker），图表手写 SVG。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ProjectSummary, UsageSessionRow, UsageSummaryResult } from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TrendChart, type TrendSeries } from '@/components/charts/TrendChart'
import { ContextDialog } from '@/components/context/ContextDialog'
import { useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'
import { Download, RotateCw } from 'lucide-react'
import { bucketLabel, formatCost, formatPercent, formatTokens, heatLevels, heatmapWeeks, rangeOf, type UsageRangeKey } from './usage-view'

type Tab = 'stats' | 'sessions'
type Metric = 'tokens' | 'cost' | 'requests' | 'cache' | 'speed'
type Split = 'model' | 'provider' | 'project' | 'type'

const RANGES: Array<{ key: UsageRangeKey; label: string }> = [
  { key: 'today', label: '今天' },
  { key: '24h', label: '24 小时' },
  { key: '7d', label: '7 天' },
  { key: '30d', label: '30 天' },
  { key: 'all', label: '全部' }
]

const METRICS: Array<{ key: Metric; label: string }> = [
  { key: 'tokens', label: 'Token' },
  { key: 'cost', label: '费用' },
  { key: 'requests', label: '请求' },
  { key: 'cache', label: '缓存命中率' },
  { key: 'speed', label: '输出速度' }
]

const SPLITS: Array<{ key: Split; label: string }> = [
  { key: 'model', label: '模型' },
  { key: 'provider', label: '供应商' },
  { key: 'project', label: '项目' },
  { key: 'type', label: '类型' }
]

const seriesColor = (index: number): string => `var(--chart-${(index % 7) + 1})`

export function UsageSection() {
  const [tab, setTab] = useState<Tab>('stats')
  const [range, setRange] = useState<UsageRangeKey>('7d')
  const [custom, setCustom] = useState<[Date, Date] | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [projectId, setProjectId] = useState('')
  const [metric, setMetric] = useState<Metric>('tokens')
  const [split, setSplit] = useState<Split>('model')
  const [mode, setMode] = useState<'bar' | 'line'>('bar')
  const [includeOmissions, setIncludeOmissions] = useState(true)
  const [summary, setSummary] = useState<UsageSummaryResult | null>(null)
  const [sessions, setSessions] = useState<UsageSessionRow[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [sessionProject, setSessionProject] = useState('')
  const [openSession, setOpenSession] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  const engineModels = useEngineStore((s) => s.models)
  const projects = useProjectStore((s) => s.projects)
  const now = useMemo(() => Date.now(), [tick, range, custom])
  const selected = useMemo(() => rangeOf(range, now, custom), [range, now, custom])
  const filters = useMemo(
    () => ({ ...(provider !== '' ? { provider } : {}), ...(model !== '' ? { model } : {}), ...(projectId !== '' ? { projectId } : {}) }),
    [provider, model, projectId]
  )

  const fetchSummary = useCallback(async () => {
    setLoading(true)
    try {
      const data = await window.cogent.engineRequest('usage.summary', {
        from: selected.from, to: selected.to, bucket: selected.bucket, filters, includeRetryOmissions: includeOmissions
      })
      setSummary(data)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [selected.from, selected.to, selected.bucket, filters, includeOmissions])

  const fetchSessions = useCallback(async () => {
    setLoading(true)
    try {
      const data = await window.cogent.engineRequest('usage.sessions', {
        from: selected.from, to: selected.to, filters, includeRetryOmissions: includeOmissions
      })
      setSessions(data.sessions)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [selected.from, selected.to, filters, includeOmissions])

  useEffect(() => {
    if (tab === 'stats') void fetchSummary()
    else void fetchSessions()
  }, [tab, fetchSummary, fetchSessions])

  const exportCsv = async () => {
    const { csv } = await window.cogent.engineRequest('usage.export', {
      from: selected.from, to: selected.to, bucket: selected.bucket, filters, includeRetryOmissions: includeOmissions
    })
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `cogent-usage-${new Date().toISOString().slice(0, 10)}.csv`
    link.click()
    URL.revokeObjectURL(url)
  }

  const providers = [...new Set(engineModels.map((entry) => entry.provider))]
  const models = engineModels.filter((entry) => provider === '' || entry.provider === provider)
  const availableProjects: ProjectSummary[] = projects

  const trend = useMemo(() => buildTrend(summary, metric, split, mode), [summary, metric, split, mode])

  return (
    <div className="@container/settings mx-auto w-full max-w-6xl px-10 py-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-semibold tracking-tight">用量</h2>
        <span className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
          <Button variant={tab === 'stats' ? 'secondary' : 'ghost'} size="xs" onClick={() => setTab('stats')}>统计</Button>
          <Button variant={tab === 'sessions' ? 'secondary' : 'ghost'} size="xs" onClick={() => setTab('sessions')}>会话</Button>
        </span>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        {RANGES.map((entry) => (
          <Button key={entry.key} variant={range === entry.key ? 'secondary' : 'ghost'} size="xs" onClick={() => { setRange(entry.key); setCustom(null) }}>
            {entry.label}
          </Button>
        ))}
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger render={<Button variant={range === 'custom' ? 'secondary' : 'ghost'} size="xs" />}>
            {range === 'custom' && custom !== null ? selected.label : '自定义'}
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6} className="w-auto p-0">
            <div className="flex">
              <div className="flex w-32 flex-col gap-0.5 border-r bg-foreground/[0.035] p-2">
                {[
                  { label: '今天', value: [new Date(), new Date()] as [Date, Date] },
                  { label: '昨天', value: [new Date(now - 86_400_000), new Date(now - 86_400_000)] as [Date, Date] },
                  { label: '最近 7 天', value: [new Date(now - 6 * 86_400_000), new Date(now)] as [Date, Date] },
                  { label: '最近 30 天', value: [new Date(now - 29 * 86_400_000), new Date(now)] as [Date, Date] }
                ].map((preset) => (
                  <Button key={preset.label} variant="ghost" size="xs" className="justify-start" onClick={() => { setCustom(preset.value); setRange('custom'); setPickerOpen(false) }}>
                    {preset.label}
                  </Button>
                ))}
              </div>
              <div>
                <Calendar
                  mode="range"
                  selected={custom === null ? undefined : { from: custom[0], to: custom[1] }}
                  onSelect={(next) => {
                    if (next?.from === undefined) return
                    const value: [Date, Date] = [next.from, next.to ?? next.from]
                    setCustom(value)
                    setRange('custom')
                    if (next.to !== undefined) setPickerOpen(false)
                  }}
                  defaultMonth={custom?.[0] ?? new Date(now)}
                />
                <div className="flex items-center justify-between border-t px-3 py-2 text-xs text-muted-foreground">
                  <span>{custom === null ? '选择起止日期' : selected.label}</span>
                  <Button variant="ghost" size="xs" onClick={() => { setCustom(null); setRange('7d'); setPickerOpen(false) }}>清除</Button>
                </div>
              </div>
            </div>
          </PopoverContent>
        </Popover>
        <Button variant="ghost" size="xs" className="ml-auto" onClick={() => { setTick((value) => value + 1); if (tab === 'stats') void fetchSummary(); else void fetchSessions() }}>
          <RotateCw className={cn(loading && 'animate-spin')} />
          刷新
        </Button>
        <Button variant="outline" size="xs" onClick={() => void exportCsv()}>
          <Download />
          导出 CSV
        </Button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Select value={provider === '' ? 'all' : provider} onValueChange={(value) => { setProvider(value == null || value === 'all' ? '' : value); setModel('') }}>
          <SelectTrigger className="w-36" aria-label="供应商"><SelectValue /></SelectTrigger>
          <SelectContent align="start"><SelectGroup>
            <SelectItem value="all">全部供应商</SelectItem>
            {providers.map((entry) => <SelectItem key={entry} value={entry}>{entry}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        <Select value={model === '' ? 'all' : model} onValueChange={(value) => setModel(value == null || value === 'all' ? '' : value)}>
          <SelectTrigger className="w-40" aria-label="模型"><SelectValue /></SelectTrigger>
          <SelectContent align="start"><SelectGroup>
            <SelectItem value="all">全部模型</SelectItem>
            {models.map((entry) => <SelectItem key={`${entry.provider}/${entry.id}`} value={entry.id}>{entry.name}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        <Select value={projectId === '' ? 'all' : projectId} onValueChange={(value) => setProjectId(value == null || value === 'all' ? '' : value)}>
          <SelectTrigger className="w-36" aria-label="项目"><SelectValue /></SelectTrigger>
          <SelectContent align="start"><SelectGroup>
            <SelectItem value="all">全部项目</SelectItem>
            {availableProjects.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        <span className="ml-auto text-xs text-muted-foreground">主对话、压缩摘要与标题生成都计入 · 目录估价带 ≈</span>
      </div>

      {error !== null ? (
        <div className="mt-8 rounded-xl border px-5 py-10 text-center text-sm text-muted-foreground">{error}</div>
      ) : tab === 'stats' ? (
        <Stats summary={summary} trend={trend} metric={metric} split={split} mode={mode} onMetric={setMetric} onSplit={setSplit} onMode={setMode} includeOmissions={includeOmissions} onIncludeOmissions={setIncludeOmissions} />
      ) : (
        <Sessions
          sessions={sessions}
          search={search}
          project={sessionProject}
          projects={availableProjects}
          onSearch={setSearch}
          onProject={setSessionProject}
          onOpen={setOpenSession}
        />
      )}

      <ContextDialog open={openSession !== null} onOpenChange={(next) => { if (!next) setOpenSession(null) }} sessionId={openSession} />
    </div>
  )
}

function buildTrend(summary: UsageSummaryResult | null, metric: Metric, split: Split, mode: 'bar' | 'line') {
  if (summary === null) return null
  const labels = summary.buckets.map((bucket) => bucket.t)
  const format = (value: number) => (metric === 'cost' ? formatCost(value) : metric === 'requests' ? String(Math.round(value)) : metric === 'cache' || metric === 'speed' ? formatPercent(value) : formatTokens(value))
  if (metric === 'cache' || metric === 'speed') {
    return {
      labels,
      series: [{ key: metric, label: metric === 'cache' ? '缓存命中率' : '输出速度', color: 'var(--chart-5)', values: summary.buckets.map((bucket) => metric === 'cache' ? (bucket.cacheRead + bucket.input + bucket.cacheWrite > 0 ? (bucket.cacheRead / (bucket.cacheRead + bucket.input + bucket.cacheWrite)) * 100 : 0) : bucket.speed ?? 0) }] satisfies TrendSeries[],
      mode: 'line' as const,
      format,
      labelFormat: (t: number) => bucketLabel(t, summary.bucket)
    }
  }
  if (mode === 'line') {
    return {
      labels,
      series: [{ key: metric, label: METRICS.find((entry) => entry.key === metric)?.label ?? metric, color: 'var(--chart-7)', values: summary.buckets.map((bucket) => metric === 'tokens' ? bucket.tokens : metric === 'cost' ? bucket.cost : bucket.requests) }] satisfies TrendSeries[],
      mode,
      format,
      labelFormat: (t: number) => bucketLabel(t, summary.bucket)
    }
  }
  const groups = summary.series.filter((series) => series.kind === split)
  const totals = groups.map((group) => ({ group, total: group.points.reduce((sum, point) => sum + (metric === 'tokens' ? point.tokens : metric === 'cost' ? point.cost : point.requests), 0) })).sort((a, b) => b.total - a.total)
  const top = totals.slice(0, 7)
  const rest = totals.slice(7)
  const series: TrendSeries[] = top.map((entry, index) => ({
    key: entry.group.key,
    label: entry.group.label,
    color: seriesColor(index),
    values: labels.map((t) => entry.group.points.find((point) => point.t === t)?.[metric === 'tokens' ? 'tokens' : metric === 'cost' ? 'cost' : 'requests'] ?? 0)
  }))
  if (rest.length > 0) {
    series.push({
      key: 'other',
      label: '其他',
      color: 'color-mix(in oklab, var(--foreground) 25%, transparent)',
      values: labels.map((t) => rest.reduce((sum, entry) => sum + (entry.group.points.find((point) => point.t === t)?.[metric === 'tokens' ? 'tokens' : metric === 'cost' ? 'cost' : 'requests'] ?? 0), 0))
    })
  }
  return { labels, series, mode, format, labelFormat: (t: number) => bucketLabel(t, summary.bucket) }
}

function Stats({
  summary, trend, metric, split, mode, onMetric, onSplit, onMode, includeOmissions, onIncludeOmissions
}: {
  summary: UsageSummaryResult | null
  trend: ReturnType<typeof buildTrend>
  metric: Metric
  split: Split
  mode: 'bar' | 'line'
  onMetric: (metric: Metric) => void
  onSplit: (split: Split) => void
  onMode: (mode: 'bar' | 'line') => void
  includeOmissions: boolean
  onIncludeOmissions: (value: boolean) => void
}) {
  if (summary === null) return <div className="mt-8 flex h-40 items-center justify-center text-sm text-muted-foreground">读取中…</div>
  const totals = summary.totals
  const success = totals.stopped >= totals.requests ? null : (1 - totals.failures / Math.max(1, totals.requests - totals.stopped)) * 100
  const cachePct = totals.cacheRead + totals.input + totals.cacheWrite > 0 ? (totals.cacheRead / (totals.cacheRead + totals.input + totals.cacheWrite)) * 100 : null
  const rank = rankRows(summary, split, metric)
  const maxRank = Math.max(1, ...rank.map((row) => row.tokens))

  return (
    <>
      <div className="mt-7 grid grid-cols-1 gap-3 @[560px]:grid-cols-3">
        <Kpi label="Token" value={formatTokens(totals.tokens)} sub={`输入 ${formatTokens(totals.input)} · 输出 ${formatTokens(totals.output)}`} foot={`缓存 ${formatTokens(totals.cacheRead + totals.cacheWrite)}`} />
        <Kpi label="请求" value={String(totals.requests)} sub={success === null ? '—' : `成功率 ${success.toFixed(1)}%`} foot={<><span className="text-destructive">{totals.failures} 次失败</span> · 已停止 {totals.stopped} 次</>} />
        <Kpi label="费用" value={<>{totals.unpriced > 0 ? '≈' : ''}{formatCost(totals.cost)}</>} sub="目录估价" foot={`${totals.unpriced} 个请求无定价`} />
        <Kpi label="缓存命中率" value={formatPercent(cachePct)} bar={cachePct ?? 0} foot={`${formatTokens(totals.cacheRead)} 来自缓存 · ${formatTokens(totals.input + totals.cacheWrite)} 新增`} />
        <Kpi className="@[560px]:col-span-2" label="输出速度" value={<>{(totals.speed ?? 0).toFixed(0)}<small className="ml-1 text-xs font-normal text-muted-foreground">token/秒</small></>} foot={`${totals.timed} 次计时 · 首字平均 ${totals.timed > 0 ? (totals.ttftSum / totals.timed / 1000).toFixed(1) : '—'} 秒`} />
      </div>
      <div className="mt-6 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">趋势</h3>
        <span className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
          {METRICS.map((entry) => <Button key={entry.key} variant={metric === entry.key ? 'secondary' : 'ghost'} size="xs" onClick={() => onMetric(entry.key)}>{entry.label}</Button>)}
        </span>
        <span className="ml-auto inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
          <Button variant={mode === 'bar' ? 'secondary' : 'ghost'} size="xs" onClick={() => onMode('bar')} disabled={metric === 'cache' || metric === 'speed'}>柱</Button>
          <Button variant={mode === 'line' ? 'secondary' : 'ghost'} size="xs" onClick={() => onMode('line')}>线</Button>
        </span>
        <span className="text-xs text-muted-foreground">拆分</span>
        <span className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
          {SPLITS.map((entry) => <Button key={entry.key} variant={split === entry.key ? 'secondary' : 'ghost'} size="xs" disabled={metric === 'cache' || metric === 'speed'} onClick={() => onSplit(entry.key)}>{entry.label}</Button>)}
        </span>
      </div>
      <div className="mt-3 rounded-xl border bg-card p-5">
        {trend !== null && <TrendChart labels={trend.labels} series={trend.series} mode={trend.mode} format={trend.format} labelFormat={trend.labelFormat} />}
        <div className="mt-5 flex items-baseline justify-between gap-3 text-xs text-muted-foreground">
          <span><b className="mr-1 text-sm font-semibold text-foreground">按{splitLabel(split)}</b>前 7 个系列独立着色，其余并入「其他」</span>
          <span>条长 = 占当前范围的 {metricLabel(metric)}</span>
        </div>
        <div className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 @[560px]:grid-cols-2">
          {rank.map((row) => (
            <div key={row.key} className="flex min-w-0 flex-col gap-1 py-1.5">
              <div className="flex items-center gap-2 text-sm">
                <span className="size-2 shrink-0 rounded-[3px]" style={{ background: row.color }} />
                <span className="min-w-0 flex-1 truncate font-medium">{row.label}</span>
                <span className="shrink-0 font-semibold tabular-nums">{formatTokens(row.tokens)}</span>
              </div>
              <div className="ml-4 h-1 overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full" style={{ width: `${Math.max(1, (row.tokens / maxRank) * 100)}%`, background: row.color }} />
              </div>
              <span className="ml-4 truncate text-xs text-muted-foreground">{row.meta}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="mt-6 flex items-center gap-3">
        <h3 className="text-sm font-semibold">模型速度</h3>
        <label className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={includeOmissions} onChange={(event) => onIncludeOmissions(event.target.checked)} />
          含重试的失败尝试
        </label>
      </div>
      <div className="mt-3 overflow-hidden rounded-xl border bg-card">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th className="px-4 py-2.5 text-left font-medium">模型</th>
              <th className="px-4 py-2.5 text-right font-medium">输出速度 ↓</th>
              <th className="px-4 py-2.5 text-right font-medium">首字耗时</th>
              <th className="px-4 py-2.5 text-right font-medium">请求数</th>
            </tr>
          </thead>
          <tbody>
            {summary.models.map((entry) => (
              <tr key={entry.key} className="border-t border-border/70">
                <td className="px-4 py-2.5">{entry.label}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{entry.speed === null ? '—' : `${Math.round(entry.speed)} token/秒`}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{entry.ttft === null ? '—' : `${(entry.ttft / 1000).toFixed(1)} 秒`}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{entry.requests}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Heatmap summary={summary} />
    </>
  )
}

function Kpi({ label, value, sub, foot, bar, className }: { label: string; value: React.ReactNode; sub?: React.ReactNode; foot?: React.ReactNode; bar?: number; className?: string }) {
  return (
    <div className={cn('rounded-xl border bg-card px-5 py-4', className)}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      {bar !== undefined && <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-chart-5" style={{ width: `${Math.min(100, bar)}%` }} /></div>}
      {sub !== undefined && <div className="mt-1 text-xs text-muted-foreground">{sub}</div>}
      {foot !== undefined && <div className="mt-1 text-xs text-muted-foreground">{foot}</div>}
    </div>
  )
}

function Heatmap({ summary }: { summary: UsageSummaryResult }) {
  const [metric, setMetric] = useState<'tokens' | 'requests' | 'cost'>('tokens')
  const days = useMemo(() => heatmapWeeks(summary.days, Date.now()), [summary.days])
  const { level } = heatLevels(summary.days, metric)
  return (
    <div className="mt-6">
      <div className="flex items-center gap-3">
        <h3 className="text-sm font-semibold">用量热力图</h3>
        <span className="text-xs text-muted-foreground">最近 53 周的每日用量</span>
        <span className="ml-auto inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
          {(['tokens', 'requests', 'cost'] as const).map((key) => (
            <Button key={key} variant={metric === key ? 'secondary' : 'ghost'} size="xs" onClick={() => setMetric(key)}>
              {key === 'tokens' ? 'Token' : key === 'requests' ? '请求' : '费用'}
            </Button>
          ))}
        </span>
      </div>
      <div className="mt-3 overflow-hidden rounded-xl border bg-card p-5">
        <div className="flex gap-2">
          <div className="flex flex-col justify-between py-5 text-xs text-muted-foreground">
            <span>周一</span><span>周三</span><span>周五</span><span>周日</span>
          </div>
          <div className="flex flex-1 gap-[3px]">
            {days.map((week, index) => (
              <div key={index} className="flex flex-1 flex-col gap-[3px]">
                {week.map((day) => {
                  const value = day[metric]
                  const tier = level(value)
                  return (
                    <span
                      key={day.day}
                      className="aspect-square w-full rounded-[2.5px]"
                      style={{ background: tier === 0 ? 'color-mix(in oklab, var(--foreground) 8%, transparent)' : `color-mix(in oklab, var(--chrome-accent) ${18 + tier * 20}%, var(--popover))` }}
                      title={`${day.day} · ${formatTokens(day.tokens)} token · ${day.requests} 次`}
                    />
                  )
                })}
              </div>
            ))}
          </div>
        </div>
        <div className="mt-2 flex items-center justify-end gap-1 text-xs text-muted-foreground">
          <span>少</span>
          {[0, 1, 2, 3, 4].map((tier) => (
            <span key={tier} className="size-2.5 rounded-[2.5px]" style={{ background: tier === 0 ? 'color-mix(in oklab, var(--foreground) 8%, transparent)' : `color-mix(in oklab, var(--chrome-accent) ${18 + tier * 20}%, var(--popover))` }} />
          ))}
          <span>多</span>
        </div>
      </div>
    </div>
  )
}

function rankRows(summary: UsageSummaryResult, split: Split, metric: Metric) {
  const groups = summary.series.filter((series) => series.kind === split)
  return groups.map((group, index) => {
    const totalTokens = group.points.reduce((sum, point) => sum + point.tokens, 0)
    const totalCost = group.points.reduce((sum, point) => sum + point.cost, 0)
    const totalRequests = group.points.reduce((sum, point) => sum + point.requests, 0)
    return {
      key: group.key,
      label: group.label,
      tokens: metric === 'tokens' ? totalTokens : metric === 'cost' ? totalCost : totalRequests,
      color: seriesColor(index),
      meta: `${totalRequests} 请求 · ${formatCost(totalCost)}`
    }
  }).sort((a, b) => b.tokens - a.tokens).slice(0, 8)
}

function splitLabel(split: Split): string {
  return SPLITS.find((entry) => entry.key === split)?.label ?? '模型'
}

function metricLabel(metric: Metric): string {
  return METRICS.find((entry) => entry.key === metric)?.label ?? 'Token'
}

function Sessions({ sessions, search, project, projects, onSearch, onProject, onOpen }: {
  sessions: UsageSessionRow[] | null
  search: string
  project: string
  projects: ProjectSummary[]
  onSearch: (value: string) => void
  onProject: (value: string) => void
  onOpen: (id: string) => void
}) {
  if (sessions === null) return <div className="mt-8 flex h-40 items-center justify-center text-sm text-muted-foreground">读取中…</div>
  const filtered = sessions.filter((session) =>
    (search === '' || session.title.toLowerCase().includes(search.toLowerCase())) &&
    (project === '' || session.projectId === project)
  )
  return (
    <>
      <div className="mt-6 flex flex-wrap items-center gap-2">
        <Input value={search} onChange={(event) => onSearch(event.target.value)} placeholder="搜索会话标题" className="w-72" />
        <Select value={project === '' ? 'all' : project} onValueChange={(value) => onProject(value == null || value === 'all' ? '' : value)}>
          <SelectTrigger className="w-36" aria-label="项目"><SelectValue /></SelectTrigger>
          <SelectContent align="start"><SelectGroup>
            <SelectItem value="all">全部项目</SelectItem>
            {projects.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        <span className="text-xs text-muted-foreground">共 {sessions.length} 个会话 · 按请求归会话 · 点击会话查看它的上下文窗口</span>
      </div>
      <div className="mt-3 overflow-hidden rounded-xl border bg-card">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th className="px-5 py-2.5 text-left font-medium">会话</th>
              <th className="px-3 py-2.5 text-right font-medium">请求</th>
              <th className="px-3 py-2.5 text-right font-medium">Token</th>
              <th className="px-3 py-2.5 text-right font-medium">费用</th>
              <th className="px-5 py-2.5 text-right font-medium">上下文峰值</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((session) => (
              <tr key={session.sessionId} className="cursor-pointer border-t border-border/70 hover:bg-muted/40" onClick={() => onOpen(session.sessionId)}>
                <td className="max-w-0 px-5 py-3">
                  <div className="truncate font-medium">{session.title}</div>
                  <div className="truncate text-xs text-muted-foreground">{session.model ?? '未知模型'}</div>
                </td>
                <td className="px-3 py-3 text-right tabular-nums">{session.requests}</td>
                <td className="px-3 py-3 text-right tabular-nums">{formatTokens(session.tokens)}</td>
                <td className="px-3 py-3 text-right tabular-nums">{formatCost(session.cost)}</td>
                <td className="px-5 py-3">
                  <div className="flex items-center justify-end gap-2">
                    <Spark points={session.series} />
                    <span className="inline-flex w-12 items-center justify-end gap-1.5 text-sm font-semibold tabular-nums">
                      {session.peak !== null && session.peak >= 75 && <span className="size-1.5 rounded-full bg-warning" />}
                      {session.peak === null ? '—' : `${session.peak}%`}
                    </span>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {filtered.length === 0 && <div className="px-5 py-10 text-center text-xs text-muted-foreground">没有匹配的会话</div>}
      </div>
    </>
  )
}

function Spark({ points }: { points: Array<{ t: number; tokens: number }> }) {
  if (points.length < 2) return <span className="text-xs text-muted-foreground">—</span>
  const peak = Math.max(1, ...points.map((point) => point.tokens))
  const step = 58 / (points.length - 1)
  const path = points.map((point, index) => `${(index * step).toFixed(1)},${(16 - (point.tokens / peak) * 14).toFixed(1)}`).join(' L')
  return (
    <svg viewBox="0 0 58 18" className="h-4 w-14 overflow-visible" aria-hidden="true">
      <polyline points={path} fill="none" stroke="var(--chart-7)" strokeWidth={1.3} strokeLinejoin="round" />
    </svg>
  )
}
