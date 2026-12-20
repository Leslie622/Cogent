/** 验证浏览器四模式纯浮窗几何辅助函数与笔触路径生成。 */
import { expect, it } from 'vitest'
import { outlinesBox, strokeBounds, strokePathD, unionBoxes } from '@/features/workspace/browser-reference/composite'

it('strokeBounds、unionBoxes 与 outlinesBox 在 0–1 空间正确裁剪并合并', () => {
  const box = strokeBounds([{ x: 0.2, y: 0.3 }, { x: 0.5, y: 0.6 }], 0.02)
  expect(box.x).toBeCloseTo(0.18)
  expect(box.y).toBeCloseTo(0.28)
  expect(box.width).toBeCloseTo(0.34)
  expect(box.height).toBeCloseTo(0.34)

  const clamped = strokeBounds([{ x: 0.005, y: 0.995 }], 0.05)
  expect(clamped.x).toBe(0)
  expect(clamped.y + clamped.height).toBeLessThanOrEqual(1)

  const merged = unionBoxes([
    { x: 0.1, y: 0.2, width: 0.2, height: 0.2 },
    { x: 0.4, y: 0.1, width: 0.3, height: 0.5 }
  ])
  expect(merged).toEqual({ x: 0.1, y: 0.1, width: 0.6, height: 0.5 })

  const outline = outlinesBox([[{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.2 }, { x: 0.6, y: 0.5 }]])
  expect(outline?.x).toBeCloseTo(0.2)
  expect(outline?.y).toBeCloseTo(0.2)
  expect(outline?.width).toBeCloseTo(0.4)
  expect(outline?.height).toBeCloseTo(0.3)
  expect(strokePathD([{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }])).toBe('M0.1,0.2 L0.3,0.4')
})
