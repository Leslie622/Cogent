/** 在渲染画面与原图像素间换算，区域坐标始终相对于内容而非留白。 */
export type Box = { x: number; y: number; width: number; height: number }
export type Point = { x: number; y: number }
export type Drawable = HTMLCanvasElement | HTMLImageElement

function size(source: Drawable) {
  return source instanceof HTMLImageElement
    ? { width: source.naturalWidth, height: source.naturalHeight }
    : { width: source.width, height: source.height }
}

export function drawableBounds(source: Drawable): Box {
  const { x, y, width, height } = source.getBoundingClientRect()
  if (!(source instanceof HTMLImageElement) || getComputedStyle(source).objectFit !== 'contain') return { x, y, width, height }
  const original = size(source)
  const scale = Math.min(width / original.width, height / original.height)
  const w = original.width * scale, h = original.height * scale
  return { x: x + (width - w) / 2, y: y + (height - h) / 2, width: w, height: h }
}

export function intersection(first: Box, second: Box): Box | undefined {
  const x = Math.max(first.x, second.x), y = Math.max(first.y, second.y)
  const width = Math.min(first.x + first.width, second.x + second.width) - x
  const height = Math.min(first.y + first.height, second.y + second.height) - y
  if (width > 0 && height > 0) return { x, y, width, height }
}

export function boxBetween(from: Point, to: Point): Box {
  return { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(from.x - to.x), height: Math.abs(from.y - to.y) }
}

export function relativeBox(box: Box, frame: Box): Box {
  return { x: (box.x - frame.x) / frame.width, y: (box.y - frame.y) / frame.height,
    width: box.width / frame.width, height: box.height / frame.height }
}

export function cropDrawable(source: Drawable, region: Box, fragments?: readonly Box[]): HTMLCanvasElement {
  const { width, height } = size(source)
  // 收窄到完全位于选区的原图像素，边界之外的内容不会进入裁图。
  const x = Math.ceil(region.x * width), y = Math.ceil(region.y * height)
  const right = Math.floor((region.x + region.width) * width), bottom = Math.floor((region.y + region.height) * height)
  const w = right - x, h = bottom - y
  if (w <= 0 || h <= 0 || w * h > 8_000_000) throw new Error('截图范围过小或过大，请重新框选')
  const canvas = document.createElement('canvas')
  canvas.width = w; canvas.height = h
  const ctx = canvas.getContext('2d')
  if (ctx === null) throw new Error('无法准备选区图像')
  if (fragments === undefined) ctx.drawImage(source, x, y, w, h, 0, 0, w, h)
  else for (const fragment of fragments) {
    const left = Math.max(x, Math.ceil(fragment.x * width)), top = Math.max(y, Math.ceil(fragment.y * height))
    const boxWidth = Math.min(right, Math.floor((fragment.x + fragment.width) * width)) - left
    const boxHeight = Math.min(bottom, Math.floor((fragment.y + fragment.height) * height)) - top
    if (boxWidth > 0 && boxHeight > 0) ctx.drawImage(source, left, top, boxWidth, boxHeight, left - x, top - y, boxWidth, boxHeight)
  }
  return canvas
}

export function maskedPng(source: HTMLCanvasElement, masks: readonly Box[]): Promise<File> {
  const canvas = document.createElement('canvas')
  canvas.width = source.width; canvas.height = source.height
  const ctx = canvas.getContext('2d')
  if (ctx === null) throw new Error('无法准备选区图像')
  ctx.drawImage(source, 0, 0)
  ctx.fillStyle = '#000'
  for (const box of masks) {
    const x = Math.floor(box.x * canvas.width), y = Math.floor(box.y * canvas.height)
    const w = Math.ceil((box.x + box.width) * canvas.width) - x
    const h = Math.ceil((box.y + box.height) * canvas.height) - y
    ctx.fillRect(x, y, w, h)
  }
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    canvas.width = 0; canvas.height = 0
    if (blob === null || blob.size > 8 * 1024 * 1024) reject(new Error('选区图像过大，请缩小范围'))
    else resolve(new File([blob], '文件引用.png', { type: 'image/png' }))
  }, 'image/png'))
}
