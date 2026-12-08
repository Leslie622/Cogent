/**
 * 对话耗时的统一格式化：单位语言由消费点指定，偏好只控制秒位小数。
 * 三档各舍去比自身更细的刻度：秒档带秒位小数（码表走字），分秒档只到整秒，小时档省略秒——
 * 分钟旁边再挂小数（「1 分 10.25 秒」）读不出来也用不上。先按精度舍入再拆分，避免出现 60 秒。
 */
export type DurationPrecision = 0 | 1 | 2

/**
 * 运行中的实时码表最多展示到 0.1 秒：避免 20ms（50Hz）高频刷新导致视觉跳动过快，
 * 配合 100ms（10Hz）挂钟步长平滑走字；终态定格后仍展示用户选择的完整精度。
 */
export function liveDurationPrecision(precision: DurationPrecision): DurationPrecision {
  return precision >= 2 ? 1 : precision
}

export function formatDuration(
  ms: number,
  precision: DurationPrecision = 2,
  units: 'short' | 'chinese' = 'short',
): string {
  const [hourUnit, minuteUnit, secondUnit] = units === 'chinese' ? [' 时', ' 分', ' 秒'] : ['h', 'm', 's']
  if (ms >= 3_600_000) {
    return `${Math.floor(ms / 3_600_000)}${hourUnit} ${Math.floor((ms % 3_600_000) / 60_000)}${minuteUnit}`
  }
  const scale = 10 ** precision
  const ticks = Math.round(ms / (1000 / scale))
  if (ticks < 60 * scale) return `${(ticks / scale).toFixed(precision)}${secondUnit}`
  // 分秒档按整秒舍入：先舍到秒再拆分，59.96 秒进位成「1 分 0 秒」而不是「1 分 60 秒」
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  if (minutes === 60) return `1${hourUnit} 0${minuteUnit}`
  return `${minutes}${minuteUnit} ${totalSeconds % 60}${secondUnit}`
}
