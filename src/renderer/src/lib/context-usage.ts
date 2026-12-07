/**
 * 上下文占用的预警分带：触发器配色与悬浮卡「压缩上下文」按钮的显隐共用这一条规则。
 * 渐满起点 = 压缩触发线 − 预警带；达到触发线为将满。
 */
export const CONTEXT_WARN_BAND = 0.15

/** 模型没有配置压缩触发线时的缺省值。 */
export const COMPACT_THRESHOLD_FALLBACK = 0.9

export type ContextUsageBand = 'normal' | 'warning' | 'critical'

/** 占比分带：critical = 达到触发线（将满），warning = 触发线 − 预警带起（渐满），其余 normal。 */
export function contextUsageBand(pct: number, threshold: number): ContextUsageBand {
  if (pct >= threshold) return 'critical'
  if (pct >= threshold - CONTEXT_WARN_BAND) return 'warning'
  return 'normal'
}
