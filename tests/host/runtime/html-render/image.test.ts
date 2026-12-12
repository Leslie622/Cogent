/** 本地图片的真实字节核验：类型只认魔数与头部解析，认不出或超预算的不内嵌。 */
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { imageDataUri, readHtmlImage } from '../../../../src/host/runtime/html-render/image'

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
/** 只有签名与 IHDR 的 PNG：image-size 只读头部，宽度高度可任意指定 */
function png(width: number, height: number): Buffer {
  const chunk = Buffer.alloc(17)
  chunk.writeUInt32BE(13, 0); chunk.write('IHDR', 4, 'ascii'); chunk.writeUInt32BE(width, 8); chunk.writeUInt32BE(height, 12); chunk[16] = 8
  const crc = createHash('sha256').update(chunk.subarray(4)).digest().subarray(0, 4)
  return Buffer.concat([PNG_1X1.subarray(0, 8), chunk, crc, PNG_1X1.subarray(-12)])
}
const U16 = (value: number) => { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(value); return bytes }
const U32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes }
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0000b080020002801011100ffd9', 'hex')
const GIF = Buffer.concat([Buffer.from('GIF89a'), U16(16), U16(8), Buffer.alloc(3)])
const WEBP = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
const BMP = Buffer.concat([Buffer.from('BM'), U32(54), Buffer.alloc(4), U32(54), U32(40), U32(6), U32(4), U16(1), U16(24)])
const ICO = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.from([16, 16, 0, 0]), U16(1), U16(32), U32(22), U32(22)])

it('类型按魔数与头部确认，尺寸从字节读出；扩展名与自报 MIME 不作数', () => {
  expect(readHtmlImage(PNG_1X1)).toEqual({ mime: 'image/png', width: 1, height: 1 })
  expect(readHtmlImage(png(640, 480))).toEqual({ mime: 'image/png', width: 640, height: 480 })
  expect(readHtmlImage(JPEG)).toEqual({ mime: 'image/jpeg', width: 40, height: 32 })
  expect(readHtmlImage(GIF)).toEqual({ mime: 'image/gif', width: 16, height: 8 })
  expect(readHtmlImage(WEBP)).toMatchObject({ mime: 'image/webp' })
  expect(readHtmlImage(BMP)).toEqual({ mime: 'image/bmp', width: 6, height: 4 })
  expect(readHtmlImage(ICO)).toMatchObject({ mime: 'image/x-icon' })
  // 前导 BOM 不算图片字节；文本、空内容与 HTML 都不是图片
  for (const bytes of [Buffer.alloc(0), Buffer.from('hello'), Buffer.from('<html><body>x</body></html>'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), PNG_1X1])]) {
    expect(() => readHtmlImage(bytes), String(bytes.subarray(0, 16))).toThrow('不是可识别的图片字节')
  }
})

it('SVG 是文本：只认以 XML 声明、DOCTYPE、注释或 <svg 起头且确有 <svg 元素的 UTF-8 文本', () => {
  for (const text of ['<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', '\ufeff  <?xml version="1.0"?>\n<svg/>', '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n<svg viewBox="0 0 1 1"/>', '<!-- drawn by hand --><svg/>']) {
    expect(readHtmlImage(Buffer.from(text))).toEqual({ mime: 'image/svg+xml' })
  }
  for (const text of ['<html><body><svg/></body></html>', '<svgx/>', 'plain text mentioning <svg>', '<svg']) expect(() => readHtmlImage(Buffer.from(text))).toThrow('不是可识别的图片字节')
  // 不是合法 UTF-8 的字节不能当文本 SVG
  expect(() => readHtmlImage(Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x2f, 0x3e, 0xff, 0xfe]))).toThrow('不是可识别的图片字节')
})

it('头部损坏、尺寸无法确认与超过像素预算的都给出可修改的原因', () => {
  expect(() => readHtmlImage(PNG_1X1.subarray(0, 12))).toThrow('图片头部损坏或不是完整的图片文件')
  expect(() => readHtmlImage(png(0, 10))).toThrow('图片尺寸无法从字节确认')
  expect(() => readHtmlImage(png(100_000, 100_000))).toThrow('图片超过 4000 万像素')
  // 传 Uint8Array 视图也按实际内容核验
  const view = new Uint8Array(png(8, 8))
  expect(readHtmlImage(view.subarray(0, view.byteLength))).toEqual({ mime: 'image/png', width: 8, height: 8 })
})

it('data URI 按核验后的类型与原字节生成', () => {
  expect(imageDataUri('image/png', PNG_1X1)).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`)
  expect(Buffer.from(imageDataUri('image/svg+xml', Buffer.from('<svg/>')).split(',')[1], 'base64').toString()).toBe('<svg/>')
})
