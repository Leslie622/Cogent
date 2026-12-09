/** onPayload 观测副本的二进制投影：仅识别规范 base64，超预算按单块降级标注，原请求对象保持不变。 */
import { createHash } from 'node:crypto'
import type { InspectBinaryBlob } from '../../protocol'

const THRESHOLD = 8192
export const INSPECT_MAX_BLOB_BYTES = 16 * 1024 ** 2
export interface PayloadProjection { value: unknown; binary: InspectBinaryBlob[]; originalBytes: number }

export function projectInspectPayload(payload: unknown): PayloadProjection {
  const binary = new Map<string, InspectBinaryBlob>(), seen = new Set<object>()
  let totalBinaryBytes = 0
  const walk = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string' && value.length >= THRESHOLD) {
      const data = /^(data:[^,;]+;base64,)([A-Za-z\d+/]*={0,2})$/.exec(value)
      const base64 = data?.[2] ?? (/^(?:data|base64|b64_json|bytes)$/.test(key) ? value : undefined)
      if (base64 !== undefined && base64.length % 4 === 0 && /^[A-Za-z\d+/]*={0,2}$/.test(base64)) {
        const bytes = Buffer.from(base64, 'base64')
        if (bytes.toString('base64') === base64) {
          const sha256 = createHash('sha256').update(bytes).digest('hex')
          const prefix = data === null ? {} : { prefix: data[1] }
          if (binary.has(sha256)) {
            return { $cogentBinary: { sha256, bytes: bytes.length, encoding: 'base64', ...prefix } }
          }
          if (bytes.length <= INSPECT_MAX_BLOB_BYTES && totalBinaryBytes + bytes.length <= INSPECT_MAX_BLOB_BYTES) {
            binary.set(sha256, { sha256, bytes: bytes.length, base64 })
            totalBinaryBytes += bytes.length
            return { $cogentBinary: { sha256, bytes: bytes.length, encoding: 'base64', ...prefix } }
          }
          // 超 16 MiB 累计预算仅降级当前新块，不抛异常丢失本请求已去重的前序图片闭包。
          return { $cogentBinaryOmitted: { sha256, bytes: bytes.length, encoding: 'base64', reason: 'exceeds-16MiB-budget', ...prefix } }
        }
      }
      return value
    }
    if (typeof value !== 'object' || value === null) return value
    if (seen.has(value)) throw new Error('观测请求包含循环引用')
    seen.add(value)
    try {
      if (Array.isArray(value)) return value.map(item => walk(item, key))
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item, name)]))
    } finally { seen.delete(value) }
  }
  const value = walk(payload)
  const original: unknown = JSON.stringify(payload)
  return { value, binary: [...binary.values()], originalBytes: typeof original === 'string' ? Buffer.byteLength(original) : 0 }
}

/** 自包含诊断可用同摘要闭包恢复被投影的字符串，不向文件系统或网络解析引用。 */
export function restoreInspectPayload(value: unknown, blobs: readonly InspectBinaryBlob[]): unknown {
  const byId = new Map(blobs.map(blob => [blob.sha256, blob]))
  const walk = (item: unknown): unknown => {
    if (typeof item !== 'object' || item === null) return item
    if (Array.isArray(item)) return item.map(walk)
    const marker = '$cogentBinary' in item ? item.$cogentBinary as { sha256: string; prefix?: string } : undefined
    if (marker !== undefined) {
      const blob = byId.get(marker.sha256)
      if (blob === undefined || createHash('sha256').update(Buffer.from(blob.base64, 'base64')).digest('hex') !== blob.sha256) throw new Error('观测二进制引用缺失或摘要不符')
      return (marker.prefix ?? '') + blob.base64
    }
    return Object.fromEntries(Object.entries(item).map(([key, part]) => [key, walk(part)]))
  }
  return walk(value)
}
