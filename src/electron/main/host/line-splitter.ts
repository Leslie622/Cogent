/**
 * 引擎 stdout/stderr 的按行拆分。readline 不限行长：失控或恶意的 Host 用一行无限帧就能撑爆主进程内存，
 * 这里按字节累计待处理片段，超过上限即停止读取并交调用方处置；完整行才做 UTF-8 解码，跨块的多字节字符不会被打断。
 */
import type { Readable } from 'node:stream'

/** 单帧上限：MCP Apps 资源经 stdio 以 base64 传输（8 MiB 资源 ≈ 11 MiB 帧），64 MiB 留足余量。 */
export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024
export const STDERR_MAX_LINE_BYTES = 1024 * 1024

export function splitLines(
  stream: Readable,
  onLine: (line: string) => void,
  onOverflow: (pendingBytes: number) => void,
  maxBytes = DEFAULT_MAX_LINE_BYTES
): () => void {
  const decoder = new TextDecoder()
  let pending = Buffer.alloc(0)
  let pendingBytes = 0
  let active = true
  const isActive = (): boolean => active
  const emit = (bytes: Buffer): void => {
    const line = bytes.length > 0 && bytes[bytes.length - 1] === 0x0d ? bytes.subarray(0, bytes.length - 1) : bytes
    const text = decoder.decode(line)
    if (text.length > 0) onLine(text)
  }
  const detach = (): void => {
    active = false
    stream.off('data', data)
    stream.off('end', end)
    pending = Buffer.alloc(0)
    pendingBytes = 0
  }
  const append = (bytes: Buffer): boolean => {
    const size = pendingBytes + bytes.length
    if (size > maxBytes) {
      detach()
      onOverflow(size)
      return false
    }
    // 几何增长限制缓冲区和碎片数量；逐字节输入也不会堆积数千万个 Buffer 视图。
    if (size > pending.length) {
      const next = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(size, pending.length * 2, 4096)))
      pending.copy(next, 0, 0, pendingBytes)
      pending = next
    }
    bytes.copy(pending, pendingBytes)
    pendingBytes = size
    return true
  }
  const data = (chunk: Buffer | string): void => {
    if (!active) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let offset = 0
    while (isActive() && offset < bytes.length) {
      const newline = bytes.indexOf(0x0a, offset)
      if (newline < 0) {
        append(bytes.subarray(offset))
        break
      }
      if (!append(bytes.subarray(offset, newline))) return
      const line = pending.subarray(0, pendingBytes)
      pendingBytes = 0
      emit(line)
      offset = newline + 1
    }
  }
  const end = (): void => {
    if (!active) return
    const tail = pending.subarray(0, pendingBytes)
    detach()
    if (tail.length > 0) emit(tail)
  }
  stream.on('data', data)
  stream.on('end', end)
  return detach
}
