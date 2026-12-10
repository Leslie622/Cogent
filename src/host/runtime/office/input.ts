/** Host 与 worker 共用的有界输入读取；不导入 ExcelJS/原生引擎，避免阻塞 Host 冷启动。 */
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { open, mkdir, rm } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { basename, join } from 'node:path'
import { FILE_LIMITS } from '../../../shared/files'

export interface OfficeInput {
  path?: string
  grant?: { url: string; instanceId: string; handle: string; size: number; name?: string }
  /** 仅由 Host 工具签入；Owner 在排队结束读取时复核已登记产物，worker 只收到输入快照路径。 */
  outputSessionId?: string
  /** Host 候选解析器签入的冻结摘要；流式快照完成后复核，防排队或读取期间换稿。 */
  expectedSha256?: string
}
export class OfficeEngineError extends Error {
  constructor(readonly code: 'OFFICE_BACKEND_REQUIRED' | 'OFFICE_INVALID_INPUT' | 'OFFICE_UNSUPPORTED' | 'OFFICE_CORRUPT' | 'OFFICE_LIMIT' | 'pagination_unresolved', message: string) { super(message) }
}
export const OFFICE_LIMITS = { inputBytes: 200 * 1024 * 1024, renderPages: 50, defaultRenderScale: 1.5, renderScale: 2, renderMaxPixels: 40_000_000, textChars: 2_000_000 }

async function* grantChunks(input: NonNullable<OfficeInput['grant']>, signal?: AbortSignal, maxBytes = OFFICE_LIMITS.inputBytes): AsyncGenerator<Buffer> {
  if (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > maxBytes) throw new OfficeEngineError('OFFICE_LIMIT', '输入超限')
  let offset = 0
  for (;;) {
    signal?.throwIfAborted()
    const response = await fetch(`${input.url}/read?offset=${offset}&length=${FILE_LIMITS.chunk}`, { headers: { 'X-Cogent-Instance': input.instanceId, 'X-Cogent-Grant': input.handle }, signal, redirect: 'error' })
    if (!response.ok) throw new OfficeEngineError('OFFICE_INVALID_INPUT', `受控读取失败：HTTP ${response.status}`)
    const chunk = Buffer.from(await response.arrayBuffer())
    offset += chunk.byteLength
    if (chunk.byteLength > FILE_LIMITS.chunk || offset > input.size || offset > maxBytes) throw new OfficeEngineError('OFFICE_LIMIT', '受控输入超限')
    yield chunk
    if (response.headers.get('x-chunk-done') === '1' || chunk.byteLength === 0) break
  }
  if (offset !== input.size) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '受控读取不完整')
}

/** Host只做有界流式快照/摘要；解析器在worker读取快照，避免主循环持有/哈希200MiB Buffer。 */
export async function snapshotInput(input: OfficeInput, directory: string, signal?: AbortSignal, maxBytes = OFFICE_LIMITS.inputBytes): Promise<{ path: string; name: string; sha256: string }> {
  signal?.throwIfAborted()
  const name = input.path !== undefined ? basename(input.path) : basename(input.grant?.name ?? 'document')
  const path = join(directory, name), hash = createHash('sha256')
  const file = input.path !== undefined ? await open(input.path, 'r') : undefined
  try {
    if (file !== undefined) {
      const info = await file.stat()
      if (!info.isFile() || info.size > maxBytes) throw new OfficeEngineError('OFFICE_LIMIT', '输入超限')
    } else if (input.grant === undefined) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '缺少输入')
    await mkdir(directory, { recursive: true })
    let count = 0
    const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
      count += chunk.length
      if (count > maxBytes) return done(new OfficeEngineError('OFFICE_LIMIT', '输入超限'))
      hash.update(chunk); done(null, chunk)
    } })
    const source = file !== undefined ? file.createReadStream({ autoClose: false }) : Readable.from(grantChunks(input.grant!, signal, maxBytes))
    await pipeline(source, meter, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
    signal?.throwIfAborted()
    const sha256 = hash.digest('hex')
    if (input.expectedSha256 !== undefined && sha256 !== input.expectedSha256) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '办公输入与冻结候选摘要不符')
    return { path, name, sha256 }
  } catch (error) { await rm(path, { force: true }); throw error }
  finally { await file?.close() }
}

export async function readInput(input: OfficeInput, signal?: AbortSignal, maxBytes = OFFICE_LIMITS.inputBytes): Promise<{ bytes: Buffer; name: string }> {
  signal?.throwIfAborted()
  if (input.path !== undefined) {
    const file = await open(input.path, 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > maxBytes) throw new OfficeEngineError('OFFICE_LIMIT', '输入超限')
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
        size += (chunk as Buffer).length
        if (size > maxBytes) throw new OfficeEngineError('OFFICE_LIMIT', '输入超限')
        chunks.push(chunk as Buffer)
      }
      signal?.throwIfAborted()
      return { bytes: Buffer.concat(chunks), name: basename(input.path) }
    } finally { await file.close() }
  }
  if (input.grant !== undefined) {
    if (input.grant.size > maxBytes) throw new OfficeEngineError('OFFICE_LIMIT', '输入超限')
    const chunks: Buffer[] = []
    for await (const chunk of grantChunks(input.grant, signal, maxBytes)) chunks.push(chunk)
    return { bytes: Buffer.concat(chunks), name: input.grant.name ?? `grant-${createHash('sha256').update(input.grant.handle).digest('hex').slice(0, 8)}` }
  }
  throw new OfficeEngineError('OFFICE_INVALID_INPUT', '缺少输入（path 或 grant）')
}
