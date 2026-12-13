/** 仅给经过桌面文件服务复核的 HTML 授权静态目录；不开放 file:// 或整个工作区。 */
import { createShutdownTask } from '../../../node/shutdown'
import { randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, relative, sep } from 'node:path'
import { protocol, type Session } from 'electron'
import type { FileViewPreviewPolicy } from '../../../shared/file-views'
import { checkPreviewResource, createPreviewPolicy } from '../file-views/preview-policy'
import { BLOCKED_PREVIEW_NAMES } from './policy'
import { desktopInstance, inDesktopInstance } from '../application/context'

export function registerBrowserScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: 'cogent-preview', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
}
export function containedFile(root: string, target: string): boolean {
  const path = relative(root, target)
  return path !== '' && !isAbsolute(path) && !path.split(sep).includes('..')
}
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.avif': 'image/avif', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.webm': 'video/webm', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8'
}
export interface BrowserPreviewSource { kind: 'current' | 'delivery'; path: string; entryPath?: string; policy?: FileViewPreviewPolicy; readResource: (relativePath: string) => Promise<{ bytes: Uint8Array; mime: string }>; release: () => Promise<void> }
interface Grant { owner: string; partition: string | undefined; entryPath: string; policy?: FileViewPreviewPolicy; provider: BrowserPreviewSource }
/** 预览页只读本授权目录：脚本/样式可内联（本地 HTML 常态），但任何外部 origin 都被阻断，避免把同源读到的文件外带。 */
const PREVIEW_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
export class BrowserLocalPreview {
  private readonly instance = desktopInstance()
  readonly hosts = new Set<string>()
  private readonly grants = new Map<string, Grant>()
  private readonly releases = new Map<Grant, Promise<void>>()
  private readonly failed = new Map<Grant, unknown>()
  private closed = false
  private stopping: Promise<void> | undefined
  install(session: Session, partition?: string): () => Promise<void> {
    session.protocol.handle('file', () => Response.error())
    // 授权按签发 Profile 的 partition 隔离：私密 Profile 不能凭同一个 id 读取普通 Profile 的预览。
    try { session.protocol.handle('cogent-preview', request => inDesktopInstance(this.instance, () => this.respond(request, partition))) }
    catch (error) { session.protocol.unhandle('file'); throw error }
    return createShutdownTask([
      { name: '预览协议', close: () => session.protocol.unhandle('cogent-preview') },
      { name: '文件协议', close: () => session.protocol.unhandle('file') }
    ])
  }
  async authorizeSource(owner: string, source: BrowserPreviewSource, partition?: string): Promise<string> {
    this.requireActive()
    if (!/\.html?$/i.test(source.path)) throw new Error('网页预览仅支持本地 HTML 文件')
    const current = source.kind === 'current'
      ? source.policy === undefined ? await createPreviewPolicy(source.path) : { policy: source.policy, entryPath: source.entryPath ?? relative(source.policy.root.realPath, source.path).split(sep).join('/') }
      : undefined
    const entryPath = current?.entryPath ?? basename(source.path)
    if (current !== undefined) await checkPreviewResource(current.policy, entryPath)
    this.requireActive()
    const id = randomUUID()
    this.grants.set(id, { owner, partition, entryPath, policy: current?.policy, provider: source })
    this.hosts.add(id)
    return `cogent-preview://${id}/${entryPath.split('/').map(encodeURIComponent).join('/')}`
  }
  revokeUrl(value: string): void {
    const id = new URL(value).hostname, grant = this.grants.get(id)
    if (!grant) return
    this.grants.delete(id); this.hosts.delete(id)
    this.release(grant)
  }
  /** 新入口已成功导航后才替换；签发或导航失败时旧页面仍持有原授权。 */
  commit(owner: string, value: string): void {
    const id = new URL(value).hostname
    if (this.grants.get(id)?.owner !== owner) throw new Error('网页资源授权已失效或归属不匹配')
    for (const [otherId, grant] of this.grants) if (grant.owner === owner && otherId !== id) this.revokeUrl(`cogent-preview://${otherId}/`)
  }
  revoke(owner: string): void {
    for (const [id, grant] of this.grants) if (grant.owner === owner) {
      this.grants.delete(id); this.hosts.delete(id)
      this.release(grant)
    }
  }
  /** 插件退役必须等来源租约真正释放；旧 View 销毁后不能留写入跨到下一实例。 */
  dispose(): Promise<void> {
    if (this.stopping) return this.stopping
    const retry = this.closed
    this.closed = true
    this.stopping = (async () => {
      if (retry) for (const grant of [...this.failed.keys()]) this.release(grant)
      for (const id of [...this.grants.keys()]) this.revokeUrl(`cogent-preview://${id}/`)
      await Promise.all(this.releases.values())
      if (this.failed.size) throw new AggregateError([...this.failed.values()], '网页资源授权释放失败')
    })().catch(error => { this.stopping = undefined; throw error })
    return this.stopping
  }
  private release(grant: Grant): void {
    if (this.releases.has(grant)) return
    this.failed.delete(grant)
    // 撤销时同步通知来源，既有标签关闭合同不跨微任务推迟 release。
    const release = async (): Promise<void> => { await grant.provider.release() }
    const operation = release().catch(error => {
      this.failed.set(grant, error)
      console.error('网页资源授权释放失败', error)
    }).finally(() => { this.releases.delete(grant) })
    this.releases.set(grant, operation)
  }
  private requireActive(): void { if (this.closed) throw new Error('网页预览已关闭') }
  private async respond(request: Request, partition: string | undefined): Promise<Response> {
    const url = new URL(request.url)
    const grant = this.grants.get(url.hostname)
    if (!grant || grant.partition !== partition || (request.method !== 'GET' && request.method !== 'HEAD')) return new Response(null, { status: 403 })
    try {
      const parts = url.pathname.slice(1).split('/').map(decodeURIComponent)
      if (parts.some(part => !part || /[\\/:\0]/.test(part) || BLOCKED_PREVIEW_NAMES.test(part))) return new Response(null, { status: 403 })
      const resourcePath = parts.join('/')
      if (grant.policy !== undefined) await checkPreviewResource(grant.policy, resourcePath)
      const relativePath = resourcePath === grant.entryPath ? '' : resourcePath
      const value = await grant.provider.readResource(relativePath)
      return new Response(request.method === 'HEAD' ? null : value.bytes, { headers: { 'Content-Type': MIME[extname(parts.at(-1)!).toLowerCase()] ?? value.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': PREVIEW_CSP } })
    } catch { return new Response(null, { status: 404 }) }
  }
}
