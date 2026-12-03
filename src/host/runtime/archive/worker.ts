/** ZIP Worker：压缩输入有界读取，逐块写私有 staging；CRC/实际预算全部通过才报告完成。 */
import { parentPort, workerData } from 'node:worker_threads'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { visitZip } from '../../../shared/safe-zip'
import type { ArchiveReply, ArchiveRequest } from './types'

const request = workerData as ArchiveRequest
let output: number | undefined
try {
  if (!isAbsolute(request.sourcePath) || !isAbsolute(request.destination)) throw new Error('归档源与暂存路径必须为绝对路径')
  if (!Number.isSafeInteger(request.limits.compressedBytes) || request.limits.compressedBytes < 0) throw new Error('ZIP 压缩字节预算无效')
  const source = openSync(request.sourcePath, 'r')
  let bytes: Buffer
  try {
    const stat = fstatSync(source)
    if (!stat.isFile()) throw new Error('归档源不是普通文件')
    if (stat.size > request.limits.compressedBytes) throw new Error('ZIP 压缩字节超过预算')
    bytes = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(source, bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset)
      if (count === 0) throw new Error('归档读取期间已被截断')
      offset += count
    }
    const after = fstatSync(source)
    if (readSync(source, Buffer.allocUnsafe(1), 0, 1, offset) !== 0 || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('归档读取期间已变更，请重试')
  } finally { closeSync(source) }
  // 目的叶目录必须全新，拒绝已有目录/链接；上层由 store 创建且为私有 staging。
  mkdirSync(request.destination, { mode: 0o700 })
  const stats = visitZip(bytes, request.limits, {
    onEntry(entry) {
      const target = join(request.destination, ...entry.name.split('/'))
      if (entry.directory) mkdirSync(target, { recursive: true, mode: 0o700 })
      else { mkdirSync(dirname(target), { recursive: true, mode: 0o700 }); output = openSync(target, 'wx', 0o600) }
    },
    onData(entry, chunk, final) {
      if (entry.directory) return
      let offset = 0
      while (offset < chunk.byteLength) offset += writeSync(output!, chunk, offset, chunk.byteLength - offset)
      if (final) { closeSync(output!); output = undefined }
    }
  })
  parentPort!.postMessage({ ok: true, stats } satisfies ArchiveReply)
} catch (error) {
  parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies ArchiveReply)
} finally {
  if (output !== undefined) closeSync(output)
  parentPort!.close()
}
