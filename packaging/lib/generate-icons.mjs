#!/usr/bin/env node
/**
 * 从品牌 PNG 母版生成多分辨率图标；缩放复用项目已有的 @napi-rs/canvas。
 *
 * 为默认项目组或新项目组生成合规多分辨率图标资产：
 * - linux/{16x16,24x24,32x32,48x48,64x64,96x96,128x128,256x256,512x512}.png
 * - icon.png (512x512), tray.png (64x64)
 * - icon.ico / tray.ico（16/24/32/48/64 采用 32bpp BMP DIB 以兼容 NSIS makensis/rcedit，256 采用 PNG）
 *
 * 用法：node packaging/lib/generate-icons.mjs [输出目录] [母版 PNG]
 * 默认母版为 packaging/icons/cogent/source.png，保留已确认的造型、材质和透明圆角。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { createCanvas, loadImage } from '@napi-rs/canvas'

const LINUX_SIZES = [16, 24, 32, 48, 64, 96, 128, 256, 512]
const ICO_SIZES = [16, 24, 32, 48, 64, 256]
const DEFAULT_SOURCE = fileURLToPath(new URL('../icons/cogent/source.png', import.meta.url))

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * 4 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4)
  }
  const idat = deflateSync(raw, { level: 9 })
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

/** 32bpp DIB 帧（兼容 NSIS makensis 与 Windows Explorer） */
function encodeBmpDibFrame(size, rgba) {
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8) // XOR + AND mask
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16) // BI_RGB

  const xorData = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y
    for (let x = 0; x < size; x++) {
      const s = (srcRow * size + x) * 4
      const d = (y * size + x) * 4
      xorData[d] = rgba[s + 2] // B
      xorData[d + 1] = rgba[s + 1] // G
      xorData[d + 2] = rgba[s] // R
      xorData[d + 3] = rgba[s + 3] // A
    }
  }
  const andRowBytes = Math.ceil(size / 32) * 4
  const andMask = Buffer.alloc(andRowBytes * size)
  return Buffer.concat([header, xorData, andMask])
}

function encodeIco(frames) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2) // ICO
  header.writeUInt16LE(frames.length, 4)

  const dirEntries = []
  let offset = 6 + frames.length * 16
  for (const { size, data } of frames) {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry[2] = 0
    entry[3] = 0
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    dirEntries.push(entry)
    offset += data.length
  }
  return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.data)])
}

export async function generateIconSet(targetDir, sourceFile = DEFAULT_SOURCE) {
  const source = await loadImage(resolve(sourceFile))
  if (source.width !== source.height) throw new Error('图标母版必须为正方形')
  const outDir = resolve(targetDir)
  const linuxDir = join(outDir, 'linux')
  mkdirSync(linuxDir, { recursive: true })

  const pngBySize = new Map()
  for (const size of LINUX_SIZES) {
    const canvas = createCanvas(size, size)
    const context = canvas.getContext('2d')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(source, 0, 0, size, size)
    const rgba = Buffer.from(context.getImageData(0, 0, size, size).data)
    const png = encodePng(size, size, rgba)
    pngBySize.set(size, { rgba, png })
    writeFileSync(join(linuxDir, `${size}x${size}.png`), png)
  }

  writeFileSync(join(outDir, 'icon.png'), pngBySize.get(512).png)
  writeFileSync(join(outDir, 'tray.png'), pngBySize.get(64).png)

  const icoFrames = ICO_SIZES.map((size) => {
    const { rgba, png } = pngBySize.get(size)
    return {
      size,
      data: size >= 256 ? png : encodeBmpDibFrame(size, rgba)
    }
  })
  const icoBuffer = encodeIco(icoFrames)
  writeFileSync(join(outDir, 'icon.ico'), icoBuffer)
  writeFileSync(join(outDir, 'tray.ico'), icoBuffer)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ?? 'packaging/icons/cogent'
  await generateIconSet(target, process.argv[3])
  console.log(`[icons] 已生成图标集: ${resolve(target)}`)
}
