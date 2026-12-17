/**
 * 可视化展示授权登记（对话内 HTML 可视化）：Host 的查看租约 → 随机 grant 的临时展示授权。
 *
 * 引用不是读取能力：Host 核过持久引用与归属后签发租约，Main 在这里换成随机 grant，`cogent-html://<grant>/…`
 * 只提供本次 grant 的页面、Host 登记过的内嵌图片与清单内的受控字体，不提供路径路由、目录枚举或任意代理。
 * 本文件不依赖 Electron（登记、页面内图片提取与响应头策略都是纯逻辑，便于单测）；协议响应在 display-protocol.ts。
 */
import { createHash, randomBytes } from 'node:crypto'
import { HTML_RENDER_LIMITS, HTML_RENDER_PLUGIN_DOMAIN, HTML_RENDER_PLUGIN_SCHEME, HTML_RENDER_SCHEME, type HtmlRenderLease } from '../../../protocol'
import { blankRawTextBodies, startTags } from '../../../shared/html-render/markup'

const TOKEN = /^[a-f0-9]{48}$/
const MIME = /^image\/[a-z0-9.+-]+$/
export type HtmlRenderScheme = typeof HTML_RENDER_SCHEME | typeof HTML_RENDER_PLUGIN_SCHEME

/** 授权的存活条件：查看的会话、所属窗口文档与签发它的 Host 进程代次。 */
export interface HtmlRenderBinding {
  sessionId: string
  windowId: number
  docGen: number
  hostGeneration: number
}

export interface HtmlRenderGrant {
  readonly token: string
  readonly origin: string
  readonly leaseId: string
  readonly renderId: string
  readonly title: string
  readonly sha256: string
  readonly html: string
  /** Host 登记的内嵌图片；页面写了序号而登记表里没有的保持 undefined */
  readonly images: ReadonlyArray<{ mime: string; bytes: Buffer | undefined }>
  readonly binding: HtmlRenderBinding
}

/**
 * 从冻结页面取出 Host 登记的内嵌图片：只认 Host 的写法（`<img` 后紧跟 data-cogent-image，src 是 data URI），
 * 序号与类型同租约登记表逐项对上。页面自己写的同名属性取不到登记表之外的字节。
 */
export function extractHtmlRenderImages(html: string, registry: ReadonlyArray<{ mime: string }>): Array<Buffer | undefined> {
  const images: Array<Buffer | undefined> = registry.map(() => undefined)
  for (const tag of startTags(blankRawTextBodies(html))) {
    if (tag.name !== 'img') continue
    const index = tag.attributes.at(0)
    if (index === undefined || index.name !== 'data-cogent-image' || index.value === undefined || !/^\d{1,6}$/.test(index.value)) continue
    const number = Number(index.value)
    const source = tag.attributes.find((attribute) => attribute.name === 'src')?.value
    if (source === undefined || images[number] !== undefined) continue
    const data = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(source)
    if (data === null || data[1] !== registry[number]?.mime) continue
    images[number] = Buffer.from(data[2], 'base64')
  }
  return images
}

/**
 * 可视化页面的响应头 CSP：策略真源（页面里的 meta 只能进一步限制）。sandbox 只放开脚本——没有同源、
 * 表单、弹窗、下载；不放开 eval、Worker、嵌套网页与任何网络来源，图表库以内联脚本进入页面。
 * 随包字体只从当前授权地址的字库路由交付。
 */
export function htmlRenderPageCsp(origin: string): string {
  return [
    'sandbox allow-scripts',
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    `font-src data: ${origin}/font/`,
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
}

/** 受控资源（放大查看的图片、字体）的响应头：只作字节交付，不能当文档或脚本执行。 */
export function htmlRenderAssetCsp(): string {
  return "default-src 'none'; sandbox"
}

export const htmlRenderPageUrl = (grant: HtmlRenderGrant): string => `${grant.origin}/page.html`
export const htmlRenderImageUrl = (grant: HtmlRenderGrant, index: number): string => `${grant.origin}/image/${index}`

export function isHtmlRenderRoute(url: URL, scheme: HtmlRenderScheme): boolean {
  return url.protocol === `${scheme}:` &&
    (scheme === HTML_RENDER_SCHEME || url.hostname.endsWith(`.${HTML_RENDER_PLUGIN_DOMAIN}`))
}

/** 地址里的 grant；不是本协议、形状不对或带了端口与凭据的返回 undefined（一个 grant 只有一种地址写法）。 */
export function htmlRenderToken(url: URL, scheme: HtmlRenderScheme = HTML_RENDER_SCHEME): string | undefined {
  if (!isHtmlRenderRoute(url, scheme) || url.port !== '' || url.username !== '' || url.password !== '') return undefined
  const token = scheme === HTML_RENDER_SCHEME ? url.hostname : url.hostname.slice(0, -HTML_RENDER_PLUGIN_DOMAIN.length - 1)
  return TOKEN.test(token) ? token : undefined
}

export class HtmlRenderGrants {
  private readonly byToken = new Map<string, HtmlRenderGrant>()
  private readonly leaseTokens = new Map<string, string>()
  private readonly byDocument = new Map<string, Set<string>>()

  constructor(private readonly scheme: HtmlRenderScheme = HTML_RENDER_SCHEME) {}

  /** 租约换成 grant：页面字节先按租约摘要核对，核对不了的不签。 */
  issue(lease: HtmlRenderLease, binding: HtmlRenderBinding): HtmlRenderGrant {
    if (typeof lease.html !== 'string' || Buffer.byteLength(lease.html) > HTML_RENDER_LIMITS.pageBytes) throw new Error('可视化页面超出展示预算')
    if (createHash('sha256').update(lease.html, 'utf8').digest('hex') !== lease.sha256) throw new Error('可视化页面与租约摘要不符')
    if (lease.images.some((image) => typeof image.mime !== 'string' || !MIME.test(image.mime))) throw new Error('可视化图片登记表损坏')
    const images = extractHtmlRenderImages(lease.html, lease.images).map((bytes, index) => Object.freeze({ mime: lease.images[index].mime, bytes }))
    const token = randomBytes(24).toString('hex')
    const host = this.scheme === HTML_RENDER_SCHEME ? token : `${token}.${HTML_RENDER_PLUGIN_DOMAIN}`
    const grant: HtmlRenderGrant = Object.freeze({
      token,
      origin: `${this.scheme}://${host}`,
      leaseId: lease.leaseId,
      renderId: lease.renderId,
      title: lease.title,
      sha256: lease.sha256,
      html: lease.html,
      images: Object.freeze(images),
      binding: Object.freeze({ ...binding })
    })
    // 同一租约重复签发以新的为准：旧 token 一并摘掉，不留两份都能用的授权
    this.drop(this.leaseTokens.get(grant.leaseId) ?? '')
    this.byToken.set(grant.token, grant)
    this.leaseTokens.set(grant.leaseId, grant.token)
    const document = `${binding.windowId}:${binding.docGen}`
    const tokens = this.byDocument.get(document) ?? new Set<string>()
    tokens.add(grant.token)
    this.byDocument.set(document, tokens)
    return grant
  }

  get(token: string): HtmlRenderGrant | undefined { return this.byToken.get(token) }
  /** 地址此刻对应的租约：不是本协议、形状不对、不存在或已失效都返回 undefined（不改变登记） */
  leaseOf(raw: string): string | undefined {
    let grant: HtmlRenderGrant | undefined
    try { const token = htmlRenderToken(new URL(raw), this.scheme); grant = token === undefined ? undefined : this.byToken.get(token) } catch { grant = undefined }
    return grant?.leaseId
  }
  byLease(leaseId: string): HtmlRenderGrant | undefined {
    const token = this.leaseTokens.get(leaseId)
    return token === undefined ? undefined : this.byToken.get(token)
  }

  release(leaseId: string): HtmlRenderGrant | undefined {
    const token = this.leaseTokens.get(leaseId)
    if (token === undefined) return undefined
    const grant = this.byToken.get(token)
    this.drop(token)
    return grant
  }

  /** 文档代次结束（重载、崩溃、关闭）：这一代文档持有的 grant 全部失效。 */
  releaseDocument(windowId: number, docGen: number): HtmlRenderGrant[] {
    return this.dropAll(this.byDocument.get(`${windowId}:${docGen}`) ?? new Set())
  }

  /** 窗口里不属于当前文档代次的 grant 全部失效（重载、渲染进程崩溃后旧代文档的授权）。docGen 给 -1 表示整个窗口。 */
  releaseWindowExcept(windowId: number, docGen: number): HtmlRenderGrant[] {
    return this.dropAll([...this.byToken.values()].filter((grant) => grant.binding.windowId === windowId && grant.binding.docGen !== docGen).map((grant) => grant.token))
  }

  clear(): HtmlRenderGrant[] { return this.dropAll([...this.byToken.keys()]) }
  get size(): number { return this.byToken.size }

  private dropAll(tokens: Iterable<string>): HtmlRenderGrant[] {
    const dropped: HtmlRenderGrant[] = []
    for (const token of tokens) { const grant = this.byToken.get(token); if (this.drop(token) && grant !== undefined) dropped.push(grant) }
    return dropped
  }

  private drop(token: string): boolean {
    const grant = this.byToken.get(token)
    if (grant === undefined) return false
    this.byToken.delete(token)
    this.leaseTokens.delete(grant.leaseId)
    const document = `${grant.binding.windowId}:${grant.binding.docGen}`
    const tokens = this.byDocument.get(document)
    tokens?.delete(token)
    if (tokens !== undefined && tokens.size === 0) this.byDocument.delete(document)
    return true
  }
}
