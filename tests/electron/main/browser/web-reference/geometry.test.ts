/** 框架映射和截图裁切的纯几何验收，实际像素另由 Electron 探针测量。 */
import { describe, expect, it } from 'vitest'
import { area, bounds, clip, closeOutlines, corners, frameTransform, project } from '../../../../../src/electron/main/browser/web-reference/geometry'

describe('网页引用的坐标', () => {
  it('跨两层透视和旋转能正逆换算，父裁切不会扩大可见范围', () => {
    const parent = [{ x: 20, y: 10 }, { x: 210, y: 32 }, { x: 191, y: 180 }, { x: 1, y: 135 }]
    const local = [{ x: 72, y: 30 }, { x: 170, y: 9 }, { x: 184, y: 125 }, { x: 90, y: 143 }]
    const draw = frameTransform(parent, 180, 120)!
    const inner = frameTransform(local, 100, 80)!
    const point = { x: 20.25, y: 42.5 }
    const root = draw.forward(inner.forward(point))
    expect(inner.inverse(draw.inverse(root)).x).toBeCloseTo(point.x, 7)
    expect(inner.inverse(draw.inverse(root)).y).toBeCloseTo(point.y, 7)
    const projected = project(project(corners({ x: 0, y: 0, width: 100, height: 80 }), inner.forward), draw.forward)
    expect(closeOutlines([projected], [project(local, draw.forward)], 0.00001)).toBe(true)
    const clipped = clip(projected, parent)
    expect(area(clipped)).toBeGreaterThan(0)
    expect(area(clipped)).toBeLessThan(area(projected))
    expect(bounds(clipped).width).toBeLessThanOrEqual(bounds(parent).width)
  })

  it('折叠框架和完全被裁切的目标不给出描边', () => {
    expect(frameTransform(corners({ x: 10, y: 10, width: 0, height: 80 }), 100, 80)).toBeUndefined()
    expect(clip(corners({ x: 50, y: 60, width: 4, height: 5 }), corners({ x: 0, y: 0, width: 10, height: 10 }))).toEqual([])
  })
})
