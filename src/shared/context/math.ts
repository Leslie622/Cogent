/**
 * 上下文布局与对账的纯函数（Host 与渲染层共用，零依赖）。
 *
 * - squarify：Bruls–Huizing–van Wijk 矩形树图布局（移植 magpie context.js:273-307，MIT）；
 * - easedExtent：已用面积沿长边的 0.35 次缓和，小占比也看得见（同 magpie :321-393）；
 * - allocateCells：方格视图的 400 格最大余数分配（同 magpie :105-132）；
 * - layoutTiles：地图瓦片（外层分类 + 类内条目），含最小面积与细条修正（同 magpie layout.ts:159-244）；
 * - layoutCells：方格单元到条目的映射，按窗口缩放已用格（同 magpie layout.ts:58-89）；
 * - alignTokens：估算拆分对账到实报总量，保证 Σ = 总量且无负值（Pi-meme alignTokens）。
 *
 * 落位：`src/shared/context/`（src/shared 根已平铺 20 余个文件，按物理架构卫生进子目录）。
 */
export interface ContextRect {
  x: number
  y: number
  w: number
  h: number
}

export interface ContextArea {
  key: string
  value: number
}

export interface ContextTile extends ContextRect {
  key: string
  value: number
}

export interface ContextPartLayout {
  kind: string
  tokens: number
  items: readonly { tokens: number }[]
}

export interface ContextMapTile extends ContextRect {
  key: string
  kind: string
  free: boolean
  merged: boolean
  /** 条目在 `part.items` 中的下标；分类/合并/剩余瓦片为 -1。 */
  item: number
  /** 该瓦片覆盖的条目下标（分类瓦片为全部条目）。 */
  items: readonly number[]
  tokens: number
}

export interface ContextCell {
  kind: string
  /** 条目下标；分类没有条目时为 -1。 */
  item: number
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** 按面积降序排好的条目铺进 rect；返回的瓦片面积和 = 有效条目面积（允许浮点误差）。 */
export function squarify(entries: readonly ContextArea[], rect: ContextRect): ContextTile[] {
  const items = entries.filter((entry) => entry.value > 0)
  const total = items.reduce((sum, entry) => sum + entry.value, 0)
  if (total <= 0 || rect.w <= 0 || rect.h <= 0) return []

  const out: ContextTile[] = []
  let x = rect.x
  let y = rect.y
  let w = rect.w
  let h = rect.h
  const scale = (w * h) / total

  const worst = (row: readonly ContextArea[], side: number): number => {
    let sum = 0
    let hi = 0
    let lo = Number.POSITIVE_INFINITY
    for (const entry of row) {
      const size = entry.value * scale
      sum += size
      hi = Math.max(hi, size)
      lo = Math.min(lo, size)
    }
    return Math.max((side * side * hi) / (sum * sum), (sum * sum) / (side * side * lo))
  }

  const lay = (row: readonly ContextArea[]): void => {
    const sum = row.reduce((acc, entry) => acc + entry.value * scale, 0)
    if (w >= h) {
      const columnWidth = sum / h
      let cursor = y
      for (const entry of row) {
        const height = (entry.value * scale) / columnWidth
        out.push({ key: entry.key, value: entry.value, x, y: cursor, w: columnWidth, h: height })
        cursor += height
      }
      x += columnWidth
      w -= columnWidth
    } else {
      const rowHeight = sum / w
      let cursor = x
      for (const entry of row) {
        const width = (entry.value * scale) / rowHeight
        out.push({ key: entry.key, value: entry.value, x: cursor, y, w: width, h: rowHeight })
        cursor += width
      }
      y += rowHeight
      h -= rowHeight
    }
  }

  let row: ContextArea[] = []
  for (const entry of items) {
    const side = Math.min(w, h)
    if (row.length === 0 || worst([...row, entry], side) <= worst(row, side)) {
      row.push(entry)
      continue
    }
    lay(row)
    row = [entry]
  }
  if (row.length > 0) lay(row)
  return out
}

/**
 * 已用段在长边上的长度：`full × share^0.35`，最小 floor，且不超过 full。
 * 0.35 次缓和让 2% 的会话也能读出构成（线性映射时只剩几像素）。
 */
export function easedExtent(full: number, share: number, floor = 36): number {
  if (full <= 0) return 0
  if (share <= 0) return 0
  const eased = full * Math.pow(clamp(share, 0, 1), 0.35)
  return Math.min(full, Math.max(Math.min(floor, full), eased))
}

/** 400 格（或任意 cells）的分配：按占比取整，最大余数补齐；cells ≥ 段数时每段至少 1 格。 */
export function allocateCells(values: readonly number[], cells: number): number[] {
  const count = values.length
  if (count === 0 || cells <= 0) return values.map(() => 0)
  const sum = values.reduce((acc, value) => acc + Math.max(0, value), 0)
  if (sum <= 0) return values.map(() => 0)

  const wanted = values.map((value) => (Math.max(0, value) / sum) * cells)
  const got = wanted.map((value) => Math.max(cells >= count ? 1 : 0, Math.floor(value)))
  let left = cells - got.reduce((acc, value) => acc + value, 0)

  const order = wanted
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction)
  for (let i = 0; left > 0 && order.length > 0; i = (i + 1) % order.length) {
    got[order[i].index] += 1
    left -= 1
  }
  for (let i = got.length - 1; left < 0 && i >= 0; i -= 1) {
    while (left < 0 && got[i] > (cells >= count ? 1 : 0)) {
      got[i] -= 1
      left += 1
    }
  }
  return got
}

function squarifyIndexed(values: readonly number[], rect: ContextRect): Array<ContextTile & { index: number }> {
  return squarify(
    values.map((value, index) => ({ key: String(index), value })),
    rect
  ).map((tile) => ({ ...tile, index: Number(tile.key) }))
}

/** 按面积给每段垫最小权重，避免 1% 的分类只剩一条线。 */
function floorValues(values: readonly number[], area: number): number[] {
  const sum = values.reduce((total, value) => total + value, 0)
  const floor = (sum * 700) / Math.max(1, area)
  return values.map((value) => Math.max(value, floor))
}

/**
 * 地图瓦片：外层按分类 squarify，类内再按条目 squarify。
 * 与 magpie 相同：小占比先垫最小面积，细条迭代修正；类内条目放不下时退回整块分类。
 * `used` / `window` 为 token 数，`width` / `height` 为像素尺寸；剩余空间瓦片固定 key `free`。
 */
export function layoutTiles(
  parts: readonly ContextPartLayout[],
  used: number,
  window: number,
  width: number,
  height: number
): ContextMapTile[] {
  if (width <= 0 || height <= 0) return []
  if (used <= 0 && window <= 0) return []
  const scale = Math.max(window, used, 1)
  const across = width >= height
  const long = across ? width : height
  const usedLength = used < scale ? easedExtent(long, used / scale, 36) : long
  const usedRect = across
    ? { x: 0, y: 0, w: usedLength, h: height }
    : { x: 0, y: 0, w: width, h: usedLength }
  const values = floorValues(
    parts.map((part) => part.tokens),
    usedRect.w * usedRect.h
  )
  let rects = squarifyIndexed(values, usedRect)
  for (let round = 0; round < 8; round += 1) {
    const thin = rects.filter((rect) => Math.min(rect.w, rect.h) < 16)
    if (thin.length === 0) break
    for (const rect of thin) {
      values[rect.index] *= (16 / Math.max(1, Math.min(rect.w, rect.h))) * 1.05
    }
    rects = squarifyIndexed(values, usedRect)
  }

  const tiles: ContextMapTile[] = []
  for (const rect of rects) {
    const part = parts[rect.index]
    const items = part.items
      .map((item, index) => ({ tokens: item.tokens, index }))
      .filter((item) => item.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
    const all = items.map((item) => item.index)
    const base = {
      kind: part.kind,
      tokens: part.tokens,
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h
    }
    const area = rect.w * rect.h
    if (items.length === 0 || area < 3000) {
      tiles.push({ ...base, key: `${part.kind}:part`, free: false, merged: false, item: -1, items: all })
      continue
    }

    const total = items.reduce((sum, item) => sum + item.tokens, 0)
    const kept: typeof items = []
    const rest: typeof items = []
    for (const item of items) {
      if (kept.length < 12 && (item.tokens / total) * area >= 1500) kept.push(item)
      else rest.push(item)
    }
    const groups: Array<{ tokens: number; items: number[]; merged: boolean }> = kept.map((item) => ({
      tokens: item.tokens,
      items: [item.index],
      merged: false
    }))
    if (rest.length === 1 && kept.length === 0) {
      groups.push({ tokens: rest[0].tokens, items: [rest[0].index], merged: false })
    } else if (rest.length > 0) {
      groups.push({
        tokens: rest.reduce((sum, item) => sum + item.tokens, 0),
        items: rest.map((item) => item.index),
        merged: true
      })
    }
    const laid = squarifyIndexed(
      floorValues(
        groups.map((group) => group.tokens),
        area
      ),
      rect
    )
    if (laid.some((cell) => Math.min(cell.w, cell.h) < 14)) {
      tiles.push({ ...base, key: `${part.kind}:part`, free: false, merged: false, item: -1, items: all })
      continue
    }
    for (const cell of laid) {
      const group = groups[cell.index]
      tiles.push({
        ...base,
        key: group.merged ? `${part.kind}:more` : `${part.kind}:${group.items[0]}`,
        x: cell.x,
        y: cell.y,
        w: cell.w,
        h: cell.h,
        tokens: (group.tokens / total) * part.tokens,
        free: false,
        merged: group.merged,
        item: group.merged ? -1 : group.items[0],
        items: group.items
      })
    }
  }

  if (used < scale) {
    const free = scale - used
    const rect = across
      ? { x: usedLength, y: 0, w: width - usedLength, h: height }
      : { x: 0, y: usedLength, w: width, h: height - usedLength }
    tiles.push({
      key: 'free',
      kind: '',
      free: true,
      merged: false,
      item: -1,
      items: [],
      tokens: free,
      ...rect
    })
  }
  return tiles
}

/**
 * 方格单元：已用格按 `used / max(window, used)` 缩放，剩余格补在尾部；
 * 每个单元按条目累计 token 的中点落到一个条目，供悬停定位与点击。
 */
export function layoutCells(
  parts: readonly ContextPartLayout[],
  used: number,
  window: number,
  cells = 400
): Array<ContextCell | null> {
  const scale = Math.max(window, used, 1)
  const usedCells = Math.min(cells, Math.round((used / scale) * cells))
  const counts = allocateCells(
    parts.map((part) => part.tokens),
    Math.min(cells, used > 0 ? Math.max(usedCells, parts.length) : 0)
  )
  const out: Array<ContextCell | null> = []
  parts.forEach((part, partIndex) => {
    const items = part.items
      .map((item, index) => ({ tokens: item.tokens, index }))
      .filter((item) => item.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
    const total = items.reduce((sum, item) => sum + item.tokens, 0)
    let at = 0
    let accumulated = 0
    for (let cell = 0; cell < counts[partIndex]; cell += 1) {
      const middle = ((cell + 0.5) / counts[partIndex]) * total
      while (at < items.length - 1 && accumulated + items[at].tokens < middle) {
        accumulated += items[at].tokens
        at += 1
      }
      out.push({ kind: part.kind, item: items.length === 0 ? -1 : items[at].index })
    }
  })
  while (out.length < cells) out.push(null)
  return out.slice(0, cells)
}

/**
 * 估算拆分对账到总量：按占比缩放、向下取整、余数按小数部分从大到小补齐。
 * 结果全部为非负整数且 Σ = total；total 小于段数时只有前几段得 1（其余 0）。
 */
export function alignTokens(values: readonly number[], total: number): number[] {
  const count = values.length
  const target = Math.max(0, Math.round(total))
  if (count === 0) return []
  const sum = values.reduce((acc, value) => acc + Math.max(0, value), 0)
  if (target === 0) return values.map(() => 0)
  if (sum <= 0) {
    const fallback = values.map(() => 0)
    for (let i = 0; i < Math.min(target, count); i += 1) fallback[i] = 1
    return fallback
  }

  const scaled = values.map((value) => (Math.max(0, value) / sum) * target)
  const out = scaled.map((value) => Math.floor(value))
  let left = target - out.reduce((acc, value) => acc + value, 0)
  const order = scaled
    .map((value, index) => ({ index, fraction: value - Math.floor(value), value: values[index] ?? 0 }))
    .sort((a, b) => b.fraction - a.fraction || b.value - a.value)
  for (let i = 0; left > 0 && order.length > 0; i = (i + 1) % order.length) {
    out[order[i].index] += 1
    left -= 1
  }
  return out
}
