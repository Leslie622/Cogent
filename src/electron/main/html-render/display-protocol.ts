/**
 * `cogent-html:` 展示协议（对话内 HTML 可视化，docs/计划/对话内HTML可视化实现.md §7.2）。
 *
 * 对话里的可视化块是一个 sandbox="allow-scripts" 的单 iframe，指向 `cogent-html://<grant>/page.html`：
 * 无 allow-same-origin、Node、preload、表单提交/弹窗/下载权限。协议只提供本次 grant 的页面、Host 登记过的
 * 内嵌图片（放大查看）与清单内的受控字体（`/font/<id>`，随包 Web 字体）；响应头是策略真源，页面里的 meta 只能进一步限制。
 * inline 页面仍在主窗所属 Session 的 frame 里，隔离来自 opaque 来源、这里的响应策略与壳边界，与 MCP Apps 同级。
 * 隐藏预览执行器在它自己的非持久 Session 上装同一份响应规则（executor.ts），预览与显示不分叉。
 *
 * 授权随窗口文档代次与 Host 代次失效：不存在、已撤销或已失效的 grant 一律 403，迟到的请求认领不到新一代资源。
 */
import { protocol, session } from 'electron'
import { HTML_RENDER_SCHEME } from '../../../protocol'
import {
  HtmlRenderGrants,
  htmlRenderAssetCsp,
  htmlRenderPageCsp,
  htmlRenderPageUrl,
  htmlRenderToken,
  isHtmlRenderRoute,
  type HtmlRenderBinding,
  type HtmlRenderGrant,
  type HtmlRenderScheme
} from './grants'
import { HTML_RENDER_FONT_IDS } from '../../../shared/html-render/theme'
import type { HtmlRenderFontBytes } from './fonts'
import type { HtmlRenderLease } from '../../../protocol'

/** 一次子 frame 导航的事实（Electron 的 will-frame-navigate / will-redirect 摘要，不带 Electron 类型，便于单测）。 */
export interface HtmlRenderNavigation {
  url: string
  /** 发起导航的 frame 的当前地址；拿不到时缺省 */
  frameUrl?: string
}

/** 受控字体路由 `/font/<id>`：id 必须在有限清单内（与页面 @font-face 共用的名字）。 */
const FONT_PATH = /^\/font\/([a-z0-9-]{1,40})$/

export interface HtmlRenderDisplayPorts {
  hostGeneration: () => number
  /** 窗口仍是受信主窗口且文档代次一致 */
  documentAlive: (windowId: number, docGen: number) => boolean
  /** 受控字体的字节；缺省时 /font/<id> 一律 404，页面按系统字体栈回退 */
  fonts?: (id: string) => Promise<HtmlRenderFontBytes | undefined>
}

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } as const

export class HtmlRenderDisplay {
  readonly grants: HtmlRenderGrants

  constructor(private readonly ports: HtmlRenderDisplayPorts, readonly scheme: HtmlRenderScheme = HTML_RENDER_SCHEME) {
    this.grants = new HtmlRenderGrants(scheme)
  }

  /** 必须在 app ready 前调用（registerSchemesAsPrivileged 只准 ready 前调）。 */
  static registerScheme(): void {
    protocol.registerSchemesAsPrivileged([{ scheme: HTML_RENDER_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
  }

  /** 安装到一个 Session（缺省主窗所在的默认 Session；隐藏执行器装在它自己的非持久分区上）。 */
  install(target: Electron.Session = session.defaultSession): () => void {
    target.protocol.handle(this.scheme, this.handler())
    return () => target.protocol.unhandle(this.scheme)
  }

  /** 本实例的协议处理器：响应规则只此一份，装到哪个 Session 都一样。 */
  handler(): (request: Request) => Promise<Response> {
    return (request) => this.respond(request)
  }

  /** Host 租约 → 展示授权；页面字节在登记时按摘要核对。 */
  issue(lease: HtmlRenderLease, binding: HtmlRenderBinding): HtmlRenderGrant {
    return this.grants.issue(lease, binding)
  }

  pageUrl(grant: HtmlRenderGrant): string { return htmlRenderPageUrl(grant) }

  matches(url: string | undefined): boolean {
    if (url === undefined) return false
    try { return isHtmlRenderRoute(new URL(url), this.scheme) } catch { return false }
  }

  /** 地址是否指向一个仍然有效的 grant（子 frame 导航守卫与协议响应共用同一判定）。 */
  allows(url: string): boolean {
    try { return this.accept(url) !== undefined } catch { return false }
  }

  /**
   * 子 frame 的导航规则（主 frame 不归这里管）：子 frame 只能装载体积有效的 grant 的页面本身。
   * 首次加载来自主文档（frame 还在 about:blank），此后该 frame 只许重载自己的 grant——
   * 页面不能借自导航换成别的文档，也不能把同一 grant 下的受控资源（图片）当文档装进来；页内锚点不经这里。
   */
  navigationAllowed(navigation: HtmlRenderNavigation, windowId: number): boolean {
    let target: URL
    try { target = new URL(navigation.url) } catch { return false }
    if (target.pathname !== '/page.html' || target.search !== '') return false
    const grant = this.accept(navigation.url)
    if (grant === undefined || grant.binding.windowId !== windowId) return false
    const current = navigation.frameUrl
    if (current === undefined || current === '' || current === 'about:blank' || current === 'about:srcdoc') return true
    try { return htmlRenderToken(new URL(current), this.scheme) === grant.token } catch { return false }
  }

  /** Host 换代：旧代签发的授权全部作废。 */
  hostDisconnected(): HtmlRenderGrant[] { return this.grants.clear() }

  dispose(): void { this.grants.clear() }

  private accept(raw: string): HtmlRenderGrant | undefined {
    const token = htmlRenderToken(new URL(raw), this.scheme)
    if (token === undefined) return undefined
    const grant = this.grants.get(token)
    if (grant === undefined) return undefined
    const binding = grant.binding
    if (this.ports.hostGeneration() === binding.hostGeneration && this.ports.documentAlive(binding.windowId, binding.docGen)) return grant
    // 失效的授权顺手摘掉，不再占着页面字节
    this.grants.release(grant.leaseId)
    return undefined
  }

  private async respond(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: BASE_HEADERS })
    let url: URL
    try { url = new URL(request.url) } catch { return new Response(null, { status: 403, headers: BASE_HEADERS }) }
    const grant = this.accept(request.url)
    if (grant === undefined) return new Response(null, { status: 403, headers: BASE_HEADERS })
    const head = request.method === 'HEAD'
    if (url.pathname === '/page.html') {
      return new Response(head ? null : grant.html, { headers: { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': htmlRenderPageCsp(grant.origin) } })
    }
    const font = FONT_PATH.exec(url.pathname)
    if (font !== null) {
      const face = HTML_RENDER_FONT_IDS.has(font[1]) ? await this.ports.fonts?.(font[1]) : undefined
      if (this.accept(request.url) !== grant) return new Response(null, { status: 403, headers: BASE_HEADERS })
      if (face === undefined) return new Response(null, { status: 404, headers: BASE_HEADERS })
      // 页面来源是 opaque（请求头 Origin: null）：字体按 CORS 规则跨源取用，回执要带上对应的放行头
      const cors = request.headers.get('origin') === 'null' ? { 'Access-Control-Allow-Origin': 'null', Vary: 'Origin' } : {}
      return new Response(head ? null : new Uint8Array(face.bytes), { headers: { ...BASE_HEADERS, ...cors, 'Content-Type': face.mime, 'Content-Security-Policy': htmlRenderAssetCsp() } })
    }
    const image = /^\/image\/(\d{1,6})$/.exec(url.pathname)
    const entry = image === null ? undefined : grant.images[Number(image[1])]
    if (entry === undefined || entry.bytes === undefined) return new Response(null, { status: 404, headers: BASE_HEADERS })
    return new Response(head ? null : new Uint8Array(entry.bytes), { headers: { ...BASE_HEADERS, 'Content-Type': entry.mime, 'Content-Security-Policy': htmlRenderAssetCsp() } })
  }
}
