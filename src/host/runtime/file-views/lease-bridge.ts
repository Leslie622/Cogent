/**
 * FileLeaseBridge（docs/计划/插件座实现.md §7.3）：把 Host FileViewsService 的存活 lease 变成
 * 独立办公 MCP 服务（office-runtime 子进程）可用的**短命、不可猜测、只读**分块读取端点。
 *
 * 合同：
 * - 只接受绑定了 `instanceId + grantHandle` 的请求（均用Header，不把token放URL）；
 * - 零字节落盘、零路径字符串：办公服务拿不到任何磁盘路径，只能按 offset/length 读块与取 stat；
 * - 标签关闭、换文件、lease 释放、窗口重载时 Host 调 `revoke` 旧句柄立即失效（403）；
 * - 仅监听 127.0.0.1 随机端口，Host 进程生命周期内有效；请求体/凭据不记日志。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { reserveInternalEndpoint } from '../../../node/endpoint-policy'
import { readFile } from 'node:fs/promises'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import type { OfficeJobResult } from '../office/engine'
import type { FileViewLease } from '../../../shared/file-views'
import { FILE_LIMITS } from '../../../shared/files'
import type { FileViewsService } from './service'

export interface LeaseGrant {
  grantHandle: string
  instanceId: string
  windowId: number
  leaseId: string
  version: string
  mime: string
  size: number
  name: string
  issuedAt: number
}

export interface LeaseGrantDescriptor { grantHandle: string; version: string; mime: string; size: number; name: string }

const GRANT_TTL_MS = 30 * 60 * 1000

export class FileLeaseBridge {
  private readonly grants = new Map<string, LeaseGrant>()
  private server?: Server
  private url?: string
  private releaseEndpoint?: () => void
  private readonly references = new Map<string, number>()
  private readonly renders = new Map<string, { controller: AbortController; result: Promise<{ images: OfficeJobResult; text: OfficeJobResult }> }>()
  private readonly structures = new Map<string, { controller: AbortController; result: Promise<OfficeJobResult> }>()

  /** FileViewsService 在 SessionManager 之后构造：以 getter 延迟绑定，避免 sessions → apps → leaseBridge → fileViews → sessions 的构造环 */
  constructor(private readonly service: () => FileViewsService, private readonly office?: () => OfficeRuntimeOwner) {}

  /** 启动 loopback 端点（惰性、幂等）；返回基址供 Host 注入办公服务子进程 env */
  async ensureEndpoint(): Promise<string> {
    if (this.url !== undefined) return this.url
    this.server = createServer((req, res) => { void this.respond(req, res).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { 'Cache-Control': 'no-store' })
      process.stderr.write(`[host] file bridge request failed: ${error instanceof Error ? error.name : 'unknown'}\n`)
      res.end('file bridge failed')
    }) })
    this.server.requestTimeout = 30_000
    this.server.headersTimeout = 10_000
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(0, '127.0.0.1', () => { this.server!.off('error', reject); resolve() })
    })
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('FileLeaseBridge 端点未就绪')
    this.url = `http://127.0.0.1:${address.port}`
    this.releaseEndpoint = reserveInternalEndpoint(address.port)
    return this.url
  }

  /** 已启动的 loopback 基址（Host 启动时 ensureEndpoint 后恒有值） */
  get endpointUrl(): string | undefined { return this.url }

  /** 为存活 `(windowId, leaseId)` 签发短命只读令牌；lease 不存在/不属该窗口直接拒绝 */
  issue(instanceId: string, windowId: number, leaseId: string): LeaseGrantDescriptor {
    const lease: FileViewLease = this.service().cloneLease(windowId, leaseId)
    const descriptor = lease.descriptor
    if (descriptor.delivery === undefined && descriptor.canonicalKey === undefined) throw new Error('文件租约缺少真实路径')
    const grant: LeaseGrant = {
      grantHandle: randomBytes(24).toString('base64url'), instanceId, windowId, leaseId: lease.leaseId,
      version: descriptor.version, mime: descriptor.mime, size: descriptor.size, name: descriptor.name,
      issuedAt: Date.now()
    }
    this.grants.set(grant.grantHandle, grant)
    this.references.set(instanceId, (this.references.get(instanceId) ?? 0) + 1)
    return { grantHandle: grant.grantHandle, version: grant.version, mime: grant.mime, size: grant.size, name: grant.name }
  }

  /** 吊销某实例的全部（或指定）句柄并释放克隆 lease（标签关闭 / 换文件 / 窗口重载 / 草稿转会话后旧句柄） */
  revoke(instanceId: string, grantHandle?: string): void {
    for (const [handle, grant] of this.grants) {
      if (grant.instanceId !== instanceId || (grantHandle !== undefined && handle !== grantHandle)) continue
      this.grants.delete(handle)
      this.renders.get(handle)?.controller.abort()
      this.renders.delete(handle)
      this.structures.get(handle)?.controller.abort()
      this.structures.delete(handle)
      try { this.service().release(grant.windowId, grant.leaseId) }
      catch { /* 克隆 lease 已随窗口 epoch 重置释放 */ }
    }
    // 只吊销一个句柄时，同实例的其他授权仍然存活，引用计数不能整体删除。
    const remaining = [...this.grants.values()].filter(item => item.instanceId === instanceId).length
    if (remaining === 0) this.references.delete(instanceId)
    else this.references.set(instanceId, remaining)
  }

  live(grantHandle: string, instanceId: string): LeaseGrant | undefined {
    const grant = this.grants.get(grantHandle)
    if (grant === undefined || grant.instanceId !== instanceId) return undefined
    if (Date.now() - grant.issuedAt > GRANT_TTL_MS) { this.revoke(instanceId, grantHandle); return undefined }
    return grant
  }

  async readAll(grantHandle: string, instanceId: string, signal: AbortSignal): Promise<{ name: string; bytes: Buffer }> {
    const grant = this.live(grantHandle, instanceId)
    if (grant === undefined || grant.size > FILE_LIMITS.binary) throw new Error('文件租约已失效或超过导入大小上限')
    const chunks: Buffer[] = []
    for (let offset = 0; offset < grant.size;) {
      signal.throwIfAborted()
      const chunk = await this.service().readChunk(grant.windowId, { leaseId: grant.leaseId, version: grant.version, operationId: randomUUID(), offset, length: FILE_LIMITS.chunk })
      const bytes = Buffer.from(chunk.base64, 'base64')
      if (bytes.length === 0) throw new Error('文件副本读取不完整')
      chunks.push(bytes); offset += bytes.length
    }
    signal.throwIfAborted()
    if (this.live(grantHandle, instanceId) === undefined) throw new Error('导入期间租约已撤销')
    return { name: grant.name, bytes: Buffer.concat(chunks) }
  }

  private async respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const instanceId = req.headers['x-cogent-instance']
    const grantHandle = req.headers['x-cogent-grant']
    const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers })
      res.end(body)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { send(405, 'method not allowed'); return }
    if (typeof instanceId !== 'string' || typeof grantHandle !== 'string') { send(403, 'forbidden'); return }
    const grant = this.live(grantHandle, instanceId)
    if (grant === undefined) { send(403, 'grant invalid'); return }
    const windowId = grant.windowId
    // stat/缓存图片同样复核真实文件版本，不能让已变更文件继续沿旧授权读取。
    try { if (url.pathname !== '/read') await this.service().readChunk(windowId, { leaseId: grant.leaseId, version: grant.version, operationId: randomUUID(), offset: 0, length: 1 }) }
    catch { this.revoke(instanceId, grantHandle); send(409, 'file version changed'); return }
    if (this.office !== undefined && url.pathname === '/structure') {
      let cached = this.structures.get(grantHandle)
      if (cached === undefined) {
        const controller = new AbortController()
        const result = this.office().convert({ grant: { url: this.url!, instanceId, handle: grantHandle, size: grant.size, name: grant.name } }, 'model', controller.signal)
        cached = { controller, result }; this.structures.set(grantHandle, cached)
        void result.catch(() => { if (this.structures.get(grantHandle)?.result === result) this.structures.delete(grantHandle) })
      }
      const result = await cached.result
      if (this.live(grantHandle, instanceId) === undefined) { send(403, 'grant invalid'); return }
      const file = result.files.find(file => file.mime === 'application/json')
      if (file === undefined || file.bytes > 6 * 1024 * 1024) { send(413, 'document structure exceeds 6 MiB'); return }
      send(200, await readFile(file.path), { 'Content-Type': 'application/json' }); return
    }
    if (this.office !== undefined && ['/render', '/image', '/text'].includes(url.pathname)) {
      let cached = this.renders.get(grantHandle)
      if (cached === undefined) {
        const controller = new AbortController()
        const input = { grant: { url: this.url!, instanceId, handle: grantHandle, size: grant.size, name: grant.name } }
        const owner = this.office()
        const result = Promise.all([owner.render(input, { scale: 1 }, controller.signal), owner.convert(input, /\.xlsx$/i.test(grant.name) ? 'json' : 'txt', controller.signal)])
          .then(([images, text]) => ({ images, text }))
        cached = { controller, result }; this.renders.set(grantHandle, cached)
        void result.catch(() => { if (this.renders.get(grantHandle)?.result === result) this.renders.delete(grantHandle) })
      }
      const result = await cached.result
      if (this.live(grantHandle, instanceId) === undefined) { send(403, 'grant invalid'); return }
      const images = result.images.files.filter(file => file.mime === 'image/png')
      if (url.pathname === '/render') {
        send(200, JSON.stringify({ name: grant.name, version: grant.version, count: images.length, pages: result.images.details?.pages ?? [], warnings: result.images.warnings }), { 'Content-Type': 'application/json' })
      } else if (url.pathname === '/text') {
        const file = result.text.files.find(file => file.mime === 'text/plain' || file.mime === 'application/json')
        if (file === undefined || file.bytes > 2_000_000) { send(413, 'text unavailable or too large'); return }
        send(200, await readFile(file.path), { 'Content-Type': 'text/plain; charset=utf-8' })
      } else {
        const index = Number(url.searchParams.get('index'))
        const file = Number.isSafeInteger(index) && index >= 0 ? images.at(index) : undefined
        if (file === undefined) { send(404, 'page not found'); return }
        if (file.bytes > 8 * 1024 * 1024) { send(413, 'page too large'); return }
        send(200, await readFile(file.path), { 'Content-Type': 'image/png' })
      }
      return
    }
    if (url.pathname === '/stat') {
      send(200, req.method === 'HEAD' ? '' : JSON.stringify({ version: grant.version, mime: grant.mime, size: grant.size, name: grant.name }), { 'Content-Type': 'application/json' })
      return
    }
    if (url.pathname !== '/read') { send(404, 'not found'); return }
    const offset = Number(url.searchParams.get('offset') ?? '0')
    const length = Number(url.searchParams.get('length') ?? String(FILE_LIMITS.chunk))
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1 || length > FILE_LIMITS.chunk || offset > grant.size) { send(400, 'range'); return }
    try {
      const chunk = await this.service().readChunk(windowId, { leaseId: grant.leaseId, version: grant.version, operationId: randomUUID(), offset, length })
      const bytes = Buffer.from(chunk.base64, 'base64')
      send(200, req.method === 'HEAD' ? '' : bytes, { 'Content-Type': 'application/octet-stream', 'X-Chunk-Offset': String(offset), 'X-Chunk-Next': String(chunk.nextOffset), 'X-Chunk-Done': chunk.done ? '1' : '0' })
    } catch (error) {
      // 文件磁盘版本变化 → 旧句柄失效（版本不符由 readChunk 拒绝）
      send(error instanceof Error && /version|版本/i.test(error.message) ? 409 : 500, error instanceof Error ? error.message : String(error))
    }
  }

  async dispose(): Promise<void> {
    for (const instanceId of [...this.references.keys()]) this.revoke(instanceId)
    const server = this.server
    this.server = undefined; this.url = undefined
    if (server !== undefined) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })
    this.releaseEndpoint?.(); this.releaseEndpoint = undefined
  }
}
