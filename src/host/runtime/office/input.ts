/** Host 与 worker 共用的有界输入读取；不导入 ExcelJS/原生引擎，避免阻塞 Host 冷启动。 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { FILE_LIMITS } from '../../../shared/files'

export interface OfficeInput {
  path?: string
  grant?: { url: string; instanceId: string; handle: string; size: number; name?: string }
  /** 仅由 Host 工具签入；Owner 在排队结束读取时复核已登记产物，worker 只收到输入快照路径。 */
  outputSessionId?: string
}
export class OfficeEngineError extends Error {
  constructor(readonly code: 'OFFICE_BACKEND_REQUIRED' | 'OFFICE_INVALID_INPUT' | 'OFFICE_UNSUPPORTED' | 'OFFICE_CORRUPT' | 'OFFICE_LIMIT', message: string) { super(message) }
}
export const OFFICE_LIMITS = { inputBytes: 200 * 1024 * 1024, renderPages: 50, renderScale: 2, renderMaxPixels: 40_000_000, textChars: 2_000_000 }

export async function readInput(input: OfficeInput, signal?: AbortSignal): Promise<{ bytes: Buffer; name: string }> {
  signal?.throwIfAborted()
  if (input.path !== undefined) {
    if (statSync(input.path).size > OFFICE_LIMITS.inputBytes) throw new OfficeEngineError('OFFICE_LIMIT', '输入超限')
    const bytes = readFileSync(input.path)
    if (bytes.byteLength > OFFICE_LIMITS.inputBytes) throw new OfficeEngineError('OFFICE_LIMIT', `输入超过 ${OFFICE_LIMITS.inputBytes} 字节上限`)
    return { bytes, name: basename(input.path) }
  }
  if (input.grant !== undefined) {
    if (input.grant.size > OFFICE_LIMITS.inputBytes) throw new OfficeEngineError('OFFICE_LIMIT', '输入超限')
    const chunks: Buffer[] = []
    let offset = 0
    for (;;) {
      signal?.throwIfAborted()
      const response = await fetch(`${input.grant.url}/read?grant=${encodeURIComponent(input.grant.handle)}&offset=${offset}&length=${FILE_LIMITS.chunk}`, { headers: { 'X-Cogent-Instance': input.grant.instanceId }, signal })
      if (!response.ok) throw new OfficeEngineError('OFFICE_INVALID_INPUT', `受控读取失败：HTTP ${response.status}`)
      const chunk = Buffer.from(await response.arrayBuffer())
      chunks.push(chunk); offset += chunk.byteLength
      if (offset > OFFICE_LIMITS.inputBytes || offset > input.grant.size) throw new OfficeEngineError('OFFICE_LIMIT', '受控输入超限')
      if (response.headers.get('x-chunk-done') === '1' || chunk.byteLength === 0) break
    }
    if (offset !== input.grant.size) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '受控读取不完整')
    return { bytes: Buffer.concat(chunks), name: input.grant.name ?? `grant-${createHash('sha256').update(input.grant.handle).digest('hex').slice(0, 8)}` }
  }
  throw new OfficeEngineError('OFFICE_INVALID_INPUT', '缺少输入（path 或 grant）')
}
