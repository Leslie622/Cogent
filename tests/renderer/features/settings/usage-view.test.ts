/** 用量页纯函数：53 周网格边界、月份刻度与浮卡日期文案。 */
import { describe, expect, it } from 'vitest'
import {
  bucketLabel, bucketTimeline, calendarWeeksOf, formatDurationParts, formatDurationText, formatRelativeTime,
  heatmapMonths, heatmapWeeks, sessionActivityShape, shapeBucketLabel, usageDayLabel, weekBucketsOf
} from '@/features/settings/usage/usage-view'

const at = (value: string): number => {
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year, month - 1, day, 12).getTime()
}

const time = (year: number, month: number, day: number, hour: number, minute = 0): number =>
  new Date(year, month - 1, day, hour, minute).getTime()

describe('heatmapWeeks', () => {
  it('固定 53 周 × 7 天，周一起、今周在尾', () => {
    const weeks = heatmapWeeks([], at('2026-11-18'))
    expect(weeks).toHaveLength(53)
    expect(weeks.every((week) => week.length === 7)).toBe(true)
    expect(weeks[0][0].day).toBe('2025-11-17')
    expect(weeks[52][0].day).toBe('2026-11-16')
    expect(weeks[52][2].day).toBe('2026-11-18')
  })

  it('缺日补 0，命中日回填用量', () => {
    const weeks = heatmapWeeks([{ day: '2026-11-18', tokens: 42, requests: 2, cost: 0.5 }], at('2026-11-18'))
    expect(weeks[52][2]).toMatchObject({ day: '2026-11-18', tokens: 42, requests: 2, cost: 0.5 })
    expect(weeks[52][1]).toMatchObject({ day: '2026-11-17', tokens: 0 })
  })
})

describe('heatmapMonths', () => {
  it('月份变化时标一次，相邻刻度至少隔 2 周', () => {
    const marks = heatmapMonths(heatmapWeeks([], at('2026-11-18')))
    expect(marks[0]).toEqual({ index: 0, label: '11月' })
    expect(marks.every((mark) => /^\d+月$/.test(mark.label))).toBe(true)
    expect(marks.some((mark) => mark.label === '1月')).toBe(true)
    for (let index = 1; index < marks.length; index += 1) {
      expect(marks[index].index - marks[index - 1].index).toBeGreaterThanOrEqual(2)
    }
  })
})

describe('bucketTimeline', () => {
  it('按小时/日/周铺满范围，空桶也占位', () => {
    expect(bucketTimeline(time(2026, 12, 7, 0, 20), time(2026, 12, 7, 3), 'hour').map((t) => new Date(t).getHours())).toEqual([0, 1, 2, 3])
    expect(bucketTimeline(time(2026, 12, 7, 12), time(2026, 12, 9, 12), 'day').map((t) => new Date(t).getDate())).toEqual([7, 8, 9])
    expect(bucketTimeline(time(2026, 12, 9, 12), time(2026, 12, 23, 12), 'week').map((t) => new Date(t).getDate())).toEqual([7, 14, 21])
  })

  it('反向范围返回空轴', () => {
    expect(bucketTimeline(2, 1, 'hour')).toEqual([])
  })
})

describe('bucketLabel', () => {
  it('小时刻度补零，日刻度用月/日', () => {
    expect(bucketLabel(time(2026, 12, 7, 9), 'hour')).toBe('09:00')
    expect(bucketLabel(time(2026, 12, 7, 9), 'day')).toBe('12/7')
  })
})

describe('usageDayLabel', () => {
  it('本地日期与星期，不把 YYYY-MM-DD 当 UTC 解析', () => {
    expect(usageDayLabel('2026-11-18')).toBe('2026年11月18日 周三')
    expect(usageDayLabel('2026-12-07')).toBe('2026年12月7日 周一')
  })
})

describe('会话辅助纯函数', () => {
  it('格式化时长分段与相对时间', () => {
    expect(formatDurationParts(0)).toEqual([{ value: '0', unit: '' }])
    expect(formatDurationText(20_000)).toBe('<1 分钟')
    expect(formatDurationText(12 * 60_000)).toBe('12 分钟')
    expect(formatDurationParts(200 * 60_000)).toEqual([{ value: '3', unit: '小时' }, { value: '20', unit: '分' }])

    const now = time(2026, 12, 7, 17, 0)
    expect(formatRelativeTime(now - 20_000, now)).toBe('刚刚')
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5 分钟前')
    expect(formatRelativeTime(now - 2 * 3600_000, now)).toBe('2 小时前')
  })

  it('会话形态桶标签、趋势形状与多周日历对齐', () => {
    expect(shapeBucketLabel('messages', 6, 16)).toBe('6–15')
    expect(shapeBucketLabel('minutes', 121, undefined)).toBe('121+分')
    expect(shapeBucketLabel('autonomy', 0, 1)).toBe('<1')
    expect(sessionActivityShape(30)).toBe('day')
    expect(sessionActivityShape(180)).toBe('calendar')
    expect(sessionActivityShape(400)).toBe('week')

    const days = Array.from({ length: 9 }, (_, i) => ({
      day: `2026-12-0${i + 1}`,
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      tokens: 15,
      cost: 0.01,
      sessions: 1,
      messages: 2,
      activeMs: 60_000
    }))
    expect(weekBucketsOf(days)).toHaveLength(2)
    expect(weekBucketsOf(days)[0]?.tokens).toBe(105)
    const cal = calendarWeeksOf(days)
    expect(cal.weeks.length).toBeGreaterThanOrEqual(2)
    expect(cal.months[0]?.label).toBe('12月')
  })
})
