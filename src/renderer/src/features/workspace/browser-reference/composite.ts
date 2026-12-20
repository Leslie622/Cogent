/** 把手绘 SVG 笔触叠合到 Main 脱敏裁图后的 PNG 上，保证隐私遮盖先于手绘合成。 */
import type { ReferenceBox, ReferenceOutline, ReferencePoint } from '@shared/browser/reference'

export interface DrawStroke {
  id: string
  points: ReferencePoint[]
  bounds: ReferenceBox
  color: string
  width: number
}

export function strokeBounds(points: readonly ReferencePoint[], pad = 0.012): ReferenceBox {
  let minX = 1, minY = 1, maxX = 0, maxY = 0
  for (const point of points) {
    if (point.x < minX) minX = point.x
    if (point.y < minY) minY = point.y
    if (point.x > maxX) maxX = point.x
    if (point.y > maxY) maxY = point.y
  }
  const x = Math.max(0, minX - pad)
  const y = Math.max(0, minY - pad)
  const right = Math.min(1, maxX + pad)
  const bottom = Math.min(1, maxY + pad)
  return { x, y, width: Math.max(0.01, right - x), height: Math.max(0.01, bottom - y) }
}

export function unionBoxes(boxes: readonly ReferenceBox[]): ReferenceBox | null {
  if (boxes.length === 0) return null
  let minX = 1, minY = 1, maxX = 0, maxY = 0
  for (const box of boxes) {
    if (box.x < minX) minX = box.x
    if (box.y < minY) minY = box.y
    if (box.x + box.width > maxX) maxX = box.x + box.width
    if (box.y + box.height > maxY) maxY = box.y + box.height
  }
  return { x: Math.max(0, minX), y: Math.max(0, minY), width: Math.min(1, maxX) - Math.max(0, minX), height: Math.min(1, maxY) - Math.max(0, minY) }
}

export function outlinesBox(outlines: readonly ReferenceOutline[]): ReferenceBox | null {
  const points = outlines.flat()
  if (points.length === 0) return null
  return strokeBounds(points, 0)
}

export async function compositeStrokesOnPng(
  base64Png: string,
  cropBox: ReferenceBox,
  strokes: readonly DrawStroke[]
): Promise<string> {
  if (strokes.length === 0 || cropBox.width <= 0 || cropBox.height <= 0) return base64Png
  const image = new Image()
  const url = 'data:image/png;base64,' + base64Png
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('无法合成手绘标注'))
    image.src = url
  })
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth || 1
  canvas.height = image.naturalHeight || 1
  const context = canvas.getContext('2d')
  if (context === null) return base64Png
  context.drawImage(image, 0, 0)
  context.lineCap = 'round'
  context.lineJoin = 'round'
  const scaleX = canvas.width / cropBox.width
  const scaleY = canvas.height / cropBox.height
  for (const stroke of strokes) {
    if (stroke.points.length < 2) continue
    context.strokeStyle = stroke.color
    context.lineWidth = Math.max(2, stroke.width * (canvas.width / Math.max(1, cropBox.width * 600)))
    context.beginPath()
    stroke.points.forEach((point, index) => {
      const x = (point.x - cropBox.x) * scaleX
      const y = (point.y - cropBox.y) * scaleY
      if (index === 0) context.moveTo(x, y)
      else context.lineTo(x, y)
    })
    context.stroke()
  }
  const dataUrl = canvas.toDataURL('image/png')
  canvas.width = 0
  canvas.height = 0
  return dataUrl.slice('data:image/png;base64,'.length)
}

export function strokePathD(points: readonly ReferencePoint[]): string {
  if (points.length === 0) return ''
  return points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`).join(' ')
}
