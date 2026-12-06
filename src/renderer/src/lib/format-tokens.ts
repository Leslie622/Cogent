/** token 紧凑格式：<1000 原样；≥1000 用 K（1 位小数）；≥1M 用 M（2 位小数）。所有 token 展示统一走这里。 */
export function formatTokens(n: number): string {
  const value = Math.round(n)
  if (value < 1000) return String(value)
  if (value < 1e6) return `${parseFloat((value / 1000).toFixed(1))}K`
  return `${parseFloat((value / 1e6).toFixed(2))}M`
}
