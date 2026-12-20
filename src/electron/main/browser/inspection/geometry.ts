/** CSS 视口内的投影与裁交。旋转、透视及 frame 嵌套都在同一几何层换算。 */
import type { ReferenceBox, ReferenceOutline, ReferencePoint } from '../../../../shared/browser/reference'

type Matrix = [number, number, number, number, number, number, number, number, number]
export type Transform = (point: ReferencePoint) => ReferencePoint
export const identity: Transform = point => point
export const project = (points: ReferenceOutline, transform: Transform): ReferenceOutline => points.map(transform)
export const right = (box: ReferenceBox): number => box.x + box.width
export const bottom = (box: ReferenceBox): number => box.y + box.height
export const center = (box: ReferenceBox): ReferencePoint => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })
export function corners({ x, y, width, height }: ReferenceBox): ReferenceOutline {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
}
export function bounds(points: ReferenceOutline): ReferenceBox {
  const x = Math.min(...points.map(p => p.x)), y = Math.min(...points.map(p => p.y))
  return { x, y, width: Math.max(...points.map(p => p.x)) - x, height: Math.max(...points.map(p => p.y)) - y }
}

function map(matrix: Matrix): Transform {
  const [a, b, c, d, e, f, g, h, i] = matrix
  return ({ x, y }) => {
    const w = g * x + h * y + i
    return { x: (a * x + b * y + c) / w, y: (d * x + e * y + f) / w }
  }
}

function invert([a, b, c, d, e, f, g, h, i]: Matrix): Matrix {
  return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f,
    d * h - e * g, b * g - a * h, a * e - b * d]
}

/** 由 frame 的内容四边形求局部客户端坐标到父视口的映射。 */
export function frameTransform(quad: ReferenceOutline, width: number, height: number) {
  if (quad.length !== 4 || width <= 0 || height <= 0 || area(quad) < 0.01) return
  const [a, b, c, d] = quad
  const dx = a.x - b.x + c.x - d.x, dy = a.y - b.y + c.y - d.y
  const bx = b.x - c.x, by = b.y - c.y, cx = d.x - c.x, cy = d.y - c.y
  const determinant = bx * cy - cx * by
  if (Math.abs(determinant) < 1e-6 || !Number.isFinite(determinant)) return
  const g = (dx * cy - cx * dy) / determinant, h = (bx * dy - dx * by) / determinant
  if ([1 + g, 1 + h, 1 + g + h].some(w => w <= 0.001)) return
  const matrix: Matrix = [(b.x - a.x + g * b.x) / width, (d.x - a.x + h * d.x) / height, a.x,
    (b.y - a.y + g * b.y) / width, (d.y - a.y + h * d.y) / height, a.y, g / width, h / height, 1]
  return { forward: map(matrix), inverse: map(invert(matrix)) }
}

const cross = (a: ReferencePoint, b: ReferencePoint, p: ReferencePoint) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
function signedArea(polygon: ReferenceOutline): number {
  return polygon.reduce((sum, p, index) => {
    const q = polygon[(index + 1) % polygon.length]
    return sum + p.x * q.y - p.y * q.x
  }, 0) / 2
}
export const area = (polygon: ReferenceOutline): number => Math.abs(signedArea(polygon))
export function contains(polygon: ReferenceOutline, point: ReferencePoint): boolean {
  const direction = Math.sign(signedArea(polygon))
  return direction !== 0 && polygon.every((p, index) => direction * cross(p, polygon[(index + 1) % polygon.length], point) >= -1e-6)
}

export function clip(polygon: ReferenceOutline, boundary: ReferenceOutline): ReferenceOutline {
  const sign = Math.sign(signedArea(boundary))
  if (sign === 0) return []
  let output = polygon
  for (let i = 0; i < boundary.length && output.length > 0; i++) {
    const a = boundary[i], b = boundary[(i + 1) % boundary.length], input = output
    output = []
    let previous = input.at(-1)!
    for (const point of input) {
      const p = sign * cross(a, b, previous), q = sign * cross(a, b, point)
      if ((p >= 0) !== (q >= 0)) {
        const t = p / (p - q)
        output.push({ x: previous.x + t * (point.x - previous.x), y: previous.y + t * (point.y - previous.y) })
      }
      if (q >= 0) output.push(point)
      previous = point
    }
  }
  return area(output) > 0.01 ? output : []
}

export function overlaps(a: ReferenceBox, b: ReferenceBox): boolean {
  return a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a)
}

export function closeOutlines(a: ReferenceOutline[], b: ReferenceOutline[], tolerance: number): boolean {
  return a.length === b.length && a.every((path, i) => path.length === b[i].length &&
    path.every((p, j) => Math.hypot(p.x - b[i][j].x, p.y - b[i][j].y) <= tolerance))
}
