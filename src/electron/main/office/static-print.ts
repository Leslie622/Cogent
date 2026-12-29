/** Main 的静态打印隔离器：隐藏窗口无脚本/Node/preload，仅经受限内存协议提供当前 slot HTML，全部外部访问拒绝。 */
import { BrowserWindow, session, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import type { OfficePrintRequest } from '../../../protocol'

const MAX_HTML = 4 * 1024 ** 2, MAX_PDF = 32 * 1024 ** 2, CLEAR_TIMEOUT_MS = 5_000
export const STATIC_PRINT_SCHEME = 'cogent-print'
export const STATIC_PRINT_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'"

function within(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms)
    void promise.then(() => { clearTimeout(timer); resolve() }, () => { clearTimeout(timer); resolve() })
  })
}

export function staticPrintHtml(html: string): string {
  if (Buffer.byteLength(html) > MAX_HTML) throw new Error('静态打印HTML超过4MiB')
  // CSP 既通过协议响应头下发，也放在文档最前，用户 meta 不能放宽策略。
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${STATIC_PRINT_CSP}"></head><body>${html}</body></html>`
}

export class StaticHtmlPrinter {
  private readonly jobs = new Map<string, BrowserWindow>()
  private readonly profiles = new Map<number, Session>()
  private readonly documents = new Map<string, string>()
  private readonly activeUrls = new Map<number, string>()
  private readonly slots = new Set<number>()
  private readonly partition = randomUUID()
  private disposed = false

  private ensureProfile(slot: number): Session {
    const cached = this.profiles.get(slot)
    if (cached !== undefined) return cached
    const profile = session.fromPartition(`cogent-static-print-${this.partition}-${slot}`, { cache: false })
    profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    profile.setPermissionCheckHandler(() => false)
    profile.on('will-download', event => event.preventDefault())
    const protocolApi = profile.protocol as { handle?: typeof profile.protocol.handle } | undefined
    protocolApi?.handle?.(STATIC_PRINT_SCHEME, request => {
      let url: URL
      try { url = new URL(request.url) } catch { return new Response(null, { status: 400 }) }
      const match = /^\/([a-f0-9-]{36})\.html$/.exec(url.pathname)
      if (url.hostname !== 'job' || url.port || url.username || url.password || !['GET', 'HEAD'].includes(request.method) || match === null) {
        return new Response(null, { status: 403 })
      }
      const body = this.documents.get(match[1])
      if (body === undefined || `${STATIC_PRINT_SCHEME}://job/${match[1]}.html` !== this.activeUrls.get(slot)) {
        return new Response(null, { status: 404 })
      }
      return new Response(request.method === 'HEAD' ? null : body, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': STATIC_PRINT_CSP,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store'
        }
      })
    })
    profile.webRequest.onBeforeRequest((details, callback) => {
      const currentUrl = this.activeUrls.get(slot)
      const allowMain = currentUrl !== undefined && details.resourceType === 'mainFrame' && details.url === currentUrl
      const allowInlineData = ['image', 'font'].includes(details.resourceType) && /^data:(?:image|font)\//i.test(details.url)
      callback({ cancel: !allowMain && !allowInlineData })
    })
    this.profiles.set(slot, profile)
    return profile
  }

  async print(request: OfficePrintRequest, signal?: AbortSignal): Promise<string> {
    if (this.disposed || !/^[a-f0-9-]{36}$/.test(request.requestId) || this.jobs.has(request.requestId) || this.slots.size >= 2) throw new Error('静态打印请求非法或并发已满')
    const html = staticPrintHtml(request.html)
    signal?.throwIfAborted()
    const slot = this.slots.has(0) ? 1 : 0
    const profile = this.ensureProfile(slot)
    const url = `${STATIC_PRINT_SCHEME}://job/${request.requestId}.html`
    this.documents.set(request.requestId, html)
    this.activeUrls.set(slot, url)
    this.slots.add(slot)
    const win = new BrowserWindow({ show: false, width: 1200, height: 900, webPreferences: {
      session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, webSecurity: true, plugins: false, navigateOnDragDrop: false
    } })
    this.jobs.set(request.requestId, win)
    const destroy = () => { if (!win.isDestroyed()) win.destroy() }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.webContents.on('will-redirect', event => event.preventDefault())
    let timer: ReturnType<typeof setTimeout> | undefined
    let detachAbort: (() => void) | undefined
    try {
      return await Promise.race([
        (async () => {
          await win.loadURL(url)
          signal?.throwIfAborted()
          const pdf = await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, landscape: request.landscape === true })
          signal?.throwIfAborted()
          if (pdf.length > MAX_PDF) throw new Error('打印PDF超过32MiB')
          return pdf.toString('base64')
        })(),
        new Promise<never>((_resolve, reject) => {
          const abort = () => { detachAbort?.(); destroy(); reject(signal?.reason instanceof Error ? signal.reason : new Error('静态打印已取消')) }
          const onClosed = () => { detachAbort?.(); reject(new Error('静态打印窗口已关闭')) }
          const onGone = (_event: unknown, details: { reason?: string }) => { detachAbort?.(); destroy(); reject(new Error(`静态打印渲染进程已退出（${details.reason ?? 'unknown'}）`)) }
          detachAbort = () => { signal?.removeEventListener('abort', abort); win.removeListener('closed', onClosed); win.webContents.removeListener('render-process-gone', onGone) }
          signal?.addEventListener('abort', abort, { once: true })
          timer = setTimeout(() => { detachAbort?.(); destroy(); reject(new Error('静态打印超过60秒')) }, 60_000)
          win.once('closed', onClosed)
          win.webContents.once('render-process-gone', onGone)
        })
      ])
    } finally {
      clearTimeout(timer)
      detachAbort?.()
      this.documents.delete(request.requestId)
      this.activeUrls.delete(slot)
      destroy()
      try { await within(profile.clearStorageData(), CLEAR_TIMEOUT_MS) }
      finally { this.jobs.delete(request.requestId); this.slots.delete(slot) }
    }
  }
  cancel(requestId: string): void { const win = this.jobs.get(requestId); if (win !== undefined && !win.isDestroyed()) win.destroy() }
  async dispose(): Promise<void> {
    this.disposed = true
    this.documents.clear()
    this.activeUrls.clear()
    for (const win of this.jobs.values()) if (!win.isDestroyed()) win.destroy()
    const profiles = [...this.profiles.values()]
    this.profiles.clear()
    await Promise.all(profiles.map(profile => {
      const protocolApi = profile.protocol as { unhandle?: typeof profile.protocol.unhandle } | undefined
      protocolApi?.unhandle?.(STATIC_PRINT_SCHEME)
      profile.webRequest.onBeforeRequest(null)
      return within(profile.clearStorageData(), CLEAR_TIMEOUT_MS)
    }))
  }
}
