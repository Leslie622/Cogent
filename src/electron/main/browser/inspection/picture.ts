/** 截取已绑定 guest 的当前画面。返回前按选区裁切，并在 Main 遮盖可能泄露的数据。 */
import { nativeImage, type NativeImage, type WebContents } from 'electron'
import type { ReferenceOutline, ReferencePoint } from '../../../../shared/browser/reference'
import type { FrameSpace } from './frames'
import { bounds, project } from './geometry'

const maxPixels = 40_000_000
const maxPngBytes = 8 * 1024 * 1024
const maxScreenshotBytes = 16 * 1024 * 1024
export type FrameCaptureSource = WebContents | { key: object; capture: () => Promise<NativeImage> }
const pendingCapture = new WeakSet<object>()
export class ReferencePictureError extends Error {}

export async function captureFullPagePng(source: FrameCaptureSource, signal: AbortSignal): Promise<Buffer> {
  const frame = await captureFrame(source, signal)
  signal.throwIfAborted()
  if (frame.isEmpty()) throw new ReferencePictureError('网页画面不可用，请恢复窗口后重试')
  const scaleFactor = Math.max(1, ...frame.getScaleFactors())
  const { width, height } = frame.getSize(scaleFactor)
  if (width <= 0 || height <= 0 || width * height > maxPixels)
    throw new ReferencePictureError('网页画面过大，请缩小窗口重试')
  const png = frame.toPNG()
  if (png.length === 0 || png.length > maxScreenshotBytes)
    throw new ReferencePictureError('网页截图超出 16 MiB，请缩小窗口重试')
  return png
}

/** 截取整页视口并遮盖受保护像素；超过模型图片上限时等比缩小，返回 Buffer 与 base64。 */
export async function captureMaskedFullPagePng(
  source: FrameCaptureSource,
  root: FrameSpace,
  masks: ReferenceOutline[],
  signal: AbortSignal
): Promise<{ png: Buffer; base64: string }> {
  const frame = await captureFrame(source, signal)
  signal.throwIfAborted()
  if (frame.isEmpty()) throw new ReferencePictureError('网页画面不可用，请恢复窗口后重试')
  const scaleFactor = Math.max(1, ...frame.getScaleFactors())
  const { width, height } = frame.getSize(scaleFactor)
  if (width <= 0 || height <= 0 || width * height > maxPixels)
    throw new ReferencePictureError('网页画面过大，请缩小窗口重试')
  const bitmap = Buffer.from(frame.toBitmap({ scaleFactor }))
  if (bitmap.length !== width * height * 4)
    throw new ReferencePictureError('网页画面尺寸无法核实，请缩小窗口重试')
  const { surfaceWidth, surfaceHeight, offsetX, offsetY } = root.view
  const scaleX = width / surfaceWidth, scaleY = height / surfaceHeight
  const pixel = ({ x, y }: ReferencePoint) => ({ x: (x - offsetX) * scaleX, y: (y - offsetY) * scaleY })
  const solid = Buffer.from([44, 44, 44, 255])
  for (const path of masks) {
    const mask = bounds(project(path, pixel))
    const top = Math.max(0, Math.floor(mask.y - 2)), bottom = Math.min(height - 1, Math.ceil(mask.y + mask.height + 2))
    const start = Math.max(0, Math.floor(mask.x - 2)), end = Math.min(width, Math.ceil(mask.x + mask.width + 2))
    if (start >= end) continue
    for (let y = top; y <= bottom; y++) {
      bitmap.fill(solid, (y * width + start) * 4, (y * width + end) * 4)
    }
  }
  const image = nativeImage.createFromBitmap(bitmap, { width, height, scaleFactor: 1 })
  let png = image.toPNG()
  let base64 = png.toString('base64')
  const limit = 2 * 1024 * 1024
  for (const ratio of [0.75, 0.5, 0.35]) {
    if (base64.length <= limit) break
    const resized = image.resize({ width: Math.max(1, Math.round(width * ratio)), quality: 'good' })
    png = resized.toPNG()
    base64 = png.toString('base64')
  }
  if (png.length === 0 || base64.length > limit)
    throw new ReferencePictureError('截图超出大小上限，请缩小窗口重试')
  return { png, base64 }
}

export async function captureReferencePicture(source: FrameCaptureSource, root: FrameSpace, outlines: ReferenceOutline[], masks: ReferenceOutline[],
  signal: AbortSignal) {
  const frame = await captureFrame(source, signal)
  signal.throwIfAborted()
  if (frame.isEmpty()) throw new ReferencePictureError('网页画面不可用，请恢复窗口后重试')
  const scaleFactor = Math.max(1, ...frame.getScaleFactors())
  const { width, height } = frame.getSize(scaleFactor)
  if (width <= 0 || height <= 0 || width * height > maxPixels)
    throw new ReferencePictureError('网页画面过大，请缩小窗口重试')
  const bitmap = frame.toBitmap({ scaleFactor })
  if (bitmap.length !== width * height * 4)
    throw new ReferencePictureError('网页画面尺寸无法核实，请缩小窗口重试')
  const { surfaceWidth, surfaceHeight, offsetX, offsetY } = root.view
  const scaleX = width / surfaceWidth, scaleY = height / surfaceHeight
  if (Math.abs(scaleX - scaleY) * Math.min(surfaceWidth, surfaceHeight) > 3)
    throw new ReferencePictureError('网页画面与视口比例不一致，请重试')
  const pixel = ({ x, y }: ReferencePoint) => ({ x: (x - offsetX) * scaleX, y: (y - offsetY) * scaleY })
  const included = outlines.map(path => project(path, pixel))
  const masked = masks.map(path => bounds(project(path, pixel)))
  const box = bounds(included.flat())
  const left = Math.max(0, Math.ceil(box.x)), top = Math.max(0, Math.ceil(box.y))
  const right = Math.min(width, Math.floor(box.x + box.width)), bottom = Math.min(height, Math.floor(box.y + box.height))
  const cropWidth = right - left, cropHeight = bottom - top
  if (cropWidth <= 0 || cropHeight <= 0 || cropWidth * cropHeight > maxPixels) throw new ReferencePictureError('截图范围无效，请重新选取')
  const output = Buffer.alloc(cropWidth * cropHeight * 4)
  const solid = Buffer.from([44, 44, 44, 255])
  for (let row = 0; row < cropHeight; row++) {
    const y = top + row
    const outputRow = row * cropWidth
    for (const path of included) {
      const span = scanline(path, y + 0.5)
      if (!span) continue
      const start = Math.max(left, Math.ceil(span.min - 0.5)), end = Math.min(right, Math.floor(span.max - 0.5) + 1)
      if (start < end) bitmap.copy(output, (outputRow + start - left) * 4, (y * width + start) * 4, (y * width + end) * 4)
    }
    for (const mask of masked) {
      if (y < mask.y - 2 || y > mask.y + mask.height + 2) continue
      const start = Math.max(left, Math.floor(mask.x - 2)), end = Math.min(right, Math.ceil(mask.x + mask.width + 2))
      if (start < end) output.fill(solid, (outputRow + start - left) * 4, (outputRow + end - left) * 4)
    }
  }
  const png = nativeImage.createFromBitmap(output, { width: cropWidth, height: cropHeight, scaleFactor: 1 }).toPNG()
  if (png.length === 0 || png.length > maxPngBytes) throw new ReferencePictureError('选区截图超出 8 MiB，请缩小范围')
  return png.toString('base64')
}

async function captureFrame(source: FrameCaptureSource, signal: AbortSignal): Promise<NativeImage> {
  signal.throwIfAborted()
  const key = 'capture' in source ? source.key : source
  const take = 'capture' in source ? source.capture : () => source.capturePage()
  // capturePage 没有取消接口。应用超时返回后，底层未结束前仍占用本目标。
  if (pendingCapture.has(key)) throw new ReferencePictureError('上一次网页截图仍在结束，请稍后重试')
  pendingCapture.add(key)
  const capture = Promise.resolve().then(() => {
    signal.throwIfAborted()
    return take()
  }).finally(() => { pendingCapture.delete(key) })
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop = () => {}
  try {
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(new Error('网页截图已取消'))
      signal.addEventListener('abort', stop, { once: true })
      timer = setTimeout(() => reject(new ReferencePictureError('网页画面没有及时更新，请重试')), 4000)
    })
    return await Promise.race([capture, cancelled])
  } finally {
    signal.removeEventListener('abort', stop)
    clearTimeout(timer)
  }
}

function scanline(path: ReferenceOutline, y: number): { min: number; max: number } | undefined {
  let min = Infinity, max = -Infinity
  for (let i = 0; i < path.length; i++) {
    const a = path[i], b = path[(i + 1) % path.length]
    if ((a.y > y) === (b.y > y)) continue
    const x = a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y)
    min = Math.min(x, min)
    max = Math.max(x, max)
  }
  if (min < max) return { min, max }
}
