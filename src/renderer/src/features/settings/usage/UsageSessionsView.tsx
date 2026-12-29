/**
 * 设置 · 使用统计 · 会话看板：对标 magpie Sessions 视图的完整分析面。
 * 包含 6 项 KPI（3×2 单卡）、多日活动趋势/日历、项目与模型分布（点击双向筛选）、
 * 7×24 按时段热图、最耗会话（Token/费用/活跃）、会话形态分布、常用 Skills、
 * Tool 使用分布与周趋势，以及可搜索的最近会话列表（含上下文峰值与弹窗入口）。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type {
  CustomProviderDef,
  ProjectSummary,
  UsageSessionBreakdownItem,
  UsageSessionDayPoint,
  UsageSessionRow,
  UsageSessionsOverview,
  UsageSessionsResult
} from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { placeSideHover, SideHoverPortal, type SideHoverState } from '@/components/charts/hover-portal'
import { ProviderLogo } from '@/components/ProviderLogo'
import { providerDisplayName } from '@/stores/engine'
import { ChevronRight, MessageSquare, Search } from 'lucide-react'
import { HeatLegend } from './HeatLegend'
import {
  calendarWeeksOf,
  dayShortLabel,
  formatCost,
  formatDurationParts,
  formatDurationText,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  HEAT_WEEKDAYS,
  heatCellColor,
  heatLevelsOfValues,
  sessionActivityShape,
  shapeBucketLabel,
  toolCategoryColor,
  toolCategoryLabel,
  usageDayLabel,
  weekBucketsOf,
  type UsageRangeKey
} from './usage-view'

type ActivityMetric = 'tokens' | 'output' | 'messages' | 'sessions' | 'cost' | 'active'
type TopBy = 'tokens' | 'cost' | 'active'
type ShapeBy = 'messages' | 'minutes' | 'autonomy'

const ACTIVITY_METRICS: Array<{ key: ActivityMetric; label: string }> = [
  { key: 'tokens', label: 'Token' },
  { key: 'output', label: '输出' },
  { key: 'messages', label: '消息' },
  { key: 'sessions', label: '会话' },
  { key: 'cost', label: '费用' },
  { key: 'active', label: '活跃时长' }
]

const TOP_TABS: Array<{ key: TopBy; label: string }> = [
  { key: 'tokens', label: 'Token' },
  { key: 'cost', label: '费用' },
  { key: 'active', label: '活跃' }
]

const SHAPE_TABS: Array<{ key: ShapeBy; label: string }> = [
  { key: 'messages', label: '消息' },
  { key: 'minutes', label: '时长' },
  { key: 'autonomy', label: '工具调用' }
]

const SHAPE_AXIS_COPY: Record<ShapeBy, string> = {
  messages: '横轴：一个会话里的消息数（提示加回复）· 柱高：会话数',
  minutes: '横轴：一个会话实际工作的分钟数 · 柱高：会话数',
  autonomy: '横轴：你每发一条提示，Agent 自己调用工具的次数 · 柱高：会话数'
}

const BREAKDOWN_LIMIT = 6
const SESSIONS_PAGE_SIZE = 20

export interface UsageSessionsViewProps {
  data: UsageSessionsResult | null
  loading: boolean
  range: UsageRangeKey
  projects: ProjectSummary[]
  customProviders: CustomProviderDef[]
  selectedProvider: string
  selectedModel: string
  selectedProject: string
  onSelectProject: (projectId: string) => void
  onSelectModel: (modelId: string) => void
  onSwitchRange: (range: UsageRangeKey) => void
  onOpenSession: (sessionId: string) => void
}

function resolveProjectName(session: UsageSessionRow, projectMap: ReadonlyMap<string, string>): string {
  if (session.projectId !== undefined) {
    const mapped = projectMap.get(session.projectId)
    if (mapped !== undefined) return mapped
  }
  if (session.projectName !== undefined && session.projectName !== '') return session.projectName
  if (session.cwd !== undefined && session.cwd !== '') {
    const normalized = session.cwd.replace(/\\/g, '/').replace(/\/+$/, '')
    const slash = normalized.lastIndexOf('/')
    return (slash >= 0 ? normalized.slice(slash + 1) : normalized) || session.cwd
  }
  return '未归属'
}

export function UsageSessionsView({
  data,
  loading,
  range,
  projects,
  customProviders,
  selectedProvider,
  selectedModel,
  selectedProject,
  onSelectProject,
  onSelectModel,
  onSwitchRange,
  onOpenSession
}: UsageSessionsViewProps) {
  const [search, setSearch] = useState('')
  const [shownCount, setShownCount] = useState(SESSIONS_PAGE_SIZE)
  const [activityMetric, setActivityMetric] = useState<ActivityMetric>('tokens')
  const [topBy, setTopBy] = useState<TopBy>('tokens')
  const [shapeBy, setShapeBy] = useState<ShapeBy>('messages')

  // 切换数据、范围或筛选条件时重置分页，避免停留在空页或超长列表。
  useEffect(() => {
    setShownCount(SESSIONS_PAGE_SIZE)
  }, [data, range, selectedProvider, selectedModel, selectedProject])

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects])
  const now = useMemo(() => Date.now(), [data])

  if (data === null) {
    return <div className="mt-8 flex h-40 items-center justify-center text-sm text-muted-foreground">读取中…</div>
  }

  const overview = data.overview
  const hasFilters = selectedProvider !== '' || selectedModel !== '' || selectedProject !== ''
  const isEmpty = overview !== undefined ? overview.count === 0 : data.sessions.length === 0

  if (isEmpty) {
    return (
      <div className="mt-6 flex flex-col items-center justify-center gap-3 rounded-xl border bg-card px-6 py-12 text-center">
        <div className="text-sm text-muted-foreground">
          {hasFilters ? '没有匹配的会话' : '当前范围没有会话'}
        </div>
        {!hasFilters && range !== 'all' && (
          <Button variant="outline" size="sm" onClick={() => onSwitchRange('all')}>
            查看全部会话
          </Button>
        )}
      </div>
    )
  }

  return (
    <div className={cn('transition-opacity duration-150', loading && 'opacity-70')}>
      {overview !== undefined && (
        <>
          <SessionKpiGrid overview={overview} />
          {overview.days.length >= 2 && (
            <SessionActivityChart
              days={overview.days}
              metric={activityMetric}
              onMetric={setActivityMetric}
            />
          )}
          <div className="mt-4 grid grid-cols-1 gap-3 @min-[760px]/settings:grid-cols-2">
            <BreakdownCard
              title="项目"
              items={overview.projects}
              selectedValue={selectedProject}
              onToggle={onSelectProject}
            />
            <BreakdownCard
              title="模型"
              items={overview.models}
              selectedValue={selectedModel}
              onToggle={onSelectModel}
            />
            <HourlyHeatmapCard hours={overview.hours} />
            <TopSessionsCard
              top={overview.top}
              by={topBy}
              onBy={setTopBy}
              projectMap={projectMap}
              customProviders={customProviders}
              now={now}
              onOpen={onOpenSession}
            />
            <SessionShapeCard
              shape={overview.shape}
              by={shapeBy}
              onBy={setShapeBy}
            />
            <TopSkillsCard skills={overview.skills} />
            <ToolUsageCard tools={overview.tools} />
          </div>
        </>
      )}

      <RecentSessionsSection
        sessions={data.sessions}
        totalInRange={overview?.count ?? data.sessions.length}
        search={search}
        onSearch={(value) => { setSearch(value); setShownCount(SESSIONS_PAGE_SIZE) }}
        shownCount={shownCount}
        onShowMore={() => setShownCount((prev) => prev + SESSIONS_PAGE_SIZE)}
        projectMap={projectMap}
        customProviders={customProviders}
        now={now}
        onOpen={onOpenSession}
      />
    </div>
  )
}

function SessionKpiGrid({ overview }: { overview: UsageSessionsOverview }) {
  const { totals } = overview
  const promptDen = totals.input + totals.cacheRead + totals.cacheWrite
  const cachePct = promptDen > 0 ? (totals.cacheRead / promptDen) * 100 : null
  const totalProjectTokens = overview.projects.reduce((sum, item) => sum + item.tokens, 0)
  const topProject = overview.projects.at(0)
  const projectCount = overview.projects.length
  const projectSub = topProject === undefined
    ? '—'
    : projectCount > 1 && totalProjectTokens > 0
      ? `${topProject.label} 占 ${Math.round((topProject.tokens / totalProjectTokens) * 100)}%`
      : topProject.label
  const durationParts = formatDurationParts(totals.activeMs)

  return (
    <div className="mt-6 overflow-hidden rounded-xl border bg-card">
      <div className="grid grid-cols-1 @min-[520px]/settings:grid-cols-2 @min-[820px]/settings:grid-cols-3">
        <SessionKpiCell
          className="border-b border-border/70 @min-[520px]/settings:border-r"
          label="会话数"
          value={String(overview.count)}
          sub={overview.count > 0 ? `中位 ${formatTokens(overview.medianTokens)} · p90 ${formatTokens(overview.p90Tokens)}` : '—'}
        />
        <SessionKpiCell
          className="border-b border-border/70 @min-[820px]/settings:border-r"
          label="Token"
          value={formatTokens(totals.tokens)}
          sub={`输入 ${formatTokens(totals.input)} · 输出 ${formatTokens(totals.output)} · 缓存 ${formatTokens(totals.cacheRead + totals.cacheWrite)}`}
        />
        <SessionKpiCell
          className="border-b border-border/70 @min-[520px]/settings:border-r @min-[820px]/settings:border-r-0"
          label="费用"
          value={totals.requests === 0 ? '—' : `${totals.unpriced > 0 ? '≈' : ''}${formatCost(totals.cost)}`}
          sub={totals.unpriced > 0 ? `${totals.unpriced} 个请求无定价` : '按目录估价'}
        />
        <SessionKpiCell
          className="border-b border-border/70 @min-[820px]/settings:border-b-0 @min-[820px]/settings:border-r"
          label="缓存读取"
          value={formatTokens(totals.cacheRead)}
          sub={cachePct === null ? '—' : `命中率 ${formatPercent(cachePct)}`}
        />
        <SessionKpiCell
          className="border-b border-border/70 @min-[520px]/settings:border-b-0 @min-[520px]/settings:border-r"
          label="活跃时长"
          value={(
            <span className="inline-flex items-baseline gap-1">
              {durationParts.map((part, index) => (
                <span key={index} className="inline-flex items-baseline gap-0.5">
                  <span>{part.value}</span>
                  {part.unit !== '' && <span className="text-xs font-normal text-muted-foreground">{part.unit}</span>}
                </span>
              ))}
            </span>
          )}
          sub={totals.activeDays > 0 ? `共 ${totals.activeDays} 天` : '—'}
        />
        <SessionKpiCell
          label="项目"
          value={String(projectCount)}
          sub={projectSub}
        />
      </div>
    </div>
  )
}

function SessionKpiCell({ label, value, sub, className }: {
  label: string
  value: ReactNode
  sub: string
  className?: string
}) {
  return (
    <div className={cn('px-5 py-4', className)}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      <div className="mt-1 truncate text-xs text-muted-foreground" title={sub}>{sub}</div>
    </div>
  )
}

function metricValueOf(day: UsageSessionDayPoint, metric: ActivityMetric): number {
  if (metric === 'output') return day.output
  if (metric === 'messages') return day.messages
  if (metric === 'sessions') return day.sessions
  if (metric === 'cost') return day.cost
  if (metric === 'active') return day.activeMs
  return day.tokens
}

function formatActivityValue(value: number, metric: ActivityMetric): string {
  if (metric === 'cost') return formatCost(value)
  if (metric === 'active') return formatDurationText(value)
  if (metric === 'messages' || metric === 'sessions') return String(Math.round(value))
  return formatTokens(value)
}

function SessionActivityChart({ days, metric, onMetric }: {
  days: readonly UsageSessionDayPoint[]
  metric: ActivityMetric
  onMetric: (metric: ActivityMetric) => void
}) {
  const [hoverBar, setHoverBar] = useState<SideHoverState<{ bucket: UsageSessionDayPoint; weekly: boolean }> | null>(null)
  const [hoverDay, setHoverDay] = useState<SideHoverState<UsageSessionDayPoint> | null>(null)
  const shape = sessionActivityShape(days.length)
  const calendar = useMemo(() => (shape === 'calendar' ? calendarWeeksOf(days) : null), [days, shape])
  const calendarStats = useMemo(() => {
    if (shape !== 'calendar') return null
    const { level } = heatLevelsOfValues(days.map((d) => metricValueOf(d, metric)))
    const activeDays = days.filter((d) => d.tokens > 0 || d.messages > 0 || d.activeMs > 0).length
    let streak = 0
    let longest = 0
    let busiest: UsageSessionDayPoint | null = null
    for (const day of days) {
      const busy = day.tokens > 0 || day.messages > 0 || day.activeMs > 0
      streak = busy ? streak + 1 : 0
      if (streak > longest) longest = streak
      const v = metricValueOf(day, metric)
      if (v > 0 && (busiest === null || v > metricValueOf(busiest, metric))) busiest = day
    }
    return { level, activeDays, longest, busiest }
  }, [days, metric, shape])

  if (shape === 'calendar' && calendar !== null && calendarStats !== null) {
    const { weeks, months } = calendar
    const { level, activeDays, longest, busiest } = calendarStats

    return (
      <div className="mt-4 rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-muted-foreground">活动趋势</span>
          <Tabs value={metric} onValueChange={(value) => onMetric(value as ActivityMetric)}>
            <TabsList aria-label="活动指标">
              {ACTIVITY_METRICS.map((entry) => (
                <TabsTrigger key={entry.key} value={entry.key} className="px-2">{entry.label}</TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <HeatLegend className="@min-[640px]/settings:ml-auto" />
        </div>
        <div className="mt-3 flex flex-col gap-4 @min-[680px]/settings:flex-row @min-[680px]/settings:items-start">
          <div className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden" onScroll={() => setHoverDay(null)}>
            <div className="flex min-w-fit">
              <div className="grid w-8 shrink-0 grid-rows-[repeat(7,1fr)] gap-[3px] pr-2 pt-4 text-xs leading-none text-muted-foreground">
                {HEAT_WEEKDAYS.map((label, row) => (
                  <span key={label} className="flex items-center justify-end">{row % 2 === 0 ? label : ''}</span>
                ))}
              </div>
              <div className="relative min-w-[420px] flex-1">
                <div className="relative h-4">
                  {months.map((mark) => (
                    <span
                      key={`${mark.index}-${mark.label}`}
                      className="absolute top-0 whitespace-nowrap text-xs leading-none text-muted-foreground"
                      style={{ left: `min(${(mark.index / Math.max(1, weeks.length)) * 100}%, calc(100% - 2.5rem))` }}
                    >
                      {mark.label}
                    </span>
                  ))}
                </div>
                <div
                  className="grid gap-[3px]"
                  style={{
                    gridTemplateColumns: `repeat(${weeks.length}, minmax(10px, 1fr))`,
                    gridTemplateRows: 'repeat(7, auto)',
                    gridAutoFlow: 'column'
                  }}
                  onMouseLeave={() => setHoverDay(null)}
                >
                  {weeks.map((week, colIndex) => week.map((point, rowIndex) => {
                    if (point === null) return <span key={`empty-${colIndex}-${rowIndex}`} className="aspect-square w-full" />
                    const tier = level(metricValueOf(point, metric))
                    return (
                      <span
                        key={point.day}
                        className="aspect-square w-full rounded-[2px] hover:ring-1 hover:ring-foreground/30"
                        style={{ background: heatCellColor(tier) }}
                        onMouseEnter={(event) => setHoverDay(placeSideHover(event.currentTarget.getBoundingClientRect(), point, 200))}
                      />
                    )
                  }))}
                </div>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap gap-5 @min-[680px]/settings:w-28 @min-[680px]/settings:flex-col @min-[680px]/settings:gap-3 @min-[680px]/settings:pt-4">
            <div>
              <div className="text-sm font-semibold tabular-nums">{activeDays} / {days.length}</div>
              <div className="text-xs text-muted-foreground">活跃天数</div>
            </div>
            <div>
              <div className="text-sm font-semibold tabular-nums">{longest} 天</div>
              <div className="text-xs text-muted-foreground">最长连续</div>
            </div>
            {busiest !== null && (
              <div>
                <div className="text-sm font-semibold tabular-nums">{dayShortLabel(busiest.day)}</div>
                <div className="text-xs text-muted-foreground">最忙 · {formatActivityValue(metricValueOf(busiest, metric), metric)}</div>
              </div>
            )}
          </div>
        </div>
        <SideHoverPortal hover={hoverDay} onDismiss={() => setHoverDay(null)}>
          {(point) => <DayTooltipContent point={point} weekly={false} />}
        </SideHoverPortal>
      </div>
    )
  }

  const weekly = shape === 'week'
  const buckets = weekly ? weekBucketsOf(days) : days
  const peak = Math.max(metric === 'cost' ? 0.001 : 1, ...buckets.map((b) => metricValueOf(b, metric)))
  const every = buckets.length <= 8 ? 1 : buckets.length <= 31 ? Math.ceil(buckets.length / 6) : Math.ceil(buckets.length / 5)

  return (
    <div className="mt-4 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-muted-foreground">{weekly ? '每周趋势' : '每日趋势'}</span>
        <Tabs value={metric} onValueChange={(value) => onMetric(value as ActivityMetric)}>
          <TabsList aria-label="趋势指标">
            {ACTIVITY_METRICS.map((entry) => (
              <TabsTrigger key={entry.key} value={entry.key} className="px-2">{entry.label}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <span className="ml-auto text-xs font-medium text-muted-foreground tabular-nums">{formatActivityValue(peak, metric)}</span>
      </div>
      <div className="mt-3 flex h-28 items-end gap-1" onMouseLeave={() => setHoverBar(null)}>
        {buckets.map((bucket) => {
          const val = metricValueOf(bucket, metric)
          const pct = val > 0 ? Math.max(3, (val / peak) * 100) : 0
          return (
            <div
              key={bucket.day}
              className="group flex h-full min-w-0 flex-1 items-end rounded-sm transition-colors hover:bg-muted/60"
              onMouseEnter={(event) => setHoverBar(placeSideHover(event.currentTarget.getBoundingClientRect(), { bucket, weekly }, 200))}
            >
              {metric === 'tokens' && bucket.tokens > 0 ? (
                <div className="flex w-full flex-col justify-end overflow-hidden rounded-t-sm" style={{ height: `${pct.toFixed(1)}%` }}>
                  <div
                    style={{
                      height: `${((bucket.output / Math.max(1, bucket.tokens)) * 100).toFixed(1)}%`,
                      background: 'var(--chrome-accent)'
                    }}
                  />
                  <div
                    className="flex-1"
                    style={{ background: 'color-mix(in oklab, var(--chrome-accent) 45%, transparent)' }}
                  />
                </div>
              ) : (
                <div
                  className="w-full rounded-t-sm"
                  style={{
                    height: val > 0 ? `${pct.toFixed(1)}%` : '2px',
                    background: val > 0 ? 'color-mix(in oklab, var(--chrome-accent) 70%, transparent)' : 'var(--border)'
                  }}
                />
              )}
            </div>
          )
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-xs text-muted-foreground tabular-nums">
        {buckets.map((bucket, index) => {
          const end = index === buckets.length - 1 && (buckets.length - 1) % every >= every / 2
          return (
            <span key={bucket.day} className="min-w-0 flex-1 truncate text-center">
              {index % every === 0 || end ? dayShortLabel(bucket.day) : ''}
            </span>
          )
        })}
      </div>
      <SideHoverPortal hover={hoverBar} onDismiss={() => setHoverBar(null)}>
        {(data) => <DayTooltipContent point={data.bucket} weekly={data.weekly} />}
      </SideHoverPortal>
    </div>
  )
}

function DayTooltipContent({ point, weekly }: { point: UsageSessionDayPoint; weekly: boolean }) {
  return (
    <div>
      <div className="font-medium">{weekly ? `${dayShortLabel(point.day)} 起一周` : usageDayLabel(point.day)}</div>
      <div className="mt-1.5 grid grid-cols-[auto_auto] gap-x-5 gap-y-0.5 text-muted-foreground">
        <span>Token</span><span className="text-right font-medium text-foreground tabular-nums">{formatTokens(point.tokens)}</span>
        <span>消息</span><span className="text-right font-medium text-foreground tabular-nums">{point.messages}</span>
        <span>会话</span><span className="text-right font-medium text-foreground tabular-nums">{point.sessions}</span>
        <span>费用</span><span className="text-right font-medium text-foreground tabular-nums">{formatCost(point.cost)}</span>
        <span>活跃</span><span className="text-right font-medium text-foreground tabular-nums">{formatDurationText(point.activeMs)}</span>
      </div>
    </div>
  )
}

function BreakdownCard({ title, items, selectedValue, onToggle }: {
  title: string
  items: readonly UsageSessionBreakdownItem[]
  selectedValue: string
  onToggle: (value: string) => void
}) {
  let shown = items.slice(0, BREAKDOWN_LIMIT)
  const picked = selectedValue !== '' ? items.find((item) => item.filterValue === selectedValue) : undefined
  if (picked !== undefined && !shown.includes(picked)) {
    shown = [...shown.slice(0, BREAKDOWN_LIMIT - 1), picked]
  }
  const peak = Math.max(1, ...items.map((item) => item.tokens))

  return (
    <section className="flex min-w-0 flex-col rounded-xl border bg-card p-4">
      <div className="mb-2.5 flex items-center justify-between">
        <span className="text-xs font-semibold text-muted-foreground">{title}</span>
      </div>
      {shown.length === 0 ? (
        <div className="my-auto py-6 text-center text-xs text-muted-foreground">这段时间没有使用记录。</div>
      ) : (
        <div className="flex flex-col gap-0.5">
          {shown.map((item) => {
            const active = item.filterValue !== undefined && item.filterValue === selectedValue
            const filterable = item.filterValue !== undefined
            const widthPct = Math.max(2, (item.tokens / peak) * 100)
            return (
              <button
                key={item.key}
                type="button"
                disabled={!filterable}
                title={filterable ? (active ? '再点一次显示全部' : '点击只看这一项') : item.label}
                onClick={() => { if (item.filterValue !== undefined) onToggle(active ? '' : item.filterValue) }}
                className={cn(
                  '-mx-1.5 grid grid-cols-[minmax(0,1.2fr)_minmax(3.5rem,1fr)_auto_4rem] items-center gap-2.5 rounded-md px-1.5 py-1 text-left text-xs transition-colors',
                  filterable && 'cursor-pointer hover:bg-muted',
                  !filterable && 'cursor-default',
                  active && 'bg-muted font-medium text-foreground'
                )}
              >
                <span className="truncate text-foreground">{item.label}</span>
                <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full"
                    style={{
                      width: `${widthPct.toFixed(1)}%`,
                      background: 'color-mix(in oklab, var(--chrome-accent) 78%, transparent)'
                    }}
                  />
                </span>
                <span className="text-right font-medium text-foreground tabular-nums">{formatTokens(item.tokens)}</span>
                <span className="text-right text-muted-foreground tabular-nums">
                  {item.cost > 0 ? formatCost(item.cost) : item.unpriced > 0 ? '—' : '$0'}
                </span>
              </button>
            )
          })}
          {items.length > shown.length && (
            <div className="pt-1 text-xs text-muted-foreground">+{items.length - shown.length} 项</div>
          )}
        </div>
      )}
    </section>
  )
}

function HourlyHeatmapCard({ hours }: { hours: readonly (readonly number[])[] }) {
  const [hover, setHover] = useState<SideHoverState<{ wd: number; hr: number; ms: number }> | null>(null)
  const tz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || '', [])
  const { total, level, bestWd, bestHr } = useMemo(() => {
    const flat = hours.flat()
    const total = flat.reduce((sum, v) => sum + v, 0)
    const { level } = heatLevelsOfValues(flat)
    let bestWd = 0
    let bestHr = 0
    for (let wd = 0; wd < 7; wd += 1) {
      for (let hr = 0; hr < 24; hr += 1) {
        if ((hours[wd]?.[hr] ?? 0) > (hours[bestWd]?.[bestHr] ?? 0)) {
          bestWd = wd
          bestHr = hr
        }
      }
    }
    return { total, level, bestWd, bestHr }
  }, [hours])
  const hh = (hr: number) => `${String(hr).padStart(2, '0')}:00`

  return (
    <section className="flex min-w-0 flex-col rounded-xl border bg-card p-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted-foreground">按时段</span>
        {tz !== '' && <span className="truncate text-xs text-muted-foreground">{tz}</span>}
      </div>
      {total <= 0 ? (
        <div className="my-auto py-8 text-center text-xs text-muted-foreground">这段时间没有活跃时长。</div>
      ) : (
        <>
          <div
            className="grid grid-cols-[auto_repeat(24,minmax(0,1fr))] items-center gap-[2px] text-xs"
            onMouseLeave={() => setHover(null)}
          >
            {HEAT_WEEKDAYS.map((weekday, wd) => (
              <div key={weekday} className="contents">
                <span className="pr-1.5 text-xs leading-none whitespace-nowrap text-muted-foreground">{weekday}</span>
                {Array.from({ length: 24 }, (_, hr) => {
                  const ms = hours[wd]?.[hr] ?? 0
                  const tier = level(ms)
                  return (
                    <span
                      key={`${wd}-${hr}`}
                      aria-label={`${weekday} ${hh(hr)}：${ms > 0 ? formatDurationText(ms) : '无活动'}`}
                      className="h-3.5 min-w-0 rounded-[2px] hover:ring-1 hover:ring-foreground/30"
                      style={{ background: heatCellColor(tier) }}
                      onMouseEnter={(event) => setHover(placeSideHover(event.currentTarget.getBoundingClientRect(), { wd, hr, ms }, 170))}
                    />
                  )
                })}
              </div>
            ))}
            <span />
            {Array.from({ length: 24 }, (_, hr) => (
              <span key={`tick-${hr}`} className="pt-1 text-xs leading-none whitespace-nowrap text-muted-foreground tabular-nums">
                {hr % 6 === 0 ? String(hr) : ''}
              </span>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>最忙：{HEAT_WEEKDAYS[bestWd]} {hh(bestHr)}</span>
            <HeatLegend />
          </div>
          <SideHoverPortal hover={hover} onDismiss={() => setHover(null)}>
            {(item) => (
              <div>
                <div className="font-medium">{HEAT_WEEKDAYS[item.wd]} {hh(item.hr)}</div>
                <div className="mt-1 text-muted-foreground">
                  {item.ms > 0 ? `活跃 ${formatDurationText(item.ms)}` : '无活动'}
                </div>
              </div>
            )}
          </SideHoverPortal>
        </>
      )}
    </section>
  )
}

function SessionAvatar({ provider, customProviders }: { provider?: string; customProviders: CustomProviderDef[] }) {
  if (provider !== undefined && provider !== '') {
    return (
      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted/70">
        <ProviderLogo providerId={provider} name={providerDisplayName(provider, customProviders)} size={16} />
      </span>
    )
  }
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
      <MessageSquare className="size-3.5" />
    </span>
  )
}

function TopSessionsCard({ top, by, onBy, projectMap, customProviders, now, onOpen }: {
  top: UsageSessionsOverview['top']
  by: TopBy
  onBy: (by: TopBy) => void
  projectMap: ReadonlyMap<string, string>
  customProviders: CustomProviderDef[]
  now: number
  onOpen: (sessionId: string) => void
}) {
  const list = top[by]
  const valueOf = (session: UsageSessionRow): string => {
    if (by === 'cost') return session.cost > 0 ? formatCost(session.cost) : '—'
    if (by === 'active') return formatDurationText(session.activeMs ?? 0)
    return formatTokens(session.tokens)
  }

  return (
    <section className="flex min-w-0 flex-col rounded-xl border bg-card p-4">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted-foreground">最耗会话</span>
        <Tabs value={by} onValueChange={(value) => onBy(value as TopBy)}>
          <TabsList aria-label="最耗会话指标">
            {TOP_TABS.map((entry) => (
              <TabsTrigger key={entry.key} value={entry.key} className="px-2">{entry.label}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {list.length === 0 ? (
        <div className="my-auto py-8 text-center text-xs text-muted-foreground">这段时间没有使用记录。</div>
      ) : (
        <div className="flex flex-col divide-y divide-border/70">
          {list.map((session) => {
            const meta = [
              resolveProjectName(session, projectMap),
              session.model ?? '未知模型',
              session.lastTs !== undefined && session.lastTs > 0 ? formatRelativeTime(session.lastTs, now) : ''
            ].filter(Boolean).join(' · ')
            return (
              <button
                key={session.sessionId}
                type="button"
                onClick={() => onOpen(session.sessionId)}
                className="-mx-2 flex items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors hover:bg-muted"
              >
                <SessionAvatar provider={session.provider} customProviders={customProviders} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{session.title}</div>
                  <div className="truncate text-xs text-muted-foreground">{meta}</div>
                </div>
                <span className="shrink-0 text-xs font-semibold tabular-nums">{valueOf(session)}</span>
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}

function SessionShapeCard({ shape, by, onBy }: {
  shape: UsageSessionsOverview['shape']
  by: ShapeBy
  onBy: (by: ShapeBy) => void
}) {
  const [hover, setHover] = useState<SideHoverState<{ label: string; count: number; pct: number }> | null>(null)
  const current = shape[by]
  const peak = Math.max(1, ...current.counts)
  const peakUnique = current.counts.filter((count) => count === peak).length === 1

  return (
    <section className="flex min-w-0 flex-col rounded-xl border bg-card p-4">
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-muted-foreground">会话形态</span>
        <Tabs value={by} onValueChange={(value) => onBy(value as ShapeBy)}>
          <TabsList aria-label="会话形态维度">
            {SHAPE_TABS.map((entry) => (
              <TabsTrigger key={entry.key} value={entry.key} className="px-2">{entry.label}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{current.total} 个会话</span>
      </div>
      {current.total === 0 ? (
        <div className="my-auto py-8 text-center text-xs text-muted-foreground">这段时间没有统计数据。</div>
      ) : (
        <>
          <div className="grid h-36 grid-cols-6 gap-2 pt-2" onMouseLeave={() => setHover(null)}>
            {current.counts.map((count, index) => {
              const label = shapeBucketLabel(by, current.edges[index], current.edges[index + 1])
              const pct = Math.round((count / current.total) * 100)
              const isPeak = count === peak && count > 0 && peakUnique
              return (
                <div
                  key={label}
                  className="group flex min-w-0 flex-col items-stretch gap-1"
                  onMouseEnter={(event) => setHover(placeSideHover(event.currentTarget.getBoundingClientRect(), { label, count, pct }, 160))}
                >
                  <div className="flex flex-1 flex-col items-stretch justify-end gap-1 border-b border-border/70">
                    <span className={cn('text-center text-xs tabular-nums', count > 0 ? 'font-semibold text-foreground' : 'text-muted-foreground')}>
                      {count}
                    </span>
                    <span
                      className="mx-[14%] block rounded-t-md transition-colors"
                      style={{
                        height: count > 0 ? `max(4px, calc((100% - 20px) * ${(count / peak).toFixed(3)}))` : '2px',
                        background: count === 0
                          ? 'var(--border)'
                          : isPeak
                            ? 'var(--chrome-accent)'
                            : 'color-mix(in oklab, var(--chrome-accent) 55%, transparent)'
                      }}
                    />
                  </div>
                  <span className="truncate text-center text-xs text-muted-foreground tabular-nums">{label}</span>
                </div>
              )
            })}
          </div>
          <div className="mt-2.5 text-xs text-muted-foreground">{SHAPE_AXIS_COPY[by]}</div>
          <SideHoverPortal hover={hover} onDismiss={() => setHover(null)}>
            {(item) => (
              <div>
                <div className="font-medium">{item.label}</div>
                <div className="mt-1 text-muted-foreground">{item.count} 个会话 ({item.pct}%)</div>
              </div>
            )}
          </SideHoverPortal>
        </>
      )}
    </section>
  )
}

function TopSkillsCard({ skills }: { skills: UsageSessionsOverview['skills'] }) {
  const peak = Math.max(1, ...skills.top.map((s) => s.calls))
  return (
    <section className="flex min-w-0 flex-col rounded-xl border bg-card p-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted-foreground">常用 Skills</span>
        {skills.calls > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums">{skills.calls} 次调用 · {skills.count} 个 skill</span>
        )}
      </div>
      {skills.calls === 0 ? (
        <div className="my-auto py-8 text-center text-xs text-muted-foreground">这段时间没有调用 skill。</div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {skills.top.map((item) => {
            const widthPct = Math.max(2, (item.calls / peak) * 100)
            const meta = [
              `${item.sessions} 个会话`,
              item.last !== '' ? `最近 ${dayShortLabel(item.last)}` : '',
              item.projects.map((p) => p.name).join(', ')
            ].filter(Boolean).join(' · ')
            return (
              <div key={item.name} className="-mx-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted">
                <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(3.5rem,1fr)_auto] items-center gap-2.5 text-xs">
                  <span className="truncate font-medium">{item.name}</span>
                  <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${widthPct.toFixed(1)}%`,
                        background: 'color-mix(in oklab, var(--chrome-accent) 78%, transparent)'
                      }}
                    />
                  </span>
                  <span className="font-medium tabular-nums">{item.calls}</span>
                </div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">{meta}</div>
              </div>
            )
          })}
          {skills.count > skills.top.length && (
            <div className="pt-1 text-xs text-muted-foreground">+{skills.count - skills.top.length} 个 skill</div>
          )}
        </div>
      )}
    </section>
  )
}

function ToolUsageCard({ tools }: { tools: UsageSessionsOverview['tools'] }) {
  const peak = Math.max(1, ...tools.top.map((t) => t.calls))
  const weeks = tools.weeks.slice(-16)
  const categoryOrder = tools.categories.map((c) => c.name)
  const weekTotal = (calls: Record<string, number>) => Object.values(calls).reduce((sum, n) => sum + n, 0)
  const weekPeak = Math.max(1, ...weeks.map((w) => weekTotal(w.calls)))

  return (
    <section className="flex min-w-0 flex-col rounded-xl border bg-card p-4 @min-[760px]/settings:col-span-2">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted-foreground">Tool 使用</span>
        {tools.calls > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums">{tools.calls} 次调用 · {tools.sessions} 个会话</span>
        )}
      </div>
      {tools.calls === 0 ? (
        <div className="my-auto py-8 text-center text-xs text-muted-foreground">这段时间没有工具调用。</div>
      ) : (
        <div className="grid grid-cols-1 gap-6 @min-[760px]/settings:grid-cols-[1.25fr_1fr]">
          <div className="flex flex-col gap-0.5">
            {tools.top.map((tool) => {
              const color = toolCategoryColor(tool.category)
              const widthPct = Math.max(2, (tool.calls / peak) * 100)
              const sharePct = Math.round((tool.calls / tools.calls) * 100)
              return (
                <div
                  key={tool.name}
                  className="-mx-1.5 grid grid-cols-[minmax(0,1.2fr)_minmax(3.5rem,1fr)_auto_auto_2.5rem] items-center gap-2.5 rounded-md px-1.5 py-1 text-xs transition-colors hover:bg-muted"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />
                    <span className="truncate font-medium" title={tool.name}>{tool.name}</span>
                  </span>
                  <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <span className="block h-full rounded-full" style={{ width: `${widthPct.toFixed(1)}%`, background: color }} />
                  </span>
                  <span className="text-right font-medium tabular-nums">{tool.calls}</span>
                  <span className="text-right text-muted-foreground tabular-nums whitespace-nowrap">{tool.sessions} 个会话</span>
                  <span className="text-right text-muted-foreground tabular-nums">{sharePct}%</span>
                </div>
              )
            })}
          </div>
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-muted">
              {tools.categories.map((cat) => (
                <span
                  key={cat.name}
                  title={`${toolCategoryLabel(cat.name)} · ${cat.calls} 次调用 (${Math.round((cat.calls / tools.calls) * 100)}%)`}
                  className="min-w-[3px]"
                  style={{ flexGrow: cat.calls, background: toolCategoryColor(cat.name) }}
                />
              ))}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
              {tools.categories.map((cat) => (
                <span key={cat.name} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className="size-2 shrink-0 rounded-full" style={{ background: toolCategoryColor(cat.name) }} />
                  <span className="text-muted-foreground">{toolCategoryLabel(cat.name)}</span>
                  <span className="font-semibold tabular-nums">{cat.calls}</span>
                </span>
              ))}
            </div>
            {weeks.length > 1 && (
              <div className="mt-1">
                <div className="mb-1.5 text-xs font-semibold text-muted-foreground">按周</div>
                <div className="flex h-16 items-end gap-1">
                  {weeks.map((week) => {
                    const total = weekTotal(week.calls)
                    const heightPct = total > 0 ? Math.max(4, (total / weekPeak) * 100) : 0
                    return (
                      <div
                        key={week.start}
                        title={`${dayShortLabel(week.start)} 起一周 · ${total} 次调用`}
                        className="flex h-full min-w-0 flex-1 items-end rounded-sm hover:bg-muted/60"
                      >
                        <div
                          className="flex w-full flex-col-reverse overflow-hidden rounded-sm"
                          style={{ height: `${heightPct.toFixed(1)}%` }}
                        >
                          {categoryOrder.map((cat) => {
                            const count = week.calls[cat] ?? 0
                            if (count === 0) return null
                            return (
                              <span
                                key={cat}
                                className="min-h-[1px]"
                                style={{ flexGrow: count, background: toolCategoryColor(cat) }}
                              />
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
                <div className="mt-1 flex justify-between text-xs text-muted-foreground tabular-nums">
                  <span>{dayShortLabel(weeks[0].start)}</span>
                  <span>{dayShortLabel(weeks[weeks.length - 1].start)}</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

function RecentSessionsSection({
  sessions,
  totalInRange,
  search,
  onSearch,
  shownCount,
  onShowMore,
  projectMap,
  customProviders,
  now,
  onOpen
}: {
  sessions: readonly UsageSessionRow[]
  totalInRange: number
  search: string
  onSearch: (value: string) => void
  shownCount: number
  onShowMore: () => void
  projectMap: ReadonlyMap<string, string>
  customProviders: CustomProviderDef[]
  now: number
  onOpen: (sessionId: string) => void
}) {
  const query = search.trim().toLowerCase()
  const filtered = useMemo(() => {
    if (query === '') return sessions
    return sessions.filter((session) => {
      const proj = resolveProjectName(session, projectMap)
      return [session.title, proj, session.model, session.servedModel, session.thinkingLevel, session.sessionId]
        .some((field) => field !== undefined && field.toLowerCase().includes(query))
    })
  }, [sessions, query, projectMap])

  const page = filtered.slice(0, shownCount)

  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-semibold">最近的会话</h3>
        <span className="text-xs text-muted-foreground">共 {filtered.length}{filtered.length !== totalInRange ? ` / ${totalInRange}` : ''} 个会话 · 点击查看上下文窗口</span>
        <div className="relative w-full @min-[480px]/settings:ml-auto @min-[480px]/settings:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => onSearch(event.target.value)}
            placeholder="搜索会话"
            className="pl-8"
          />
        </div>
      </div>
      <div className="mt-3 overflow-hidden rounded-xl border bg-card">
        {page.length === 0 ? (
          <div className="px-5 py-10 text-center text-xs text-muted-foreground">没有匹配的会话</div>
        ) : (
          <div className="divide-y divide-border/70">
            {page.map((session) => {
              const projectName = resolveProjectName(session, projectMap)
              const modelChain = session.model !== undefined
                ? (session.servedModel !== undefined && session.servedModel !== session.model
                  ? `${session.model} → ${session.servedModel}`
                  : session.model)
                : '未知模型'
              const thinking = session.thinkingLevel !== undefined && session.thinkingLevel !== 'off' ? session.thinkingLevel : ''
              const relTime = session.lastTs !== undefined && session.lastTs > 0 ? formatRelativeTime(session.lastTs, now) : ''
              const subLine = [projectName, modelChain, thinking, relTime].filter(Boolean).join(' · ')
              const cacheTotal = (session.cacheRead ?? 0) + (session.cacheWrite ?? 0)
              const breakdown = session.input !== undefined || session.output !== undefined
                ? `输入 ${formatTokens(session.input ?? 0)} · 输出 ${formatTokens(session.output ?? 0)}${cacheTotal > 0 ? ` · 缓存 ${formatTokens(cacheTotal)}` : ''}`
                : `${session.requests} 个请求`
              return (
                <button
                  key={session.sessionId}
                  type="button"
                  onClick={() => onOpen(session.sessionId)}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/60"
                >
                  <SessionAvatar provider={session.provider} customProviders={customProviders} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{session.title}</div>
                    <div className="truncate text-xs text-muted-foreground">{subLine}</div>
                  </div>
                  <div className="hidden shrink-0 items-center gap-2 @min-[560px]/settings:flex" title={session.peak !== null ? `上下文峰值 ${session.peak}%` : undefined}>
                    <Spark points={session.series} />
                    <span className="inline-flex w-10 items-center justify-end gap-1 text-xs font-medium text-muted-foreground tabular-nums">
                      {session.peak !== null && session.peak >= 75 && <span className="size-1.5 rounded-full bg-warning" />}
                      {session.peak === null ? '—' : `${session.peak}%`}
                    </span>
                  </div>
                  <div className="shrink-0 text-right tabular-nums">
                    <div className="text-sm font-semibold">{formatTokens(session.tokens)}</div>
                    <div className="hidden text-xs text-muted-foreground @min-[680px]/settings:block">{breakdown}</div>
                  </div>
                  <div className="w-14 shrink-0 text-right text-sm text-muted-foreground tabular-nums">
                    {session.cost > 0 ? formatCost(session.cost) : (session.unpriced ?? 0) > 0 ? '—' : '$0'}
                  </div>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              )
            })}
          </div>
        )}
      </div>
      {filtered.length > page.length && (
        <div className="mt-3">
          <Button variant="outline" size="sm" onClick={onShowMore}>
            显示更多（剩余 {filtered.length - page.length} 个）
          </Button>
        </div>
      )}
    </div>
  )
}

function Spark({ points }: { points: Array<{ t: number; tokens: number }> }) {
  if (points.length < 2) return <span className="text-xs text-muted-foreground">—</span>
  const peak = Math.max(1, ...points.map((point) => point.tokens))
  const step = 58 / (points.length - 1)
  const path = points.map((point, index) => `${(index * step).toFixed(1)},${(16 - (point.tokens / peak) * 14).toFixed(1)}`).join(' ')
  return (
    <svg viewBox="0 0 58 18" className="h-4 w-14 overflow-visible" aria-hidden="true">
      <polyline points={path} fill="none" stroke="var(--chart-7)" strokeWidth={1.3} strokeLinejoin="round" />
    </svg>
  )
}
