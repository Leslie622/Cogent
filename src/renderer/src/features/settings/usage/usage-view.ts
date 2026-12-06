/** 用量页的时间范围、桶标签与格式化（纯函数，单测可钉）。 */
import type { UsageBucket, UsageDay } from '@/env.d'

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
  if (bucket === 'hour') return `${date.getHours()}:00`
  if (bucket === 'week') return `${date.getMonth() + 1}/${date.getDate()}`
  return `${date.getMonth() + 1}/${date.getDate()}`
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

/** 四分位分档（有用量的天 ≥ 8），否则按最大值的比例分四级。 */
export function heatLevels(days: readonly UsageDay[], metric: 'tokens' | 'requests' | 'cost'): { level: (value: number) => number; max: number } {
  const values = days.map((day) => day[metric]).filter((value) => value > 0).sort((a, b) => a - b)
  const max = values.at(-1) ?? 0
  if (values.length === 0 || max <= 0) return { level: () => 0, max }
  if (values.length >= 8) {
    const at = (q: number) => values[Math.min(values.length - 1, Math.floor(q * values.length))] ?? max
    const cuts = [at(0.25), at(0.5), at(0.75)]
    return { level: (value) => (value <= 0 ? 0 : value <= cuts[0] ? 1 : value <= cuts[1] ? 2 : value <= cuts[2] ? 3 : 4), max }
  }
  return { level: (value) => (value <= 0 ? 0 : Math.min(4, Math.max(1, Math.ceil((value / max) * 4)))), max }
}
