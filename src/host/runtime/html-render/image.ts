/**
 * 本地图片的真实字节核验（对话内 HTML 可视化）：类型只认魔数与头部解析，扩展名与页面自报的 MIME 不作数。
 *
 * 页面里的图片引用是模型或页面给出的路径文字；读到的字节要能作为图片解释才允许嵌入，否则既会让成品带破图，
 * 也可能把任意文件带进页面。尺寸上限沿用文件预览的像素预算（解码后的内存由它约束）。
 */
import { imageSize } from 'image-size'
import { FILE_LIMITS } from '../../../shared/files'

export interface HtmlImage {
  mime: string
  /** 像素尺寸；SVG 没有固定位图尺寸 */
  width?: number
  height?: number
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const latin1 = (bytes: Buffer, at: number, length: number): string => bytes.subarray(at, at + length).toString('latin1')

function sniff(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const head = latin1(bytes, 0, Math.min(bytes.length, 16))
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif'
  if (head.startsWith('RIFF') && latin1(bytes, 8, 4) === 'WEBP') return 'image/webp'
  if (head.startsWith('BM')) return 'image/bmp'
  if (bytes.length >= 6 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return 'image/x-icon'
  if (latin1(bytes, 4, 4) === 'ftyp' && /avif|avis/.test(latin1(bytes, 8, 32))) return 'image/avif'
  return undefined
}

/** SVG 是文本：只认以 XML 声明、DOCTYPE、注释或 `<svg` 起头且确有 `<svg` 元素的 UTF-8 文本。 */
function isSvg(bytes: Buffer): boolean {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return false }
  return /^\uFEFF?\s*(?:<\?xml|<!doctype\s+svg|<!--|<svg(?=[\s/>]))/i.test(text) && /<svg(?=[\s/>])/i.test(text)
}

/** 认出图片类型并核头部尺寸；认不出或超出像素预算时抛出可修改的原因。 */
export function readHtmlImage(bytes: Uint8Array): HtmlImage {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (isSvg(buffer)) return { mime: 'image/svg+xml' }
  const mime = sniff(buffer)
  if (mime === undefined) throw new Error('不是可识别的图片字节（支持 PNG、JPEG、GIF、WebP、BMP、ICO、AVIF、SVG）')
  let size: { width: number; height: number; type?: string }
  try { size = imageSize(buffer) }
  catch { throw new Error('图片头部损坏或不是完整的图片文件') }
  if (!(size.width > 0 && size.height > 0)) throw new Error('图片尺寸无法从字节确认')
  if (size.width * size.height > FILE_LIMITS.pixels) throw new Error(`图片超过 ${FILE_LIMITS.pixels / 10_000} 万像素，请先缩小再引用`)
  return { mime, width: size.width, height: size.height }
}

export function imageDataUri(mime: string, bytes: Uint8Array): string {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return `data:${mime};base64,${buffer.toString('base64')}`
}
