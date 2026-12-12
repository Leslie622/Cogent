/**
 * 页面最近上报的内容高度（对话内 HTML 可视化）。块离开可见范围就卸载页面，回来时重挂：
 * 重挂的帧先按上次的真实高度占位，页面报出高度之前不跳。按宽度记，只认同一个宽度（±1px）：
 * 别的宽度下的高度不是这里的答案，没有就用引用自带的多宽测量。只在本次运行内有效，与测量初值
 * （Host 在多个宽度下量的）是两回事：这里是页面在读者的窗口里实际排出来的高度。
 */
const MAX_RENDERS = 200
const WIDTHS_PER_RENDER = 6

const remembered = new Map<string, Map<number, number>>()

function first<K>(map: Map<K, unknown>): K | undefined {
  const entry = map.keys().next()
  return entry.done ? undefined : entry.value
}

export function rememberHtmlRenderHeight(renderId: string, width: number, height: number): void {
  let widths = remembered.get(renderId)
  if (widths === undefined) {
    widths = new Map()
  } else {
    // 重新放到末尾：淘汰时丢的是最久没看的那一份
    remembered.delete(renderId)
  }
  remembered.set(renderId, widths)
  if (!widths.has(width) && widths.size >= WIDTHS_PER_RENDER) {
    const oldest = first(widths)
    if (oldest !== undefined) widths.delete(oldest)
  }
  widths.set(width, height)
  while (remembered.size > MAX_RENDERS) {
    const oldest = first(remembered)
    if (oldest === undefined) break
    remembered.delete(oldest)
  }
}

/** 这个页面在 width（±1px）下最近报出的高度；这个宽度下没记过返回 undefined。 */
export function recalledHtmlRenderHeight(renderId: string, width: number): number | undefined {
  const widths = remembered.get(renderId)
  if (widths === undefined) return undefined
  for (const [measured, height] of widths) {
    if (Math.abs(measured - width) <= 1) return height
  }
  return undefined
}
