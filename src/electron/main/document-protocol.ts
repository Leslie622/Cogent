/** Office查看器只读代码源：只提供构建资产，opaque iframe不含preload，不能请求任意磁盘或Host代理。 */
import { net, protocol } from 'electron'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DOCUMENT_SCHEME = 'cogent-document'
export function registerDocumentScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: DOCUMENT_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true } }])
}
export function installDocumentProtocol(): void {
  const root = resolve(import.meta.dirname, '../renderer')
  protocol.handle(DOCUMENT_SCHEME, async request => {
    let url: URL
    let path: string
    try { url = new URL(request.url); path = decodeURIComponent(url.pathname) } catch { return new Response(null, { status: 400 }) }
    if (url.hostname !== 'preview' || url.port || url.username || url.password || !['GET', 'HEAD'].includes(request.method) ||
        (path !== '/office-preview.html' && !/^\/(?:assets|pdfjs)\//.test(path)) || /[\\\u0000-\u001f]/.test(path)) return new Response(null, { status: 403 })
    const file = resolve(join(root, path.slice(1)))
    if (!file.startsWith(root + sep)) return new Response(null, { status: 403 })
    try {
      const source = await net.fetch(pathToFileURL(file).href)
      const headers = new Headers(source.headers)
      headers.set('Access-Control-Allow-Origin', '*')
      headers.set('X-Content-Type-Options', 'nosniff')
      headers.set('Cache-Control', 'no-store')
      if (path === '/office-preview.html') {
        // 查看器 HTML 的 CSP 不能只靠 meta：协议响应头在文档解析前生效，且对直接导航同样有效。
        headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'")
      }
      if (request.method === 'HEAD') await source.body?.cancel()
      return new Response(request.method === 'HEAD' ? null : source.body, { status: source.status, headers })
    } catch { return new Response(null, { status: 404 }) }
  })
}
