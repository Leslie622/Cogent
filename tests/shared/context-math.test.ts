import { describe, expect, it } from 'vitest'
import { alignTokens, allocateCells, easedExtent, layoutCells, layoutTiles, squarify } from '../../src/shared/context/math'

const area = (rect: { w: number; h: number }) => rect.w * rect.h

describe('squarify', () => {
  it('瓦片面积和 = 绘制面积，且互不重叠', () => {
    const entries = [
      { key: 'a', value: 50 },
      { key: 'b', value: 25 },
      { key: 'c', value: 15 },
      { key: 'd', value: 10 }
    ]
    const rect = { x: 0, y: 0, w: 300, h: 100 }
    const tiles = squarify(entries, rect)
    expect(tiles).toHaveLength(4)
    const total = tiles.reduce((sum, tile) => sum + area(tile), 0)
    expect(total).toBeCloseTo(rect.w * rect.h, 6)
    for (let i = 0; i < tiles.length; i += 1) {
      for (let j = i + 1; j < tiles.length; j += 1) {
        const a = tiles[i]
        const b = tiles[j]
        const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        expect(overlapW <= 1e-6 || overlapH <= 1e-6).toBe(true)
      }
    }
  })

  it('长宽比有界（同权重下不出现极端条）', () => {
    const tiles = squarify(
      Array.from({ length: 8 }, (_, index) => ({ key: String(index), value: 10 + index })),
      { x: 0, y: 0, w: 320, h: 120 }
    )
    for (const tile of tiles) {
      expect(Math.max(tile.w / tile.h, tile.h / tile.w)).toBeLessThan(12)
    }
  })

  it('空输入与零值返回空', () => {
    expect(squarify([], { x: 0, y: 0, w: 10, h: 10 })).toEqual([])
    expect(squarify([{ key: 'a', value: 0 }], { x: 0, y: 0, w: 10, h: 10 })).toEqual([])
  })
})

describe('easedExtent', () => {
  it('满足下限、上界与单调性', () => {
    expect(easedExtent(200, 0)).toBe(0)
    expect(easedExtent(200, 0.0001)).toBe(36)
    expect(easedExtent(200, 1)).toBe(200)
    const values = [0.02, 0.1, 0.4, 0.7].map((share) => easedExtent(200, share))
    expect(values).toEqual([...values].sort((a, b) => a - b))
  })
})

describe('allocateCells', () => {
  it('总和恒等于格数，且每段至少一格', () => {
    const got = allocateCells([70, 20, 10], 400)
    expect(got.reduce((sum, value) => sum + value, 0)).toBe(400)
    expect(got.every((value) => value >= 1)).toBe(true)
    expect(got[0]).toBeGreaterThan(got[1])
  })

  it('格数少于段数时允许 0', () => {
    const got = allocateCells([5, 3, 2], 2)
    expect(got.reduce((sum, value) => sum + value, 0)).toBe(2)
  })
})

describe('alignTokens', () => {
  it('Σ = 总量，且全为非负整数', () => {
    const got = alignTokens([3, 5, 2], 147_000)
    expect(got.reduce((sum, value) => sum + value, 0)).toBe(147_000)
    expect(got.every((value) => Number.isInteger(value) && value >= 0)).toBe(true)
  })

  it('总量小于段数时只给前几段', () => {
    const got = alignTokens([1, 1, 1], 2)
    expect(got.reduce((sum, value) => sum + value, 0)).toBe(2)
  })

  it('估算全零而总量大于零时退化分配', () => {
    const got = alignTokens([0, 0, 0], 3)
    expect(got).toEqual([1, 1, 1])
  })
})

describe('layoutTiles', () => {
  const parts = [
    { kind: 'system', tokens: 659, items: [{ tokens: 659 }] },
    { kind: 'tools', tokens: 4300, items: [{ tokens: 1000 }, { tokens: 3300 }] },
    { kind: 'chat', tokens: 81, items: [{ tokens: 81 }] }
  ]

  it('小占比分类不出现细条，剩余空间单独成块', () => {
    const tiles = layoutTiles(parts, 5040, 1_000_000, 848, 271)
    const free = tiles.find((tile) => tile.free)
    expect(free?.tokens).toBe(994_960)
    for (const tile of tiles) {
      expect(Math.min(tile.w, tile.h)).toBeGreaterThanOrEqual(14)
    }
  })

  it('类内面积不足时退回整块分类，条目仍可查', () => {
    const tiles = layoutTiles(
      [{ kind: 'chat', tokens: 100, items: [{ tokens: 60 }, { tokens: 40 }] }],
      100,
      100,
      200,
      12
    )
    expect(tiles).toHaveLength(1)
    expect(tiles[0]).toMatchObject({ kind: 'chat', item: -1, merged: false, items: [0, 1] })
  })
})

describe('layoutCells', () => {
  it('按窗口缩放已用格，并把格子映射到条目', () => {
    const cells = layoutCells(
      [{ kind: 'tools', tokens: 500, items: [{ tokens: 400 }, { tokens: 100 }] }],
      500,
      1000
    )
    expect(cells.filter((cell) => cell !== null)).toHaveLength(200)
    expect(cells[0]).toEqual({ kind: 'tools', item: 0 })
    expect(cells[159]).toEqual({ kind: 'tools', item: 0 })
    expect(cells[160]).toEqual({ kind: 'tools', item: 1 })
    expect(cells[199]).toEqual({ kind: 'tools', item: 1 })
    expect(cells[200]).toBeNull()
  })

  it('空上下文全部是剩余格，满窗口没有剩余格', () => {
    const part = { kind: 'tools', tokens: 500, items: [{ tokens: 500 }] }
    expect(layoutCells([part], 0, 1000).every((cell) => cell === null)).toBe(true)
    expect(layoutCells([part], 500, 500).every((cell) => cell !== null)).toBe(true)
  })
})
