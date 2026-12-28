/**
 * 设置 · 使用统计：统计（KPI / 趋势 / 模型速度 / 热力图）与会话（看板、多维分析与最近会话）。
 * 数据来自 Host 可重建账本（usage.summary / sessions）；范围按本地时区算好再传。
 * 分段控件统一用 shadcn Tabs；筛选只列已配置 key 的供应商与模型；图表手写 SVG。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWindowMediaQuery } from '@/hooks/use-window-media-query'
import type { UsageDay, UsageSessionsResult, UsageSummaryResult } from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Checkbox } from '@/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { TrendChart, type TrendSeries } from '@/components/charts/TrendChart'
import { placeSideHover, SideHoverPortal, type SideHoverState } from '@/components/charts/hover-portal'
import { ContextDialog } from '@/components/context/ContextDialog'
import { ProviderLogo } from '@/components/ProviderLogo'
import { providerDisplayName, usableModels, useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'
import { CalendarDays, RotateCw } from 'lucide-react'
import { HeatLegend } from './HeatLegend'
import { UsageSessionsView } from './UsageSessionsView'
import {
  bucketLabel, bucketTimeline, formatCost, formatPercent, formatTokens, HEAT_WEEKDAYS, heatCellColor, heatLevels, heatmapMonths, heatmapWeeks,
  rangeOf, usageDayLabel, type UsageRangeKey
} from './usage-view'

type Tab = 'stats' | 'sessions'
type Metric = 'tokens' | 'cost' | 'requests' | 'speed'
type Split = 'model' | 'provider' | 'project' | 'type'

const RANGES: Array<{ key: Exclude<UsageRangeKey, 'custom'>; label: string }> = [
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
  const [range, setRange] = useState<UsageRangeKey>('today')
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
  const [sessionsData, setSessionsData] = useState<UsageSessionsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [openSession, setOpenSession] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  const twoMonths = useWindowMediaQuery('(min-width: 960px)')
  const engineModels = useEngineStore((s) => s.models)
  const keyConfigured = useEngineStore((s) => s.keyConfigured)
  const customProviders = useEngineStore((s) => s.customProviders)
  const projects = useProjectStore((s) => s.projects)
  const now = useMemo(() => Date.now(), [tick, range, custom])
  const selected = useMemo(() => rangeOf(range, now, custom), [range, now, custom])
  const filters = useMemo(
    () => ({ ...(provider !== '' ? { provider } : {}), ...(model !== '' ? { model } : {}), ...(projectId !== '' ? { projectId } : {}) }),
    [provider, model, projectId]
  )

  const requestSeqRef = useRef(0)

  const fetchSummary = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    try {
      const data = await window.cogent.engineRequest('usage.summary', {
        from: selected.from, to: selected.to, bucket: selected.bucket, filters, includeRetryOmissions: includeOmissions
      })
      if (seq !== requestSeqRef.current) return
      setSummary(data)
      setError(null)
    } catch (cause) {
      if (seq !== requestSeqRef.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [selected.from, selected.to, selected.bucket, filters, includeOmissions])

  const fetchSessions = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    try {
      const data = await window.cogent.engineRequest('usage.sessions', {
        from: selected.from, to: selected.to, filters, includeRetryOmissions: includeOmissions
      })
      if (seq !== requestSeqRef.current) return
      setSessionsData(data)
      setError(null)
    } catch (cause) {
      if (seq !== requestSeqRef.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [selected.from, selected.to, filters, includeOmissions])

  useEffect(() => {
    if (tab === 'stats') void fetchSummary()
    else void fetchSessions()
  }, [tab, tick, fetchSummary, fetchSessions])

  // 筛选只列已配置 key 的供应商与模型（同聊天模型下拉）；配置被移除后把失效筛选收回全部。
  const usable = useMemo(() => usableModels(engineModels, keyConfigured), [engineModels, keyConfigured])
  const providers = useMemo(
    () => [...new Set(usable.map((entry) => entry.provider))].sort((a, b) =>
      providerDisplayName(a, customProviders).localeCompare(providerDisplayName(b, customProviders), 'zh-CN')),
    [usable, customProviders]
  )
  const models = useMemo(
    () => usable.filter((entry) => provider === '' || entry.provider === provider),
    [usable, provider]
  )

  useEffect(() => {
    if (provider !== '' && !providers.includes(provider)) {
      setProvider('')
      setModel('')
    }
  }, [providers, provider])

  const prevModelsRef = useRef(models)
  useEffect(() => {
    const prev = prevModelsRef.current
    prevModelsRef.current = models
    if (model !== '' && prev.some((entry) => entry.id === model) && !models.some((entry) => entry.id === model)) {
      setModel('')
    }
  }, [models, model])

  const providerOptions = useMemo(
    () => [{ value: 'all', label: '全部供应商' }, ...providers.map((entry) => ({
      value: entry,
      label: providerDisplayName(entry, customProviders)
    }))],
    [providers, customProviders]
  )
  const modelOptions = useMemo(() => {
    const seen = new Set<string>()
    return [
      { value: 'all', label: '全部模型', provider: '' },
      ...models.flatMap((entry) => {
        if (seen.has(entry.id)) return []
        seen.add(entry.id)
        return [{ value: entry.id, label: entry.name, provider: entry.provider }]
      })
    ]
  }, [models])
  const projectOptions = useMemo(
    () => [{ value: 'all', label: '全部项目' }, ...projects.map((entry) => ({ value: entry.id, label: entry.name }))],
    [projects]
  )

  const trend = useMemo(() => buildTrend(summary, metric, split, mode), [summary, metric, split, mode])
  const selectedModel = model === '' ? undefined : modelOptions.find((entry) => entry.value === model)

  return (
    <div className="@container/settings mx-auto w-full max-w-6xl px-10 py-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-semibold tracking-tight">使用统计</h2>
        <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)}>
          <TabsList aria-label="使用统计视图">
            <TabsTrigger value="stats" className="px-3">统计</TabsTrigger>
            <TabsTrigger value="sessions" className="px-3">会话</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Tabs value={pickerOpen || range === 'custom' ? 'custom' : range} onValueChange={(value) => {
          if (value === 'custom') {
            setPickerOpen(true)
            return
          }
          setRange(value as UsageRangeKey)
          setCustom(null)
        }}>
          <TabsList aria-label="时间范围">
            {RANGES.map((entry) => (
              <TabsTrigger key={entry.key} value={entry.key} className="px-2.5">{entry.label}</TabsTrigger>
            ))}
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger render={<TabsTrigger value="custom" className="px-2.5" title={range === 'custom' && custom !== null ? selected.label : '自定义'} />}>
                <CalendarDays className="size-3.5" />
                {range === 'custom' && custom !== null ? (
                  <>
                    <span className="hidden @min-[560px]/settings:inline">{selected.label}</span>
                    <span className="@min-[560px]/settings:hidden">自定义</span>
                  </>
                ) : '自定义'}
              </PopoverTrigger>
              <PopoverContent align="start" side="bottom" sideOffset={8} className="w-auto p-0">
                <Calendar
                  mode="range"
                  numberOfMonths={twoMonths ? 2 : 1}
                  selected={custom === null ? undefined : { from: custom[0], to: custom[1] }}
                  onSelect={(next) => {
                    if (next?.from === undefined) return
                    const value: [Date, Date] = [next.from, next.to ?? next.from]
                    setCustom(value)
                    setRange('custom')
                    // DayPicker 第一次点击就返回 { from, to: 同一天 }；等第二个日期才关，避免选一半被关掉。
                    if (next.to !== undefined && next.to.getTime() !== next.from.getTime()) setPickerOpen(false)
                  }}
                  defaultMonth={custom?.[0] ?? new Date(now)}
                />
              </PopoverContent>
            </Popover>
          </TabsList>
        </Tabs>
        <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setTick((value) => value + 1)}>
          <RotateCw className={cn(loading && 'animate-spin')} />
          刷新
        </Button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Select value={provider === '' ? 'all' : provider} items={providerOptions} onValueChange={(value) => {
          setProvider(value == null || value === 'all' ? '' : value)
          setModel('')
        }}>
          <SelectTrigger className="w-36" aria-label="供应商">
            <SelectValue>
              {/* 触发器只在选中具体供应商时带品牌标；「全部供应商」是范围而非厂商，不挂图标 */}
              {provider === '' ? '全部供应商' : (
                <>
                  <ProviderLogo providerId={provider} name={providerDisplayName(provider, customProviders)} size={16} />
                  {providerDisplayName(provider, customProviders)}
                </>
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="start"><SelectGroup>
            {providerOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.value !== 'all' && <ProviderLogo providerId={option.value} name={option.label} size={16} />}
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup></SelectContent>
        </Select>
        <Select value={model === '' ? 'all' : model} items={modelOptions} onValueChange={(value) => setModel(value == null || value === 'all' ? '' : value)}>
          {/* 模型名可能比触发器宽：宽度跟内容走，封顶后再截断，避免筛选栏被拉长 */}
          <SelectTrigger className="w-auto min-w-40 max-w-64" aria-label="模型">
            <SelectValue>
              {model === '' ? '全部模型' : (
                <>
                  {selectedModel !== undefined && (
                    <ProviderLogo providerId={selectedModel.provider} name={selectedModel.label} size={16} />
                  )}
                  {selectedModel?.label ?? model}
                </>
              )}
            </SelectValue>
          </SelectTrigger>
          {/* 模型名比触发器宽：覆写原语的锚宽跟随，按最长模型名撑开，过长封顶后再截断 */}
          <SelectContent align="start" className="w-auto min-w-52 max-w-[calc(100vw-2rem)]"><SelectGroup>
            {modelOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.value !== 'all' && <ProviderLogo providerId={option.provider} name={option.label} size={16} />}
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup></SelectContent>
        </Select>
        <Select value={projectId === '' ? 'all' : projectId} items={projectOptions} onValueChange={(value) => setProjectId(value == null || value === 'all' ? '' : value)}>
          <SelectTrigger className="w-36" aria-label="项目"><SelectValue /></SelectTrigger>
          <SelectContent align="start"><SelectGroup>
            {projectOptions.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
      </div>

      {error !== null ? (
        <div className="mt-8 rounded-xl border px-5 py-10 text-center text-sm text-muted-foreground">{error}</div>
      ) : tab === 'stats' ? (
        <Stats summary={summary} trend={trend} metric={metric} split={split} mode={mode} onMetric={setMetric} onSplit={setSplit} onMode={setMode} includeOmissions={includeOmissions} onIncludeOmissions={setIncludeOmissions} />
      ) : (
        <UsageSessionsView
          data={sessionsData}
          loading={loading}
          range={range}
          projects={projects}
          customProviders={customProviders}
          selectedProvider={provider}
          selectedModel={model}
          selectedProject={projectId}
          onSelectProject={setProjectId}
          onSelectModel={setModel}
          onSwitchRange={(nextRange) => { setRange(nextRange); setCustom(null) }}
          onOpenSession={setOpenSession}
        />
      )}

      <ContextDialog open={openSession !== null} onOpenChange={(next) => { if (!next) setOpenSession(null) }} sessionId={openSession} />
    </div>
  )
}

function buildTrend(summary: UsageSummaryResult | null, metric: Metric, split: Split, mode: 'bar' | 'line') {
  if (summary === null) return null
  // 「全部」的 from 是 0；时间轴从第一条数据桶起，避免从 1970 年开始铺空桶。
  const start = summary.from > 0 ? summary.from : summary.buckets.at(0)?.t ?? summary.to
  const labels = summary.buckets.length === 0 ? [] : bucketTimeline(start, summary.to, summary.bucket)
  const buckets = new Map(summary.buckets.map((bucket) => [bucket.t, bucket]))
  const format = (value: number) => (metric === 'cost' ? formatCost(value) : metric === 'requests' || metric === 'speed' ? String(Math.round(value)) : formatTokens(value))
  if (metric === 'speed') {
    // 速度没有请求的桶不画 0（会被误读成 0 token/秒），沿用有数据的桶连线。
    const rateLabels = summary.buckets.map((bucket) => bucket.t)
    return {
      labels: rateLabels,
      series: [{ key: 'speed', label: '输出速度', color: 'var(--chart-5)', values: summary.buckets.map((bucket) => bucket.speed ?? 0) }] satisfies TrendSeries[],
      mode: 'line' as const,
      format,
      labelFormat: (t: number) => bucketLabel(t, summary.bucket)
    }
  }
  if (mode === 'line') {
    return {
      labels,
      series: [{ key: metric, label: METRICS.find((entry) => entry.key === metric)?.label ?? metric, color: 'var(--chart-7)', values: labels.map((t) => {
        const bucket = buckets.get(t)
        if (bucket === undefined) return 0
        return metric === 'tokens' ? bucket.tokens : metric === 'cost' ? bucket.cost : bucket.requests
      }) }] satisfies TrendSeries[],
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
  const [highlight, setHighlight] = useState<string | null>(null)
  if (summary === null) return <div className="mt-8 flex h-40 items-center justify-center text-sm text-muted-foreground">读取中…</div>
  const totals = summary.totals
  const success = totals.stopped >= totals.requests ? null : (1 - totals.failures / Math.max(1, totals.requests - totals.stopped)) * 100
  const cachePct = totals.cacheRead + totals.input + totals.cacheWrite > 0 ? (totals.cacheRead / (totals.cacheRead + totals.input + totals.cacheWrite)) * 100 : null
  const rank = rankRows(summary, split, metric)
  const maxRank = Math.max(metric === 'cost' ? 0.0001 : 1, ...rank.map((row) => row.value))
  const formatRankValue = (value: number) =>
    metric === 'cost' ? formatCost(value) : metric === 'requests' ? String(Math.round(value)) : formatTokens(value)

  return (
    <>
      <div className="mt-7 overflow-hidden rounded-xl border bg-card">
        <div className="grid grid-cols-1 @[560px]:grid-cols-2">
          <Kpi className="border-b border-border/70 @[560px]:border-r" label="Token" value={formatTokens(totals.tokens)} sub={`输入 ${formatTokens(totals.input)} · 输出 ${formatTokens(totals.output)}`} foot={`缓存 ${formatTokens(totals.cacheRead + totals.cacheWrite)}`} />
          <Kpi className="border-b border-border/70" label="请求" value={String(totals.requests)} sub={success === null ? '—' : `成功率 ${success.toFixed(1)}%`} foot={<><span className="text-destructive">{totals.failures} 次失败</span> · 已停止 {totals.stopped} 次</>} />
          <Kpi className="border-b border-border/70 @[560px]:border-r" label="费用" value={<>{totals.unpriced > 0 ? '≈' : ''}{formatCost(totals.cost)}</>} sub="目录估价" foot={`${totals.unpriced} 个请求无定价`} />
          <Kpi className="border-b border-border/70" label="缓存命中率" value={formatPercent(cachePct)} bar={cachePct ?? 0} foot={`${formatTokens(totals.cacheRead)} 来自缓存 · ${formatTokens(totals.input + totals.cacheWrite)} 新增`} />
          <Kpi className="col-span-full" label="输出速度" value={<>{(totals.speed ?? 0).toFixed(0)}<small className="ml-1 text-xs font-normal text-muted-foreground">token/秒</small></>} foot={`${totals.timed} 次计时 · 首字平均 ${totals.timed > 0 ? (totals.ttftSum / totals.timed / 1000).toFixed(1) : '—'} 秒`} />
        </div>
      </div>
      <div className="mt-6">
        <h3 className="text-sm font-semibold">趋势</h3>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
            <Tabs value={metric} onValueChange={(value) => onMetric(value as Metric)}>
              <TabsList aria-label="趋势指标">
                {METRICS.map((entry) => (
                  <TabsTrigger key={entry.key} value={entry.key} className="px-2">{entry.label}</TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <Tabs value={mode} onValueChange={(value) => onMode(value as 'bar' | 'line')}>
              <TabsList aria-label="图形类型">
                <TabsTrigger value="bar" className="px-2.5" disabled={metric === 'speed'}>柱</TabsTrigger>
                <TabsTrigger value="line" className="px-2.5">线</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-x-2 gap-y-2">
            <span className="text-xs text-muted-foreground">拆分维度</span>
            <Tabs value={split} onValueChange={(value) => onSplit(value as Split)}>
              <TabsList aria-label="拆分维度">
                {SPLITS.map((entry) => (
                  <TabsTrigger key={entry.key} value={entry.key} className="px-2" disabled={metric === 'speed'}>{entry.label}</TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
        </div>
      </div>
      <div className="mt-3 rounded-xl border bg-card p-5">
        {trend !== null && <TrendChart labels={trend.labels} series={trend.series} mode={trend.mode} format={trend.format} labelFormat={trend.labelFormat} highlight={highlight} />}
        {metric !== 'speed' && (
          <div className="mt-5 grid grid-cols-1 gap-x-4 gap-y-1 @[560px]:grid-cols-2">
            {rank.map((row) => (
              <div
                key={row.key}
                className="-mx-1.5 flex min-w-0 flex-col gap-1 rounded-md px-1.5 py-1.5 transition-colors hover:bg-muted"
                onMouseEnter={() => setHighlight(row.key)}
                onMouseLeave={() => setHighlight(null)}
              >
                <div className="flex items-center gap-2 text-sm">
                  <span className="size-2 shrink-0 rounded-[3px]" style={{ background: row.color }} />
                  <span className="min-w-0 flex-1 truncate font-medium">{row.label}</span>
                  <span className="shrink-0 font-semibold tabular-nums">{formatRankValue(row.value)}</span>
                </div>
                <div className="ml-4 h-1 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full" style={{ width: `${Math.max(1, (row.value / maxRank) * 100)}%`, background: row.color }} />
                </div>
                <span className="ml-4 truncate text-xs text-muted-foreground">{row.meta}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-semibold">模型速度</h3>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground @min-[480px]/settings:ml-auto">
          <Checkbox checked={includeOmissions} onCheckedChange={(checked) => onIncludeOmissions(checked === true)} />
          含重试的失败尝试
        </label>
      </div>
      <div className="mt-3 overflow-x-auto rounded-xl border bg-card">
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
    <div className={cn('px-5 py-4', className)}>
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
  const [hover, setHover] = useState<SideHoverState<UsageDay> | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const weeks = useMemo(() => heatmapWeeks(summary.days, Date.now()), [summary.days])
  const months = useMemo(() => heatmapMonths(weeks), [weeks])
  const { level } = useMemo(() => heatLevels(summary.days, metric), [summary.days, metric])
  const today = useMemo(() => {
    const date = new Date()
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }, [])

  // 默认停在最右（最新一周）；数据刷新或容器变窄后也回到最新，不把用户留在半年前。
  useEffect(() => {
    const element = scrollRef.current
    if (element === null) return
    const toEnd = () => { element.scrollLeft = element.scrollWidth }
    toEnd()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(toEnd)
    observer.observe(element)
    return () => observer.disconnect()
  }, [weeks, metric])

  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-semibold">使用热力图</h3>
        <span className="text-xs text-muted-foreground">最近 53 周的每日用量</span>
        <Tabs value={metric} onValueChange={(value) => setMetric(value as 'tokens' | 'requests' | 'cost')} className="@min-[560px]/settings:ml-auto">
          <TabsList aria-label="热力图指标">
            {(['tokens', 'requests', 'cost'] as const).map((key) => (
              <TabsTrigger key={key} value={key} className="px-2">
                {key === 'tokens' ? 'Token' : key === 'requests' ? '请求' : '费用'}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <div className="mt-3 rounded-xl border bg-card p-5">
        <div ref={scrollRef} className="overflow-x-auto overflow-y-hidden" onScroll={() => setHover(null)}>
          <div className="flex min-w-fit">
            <div className="sticky left-0 z-10 grid w-9 shrink-0 grid-rows-[repeat(7,1fr)] gap-[3px] bg-card pr-2 pt-4 text-xs leading-none text-muted-foreground">
              {HEAT_WEEKDAYS.map((label, row) => (
                <span key={label} className="flex items-center justify-end">{row % 2 === 0 ? label : ''}</span>
              ))}
            </div>
            <div className="relative min-w-[792px] flex-1">
              <div className="relative h-4">
                {months.map((mark) => (
                  <span
                    key={`${mark.index}-${mark.label}`}
                    className="absolute top-0 whitespace-nowrap text-xs leading-none text-muted-foreground"
                    style={{ left: `min(${(mark.index / weeks.length) * 100}%, calc(100% - 2.5rem))` }}
                  >
                    {mark.label}
                  </span>
                ))}
              </div>
              <div
                className="grid gap-[3px]"
                style={{
                  gridTemplateColumns: `repeat(${weeks.length}, minmax(12px, 1fr))`,
                  gridTemplateRows: 'repeat(7, auto)',
                  gridAutoFlow: 'column'
                }}
                onMouseLeave={() => setHover(null)}
              >
                {weeks.map((week) => week.map((day) => {
                  const future = day.day > today
                  const tier = level(day[metric])
                  return (
                    <span
                      key={day.day}
                      aria-label={future ? undefined : `${usageDayLabel(day.day)}：${formatTokens(day.tokens)} token，${day.requests} 个请求，${formatCost(day.cost)}`}
                      className={cn(
                        'aspect-square w-full rounded-[3px] transition-[box-shadow]',
                        future ? 'opacity-0' : 'hover:ring-1 hover:ring-foreground/30'
                      )}
                      style={{ background: future ? 'transparent' : heatCellColor(tier) }}
                      onMouseEnter={future ? undefined : (event) => setHover(placeSideHover(event.currentTarget.getBoundingClientRect(), day))}
                    />
                  )
                }))}
              </div>
            </div>
          </div>
        </div>
        <HeatLegend className="-mb-1 mt-2 justify-end" />
      </div>
      <SideHoverPortal hover={hover} onDismiss={() => setHover(null)}>
        {(day) => (
          <>
            <div className="font-medium">{usageDayLabel(day.day)}</div>
            <div className="mt-1.5 grid grid-cols-[auto_auto] gap-x-6 gap-y-0.5 text-muted-foreground">
              <span>Token</span><span className="text-right font-medium text-foreground tabular-nums">{formatTokens(day.tokens)}</span>
              <span>请求</span><span className="text-right font-medium text-foreground tabular-nums">{day.requests}</span>
              <span>费用</span><span className="text-right font-medium text-foreground tabular-nums">{formatCost(day.cost)}</span>
            </div>
          </>
        )}
      </SideHoverPortal>
    </div>
  )
}

function rankRows(summary: UsageSummaryResult, split: Split, metric: Metric) {
  const groups = summary.series.filter((series) => series.kind === split)
  return groups.map((group) => {
    const totalTokens = group.points.reduce((sum, point) => sum + point.tokens, 0)
    const totalCost = group.points.reduce((sum, point) => sum + point.cost, 0)
    const totalRequests = group.points.reduce((sum, point) => sum + point.requests, 0)
    return {
      key: group.key,
      label: group.label,
      value: metric === 'tokens' ? totalTokens : metric === 'cost' ? totalCost : totalRequests,
      meta: `${totalRequests} 请求 · ${formatCost(totalCost)}`
    }
  }).sort((a, b) => b.value - a.value).slice(0, 7).map((row, index) => ({ ...row, color: seriesColor(index) }))
}
