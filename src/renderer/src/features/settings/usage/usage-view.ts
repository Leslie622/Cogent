/** 使用统计页的时间范围、桶标签与格式化（纯函数，单测可钉）。 */
import type { UsageBucket, UsageDay, UsageSessionDayPoint } from '@/env.d'

export type UsageRangeKey = 'today' | '24h' | '7d' | '30d' | 'all' | 'custom'

export interface UsageRange {
  from: number
  to: number
  bucket: UsageBucket
  label: string
}

const startOfDay = (value: Date): Date => {
  const date = new Date(value)
  date.setHours(0, 0, 0, 0)
  return date
}

const endOfDay = (value: Date): Date => {
  const date = new Date(value)
  date.setHours(23, 59, 59, 999)
  return date
}

export function rangeOf(key: UsageRangeKey, now: number, custom?: [Date, Date] | null): UsageRange {
  const current = new Date(now)
  if (key === 'today') {
    return { from: startOfDay(current).getTime(), to: now, bucket: 'hour', label: '今天' }
  }
  if (key === '24h') {
    return { from: now - 24 * 3600_000, to: now, bucket: 'hour', label: '24 小时' }
  }
  if (key === '7d') {
    const from = new Date(startOfDay(current).getTime() - 6 * 86_400_000)
    return { from: from.getTime(), to: now, bucket: 'day', label: '7 天' }
  }
  if (key === '30d') {
    const from = new Date(startOfDay(current).getTime() - 29 * 86_400_000)
    return { from: from.getTime(), to: now, bucket: 'day', label: '30 天' }
  }
  if (key === 'custom' && custom !== undefined && custom !== null) {
    return {
      from: startOfDay(custom[0]).getTime(),
      to: endOfDay(custom[1]).getTime(),
      bucket: 'auto',
      label: `${custom[0].getMonth() + 1} 月 ${custom[0].getDate()} 日 – ${custom[1].getMonth() + 1} 月 ${custom[1].getDate()} 日`
    }
  }
  return { from: 0, to: now, bucket: 'auto', label: '全部' }
}

export { formatTokens } from '@/lib/format-tokens'

export function formatCost(n: number): string {
  if (n <= 0) return '$0'
  if (n < 0.0001) return '<$0.0001'
  return `$${n.toFixed(n < 0.01 ? 4 : 2)}`
}

export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(value < 10 ? 1 : 0)}%`
}

export function bucketLabel(t: number, bucket: Exclude<UsageBucket, 'auto'>): string {
  const date = new Date(t)
  if (bucket === 'hour') return `${String(date.getHours()).padStart(2, '0')}:00`
  if (bucket === 'week') return `${date.getMonth() + 1}/${date.getDate()}`
  return `${date.getMonth() + 1}/${date.getDate()}`
}

const startOfBucket = (t: number, bucket: Exclude<UsageBucket, 'auto'>): number => {
  const date = new Date(t)
  if (bucket === 'hour') {
    date.setMinutes(0, 0, 0)
    return date.getTime()
  }
  date.setHours(0, 0, 0, 0)
  if (bucket === 'week') {
    date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
  }
  return date.getTime()
}

/**
 * 范围内连续的时间桶轴：图表按时间铺满，空桶也占位，单条请求不会撑成一整根宽柱。
 * week 以周一为起点，与账本的 startOf 口径一致；上限只防异常范围把循环拖死。
 */
export function bucketTimeline(from: number, to: number, bucket: Exclude<UsageBucket, 'auto'>): number[] {
  if (to < from) return []
  const cursor = new Date(startOfBucket(from, bucket))
  const out: number[] = []
  while (cursor.getTime() <= to && out.length < 4000) {
    out.push(cursor.getTime())
    if (bucket === 'hour') cursor.setHours(cursor.getHours() + 1)
    else if (bucket === 'day') cursor.setDate(cursor.getDate() + 1)
    else cursor.setDate(cursor.getDate() + 7)
  }
  return out
}

export function hourTickLabel(t: number): string {
  return `${String(new Date(t).getHours()).padStart(2, '0')}:00`
}

/** 最近 53 周（周一起）的每日值 → 7 行 × 53 列；缺日补 0。 */
export function heatmapWeeks(days: readonly UsageDay[], now: number): UsageDay[][] {
  const map = new Map(days.map((day) => [day.day, day]))
  const today = startOfDay(new Date(now))
  const monday = new Date(today)
  const weekday = (today.getDay() + 6) % 7
  monday.setDate(today.getDate() - weekday - 52 * 7)
  const weeks: UsageDay[][] = []
  for (let week = 0; week < 53; week += 1) {
    const column: UsageDay[] = []
    for (let day = 0; day < 7; day += 1) {
      const date = new Date(monday)
      date.setDate(monday.getDate() + week * 7 + day)
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      column.push(map.get(key) ?? { day: key, tokens: 0, requests: 0, cost: 0 })
    }
    weeks.push(column)
  }
  return weeks
}

export const HEAT_WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const

const dayParts = (day: string): [number, number, number] => {
  const [year = 1970, month = 1, date = 1] = day.split('-').map(Number)
  return [year, month, date]
}

/** 热力图浮卡标题：2026年11月18日 周三（按本地日期，不用 Date 解析 UTC 字符串）。 */
export function usageDayLabel(day: string): string {
  const [year, month, date] = dayParts(day)
  const weekday = HEAT_WEEKDAYS[(new Date(year, month - 1, date).getDay() + 6) % 7] ?? ''
  return `${year}年${month}月${date}日 ${weekday}`
}

/**
 * 月份刻度：每列取周一所在月，月份变化时在列首标一次；
 * 与上一刻度不足 2 周就跳过，下一周再试，避免窄格里标签相撞。
 */
export function heatmapMonths(weeks: readonly (readonly UsageDay[])[]): Array<{ index: number; label: string }> {
  const marks: Array<{ index: number; label: string }> = []
  let lastMonth = -1
  let lastIndex = Number.NEGATIVE_INFINITY
  weeks.forEach((week, index) => {
    const first = week[0].day
    const month = Number(first.slice(5, 7))
    if (month === lastMonth) return
    if (marks.length > 0 && index - lastIndex < 2) return
    marks.push({ index, label: `${month}月` })
    lastMonth = month
    lastIndex = index
  })
  return marks
}

/** 0 级走前景色淡层；1–4 级在强调色上递进，跟随用户主题。 */
export function heatCellColor(tier: number): string {
  if (tier === 0) return 'color-mix(in oklab, var(--foreground) 7%, transparent)'
  return `color-mix(in oklab, var(--chrome-accent) ${24 + tier * 18}%, var(--popover))`
}

/** 通用四分位分档（有用量值 ≥ 8 取四分位，否则按占最大值比例分四级）。 */
export function heatLevelsOfValues(rawValues: readonly number[]): { level: (value: number) => number; max: number } {
  const values = rawValues.filter((value) => value > 0).sort((a, b) => a - b)
  const max = values.at(-1) ?? 0
  if (values.length === 0 || max <= 0) return { level: () => 0, max }
  if (values.length >= 8) {
    const at = (q: number) => values[Math.min(values.length - 1, Math.floor(q * values.length))] ?? max
    const cuts = [at(0.25), at(0.5), at(0.75)]
    return { level: (value) => (value <= 0 ? 0 : value <= cuts[0] ? 1 : value <= cuts[1] ? 2 : value <= cuts[2] ? 3 : 4), max }
  }
  return { level: (value) => (value <= 0 ? 0 : Math.min(4, Math.max(1, Math.ceil((value / max) * 4)))), max }
}

/** 四分位分档（有用量的天 ≥ 8），否则按最大值的比例分四级。 */
export function heatLevels(days: readonly UsageDay[], metric: 'tokens' | 'requests' | 'cost'): { level: (value: number) => number; max: number } {
  return heatLevelsOfValues(days.map((day) => day[metric]))
}

/** 时长分步单位（供大数字与小单位错落排布）：3 小时 20 分 / 12 分钟 / <1 分钟 / 0。 */
export function formatDurationParts(ms: number): Array<{ value: string; unit: string }> {
  if (ms <= 0) return [{ value: '0', unit: '' }]
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return [{ value: '<1', unit: '分钟' }]
  if (minutes < 60) return [{ value: String(minutes), unit: '分钟' }]
  const hours = Math.floor(minutes / 60)
  const rem = minutes % 60
  return rem > 0
    ? [{ value: String(hours), unit: '小时' }, { value: String(rem), unit: '分' }]
    : [{ value: String(hours), unit: '小时' }]
}

export function formatDurationText(ms: number): string {
  return formatDurationParts(ms)
    .map((part) => (part.unit !== '' ? `${part.value} ${part.unit}` : part.value))
    .join(' ')
}

export function formatRelativeTime(ts: number, now: number): string {
  if (ts <= 0) return ''
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return `${diffDay} 天前`
  const date = new Date(ts)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return sameYear ? `${date.getMonth() + 1}月${date.getDate()}日` : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

export function dayShortLabel(day: string): string {
  const [, month = 1, date = 1] = dayParts(day)
  return `${month}/${date}`
}

export function shapeBucketLabel(kind: 'messages' | 'minutes' | 'autonomy', lo: number, hi?: number): string {
  if (kind === 'autonomy' && lo === 0) return '<1'
  const span = hi === undefined ? `${lo}+` : hi - 1 === lo ? String(lo) : `${lo}–${hi - 1}`
  return kind === 'minutes' ? `${span}分` : span
}

const TOOL_CATEGORY_COLORS: Record<string, string> = {
  Bash: 'var(--chart-6)',
  Read: 'var(--chart-5)',
  Edit: 'var(--chart-7)',
  Write: 'var(--chart-1)',
  Tool: 'color-mix(in oklab, var(--chart-1) 45%, var(--chart-7))',
  Grep: 'var(--chart-4)',
  Glob: 'var(--chart-2)',
  Task: 'color-mix(in oklab, var(--chart-2) 60%, var(--chart-5))',
  Other: 'var(--chart-3)'
}

export function toolCategoryColor(category: string): string {
  return Object.hasOwn(TOOL_CATEGORY_COLORS, category) ? TOOL_CATEGORY_COLORS[category] : 'var(--chart-3)'
}

export function toolCategoryLabel(category: string): string {
  return category === 'Other' ? '其他' : category
}

export function sessionActivityShape(dayCount: number): 'day' | 'calendar' | 'week' {
  if (dayCount <= 100) return 'day'
  if (dayCount <= 371) return 'calendar'
  return 'week'
}

export function weekBucketsOf(days: readonly UsageSessionDayPoint[]): UsageSessionDayPoint[] {
  const out: UsageSessionDayPoint[] = []
  for (let i = 0; i < days.length; i += 7) {
    const slice = days.slice(i, i + 7)
    const acc: UsageSessionDayPoint = {
      day: slice[0].day,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      tokens: 0,
      cost: 0,
      sessions: 0,
      messages: 0,
      activeMs: 0
    }
    for (const item of slice) {
      acc.input += item.input
      acc.output += item.output
      acc.cacheRead += item.cacheRead
      acc.cacheWrite += item.cacheWrite
      acc.tokens += item.tokens
      acc.cost += item.cost
      acc.sessions += item.sessions
      acc.messages += item.messages
      acc.activeMs += item.activeMs
    }
    out.push(acc)
  }
  return out
}

export function calendarWeeksOf(days: readonly UsageSessionDayPoint[]): {
  weeks: Array<Array<UsageSessionDayPoint | null>>
  months: Array<{ index: number; label: string }>
} {
  if (days.length === 0) return { weeks: [], months: [] }
  const [y, m, d] = dayParts(days[0].day)
  const lead = (new Date(y, m - 1, d).getDay() + 6) % 7
  const totalCols = Math.ceil((lead + days.length) / 7)
  const weeks: Array<Array<UsageSessionDayPoint | null>> = Array.from({ length: totalCols }, () => new Array<UsageSessionDayPoint | null>(7).fill(null))
  const months: Array<{ index: number; label: string }> = []
  let lastMonth = -1
  let lastIndex = Number.NEGATIVE_INFINITY
  days.forEach((point, idx) => {
    const slot = lead + idx
    const col = Math.floor(slot / 7)
    const row = slot % 7
    weeks[col][row] = point
    const month = Number(point.day.slice(5, 7))
    if ((row === 0 || idx === 0) && month !== lastMonth && (months.length === 0 || col - lastIndex >= 2)) {
      months.push({ index: col, label: `${month}月` })
      lastMonth = month
      lastIndex = col
    }
  })
  return { weeks, months }
}
