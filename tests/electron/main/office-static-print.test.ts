/** 隐藏打印窗口的安全协议、4MiB 内存直出与 abort 监听零泄漏。 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mock = vi.hoisted(() => ({
  windows: [] as Array<{ loadedUrl?: string; preferences: unknown; destroyed: boolean; view: EventEmitter & { printToPDF: ReturnType<typeof vi.fn>; setWindowOpenHandler: ReturnType<typeof vi.fn> }; emit: (name: string) => boolean }>,
  profiles: [] as Array<{
    permission: ReturnType<typeof vi.fn>; check: ReturnType<typeof vi.fn>; before: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn>;
    protocolHandle: ReturnType<typeof vi.fn>; protocolUnhandle: ReturnType<typeof vi.fn>; handlers: Map<string, (req: Request) => Promise<Response> | Response>
  }>,
  gate: undefined as Promise<void> | undefined
}))
vi.mock('electron', () => ({
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  session: {
    fromPartition: vi.fn(() => {
      const handlers = new Map<string, (req: Request) => Promise<Response> | Response>()
      const profile = {
        permission: vi.fn(), check: vi.fn(), before: vi.fn(), clear: vi.fn(() => Promise.resolve()),
        protocolHandle: vi.fn((scheme: string, fn: (req: Request) => Promise<Response> | Response) => handlers.set(scheme, fn)),
        protocolUnhandle: vi.fn((scheme: string) => handlers.delete(scheme)),
        handlers
      }
      mock.profiles.push(profile)
      return {
        setPermissionRequestHandler: profile.permission, setPermissionCheckHandler: profile.check, on: vi.fn(),
        protocol: { handle: profile.protocolHandle, unhandle: profile.protocolUnhandle },
        webRequest: { onBeforeRequest: profile.before }, clearStorageData: profile.clear
      }
    })
  },
  BrowserWindow: class extends EventEmitter {
    loadedUrl?: string; preferences: unknown; destroyed = false
    view = Object.assign(new EventEmitter(), { printToPDF: vi.fn(() => Promise.resolve(Buffer.from('%PDF-test'))), setWindowOpenHandler: vi.fn() })
    webContents = this.view
    constructor(options: unknown) { super(); this.preferences = options; mock.windows.push(this) }
    loadURL(url: string) { this.loadedUrl = url; return mock.gate ?? Promise.resolve() }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
  }
}))
import { STATIC_PRINT_CSP, STATIC_PRINT_SCHEME, StaticHtmlPrinter, staticPrintHtml } from '../../../src/electron/main/office/static-print'
beforeEach(() => { mock.windows = []; mock.profiles = []; mock.gate = undefined })
afterEach(() => vi.restoreAllMocks())
const request = (html = '<h1>报告</h1><script>fetch("https://evil")</script><img src="file:///secret">') => ({ requestId: crypto.randomUUID(), html })

it('经受限内存协议提供至多 4MiB HTML 并强制 CSP，拒绝网络/file/跨请求URL与弹窗，且正常返回清理 abort 监听', async () => {
  const printer = new StaticHtmlPrinter(), controller = new AbortController()
  const addSpy = vi.spyOn(controller.signal, 'addEventListener')
  const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')
  const req = request(`<style>@font-face{src:url(data:font/ttf;base64,${'A'.repeat(3_200_000)})}</style><h1>大数据报告</h1>`)
  let handlerReply: Response | undefined
  mock.gate = Promise.resolve().then(async () => {
    const handler = mock.profiles[0].handlers.get(STATIC_PRINT_SCHEME)!
    handlerReply = await handler(new Request(`${STATIC_PRINT_SCHEME}://job/${req.requestId}.html`))
    const forbidden = await handler(new Request(`${STATIC_PRINT_SCHEME}://other/${req.requestId}.html`))
    expect(forbidden.status).toBe(403)
  })
  const result = await printer.print(req, controller.signal)
  expect(Buffer.from(result, 'base64').toString()).toBe('%PDF-test')
  expect(mock.windows[0].loadedUrl).toBe(`${STATIC_PRINT_SCHEME}://job/${req.requestId}.html`)
  expect(handlerReply?.status).toBe(200)
  expect(handlerReply?.headers.get('content-security-policy')).toBe(STATIC_PRINT_CSP)
  expect(addSpy).toHaveBeenCalledOnce()
  expect(removeSpy).toHaveBeenCalledWith('abort', addSpy.mock.calls[0][1])
  expect(mock.windows[0].preferences).toMatchObject({ show: false, webPreferences: { javascript: false, sandbox: true, nodeIntegration: false, contextIsolation: true } })
  expect(staticPrintHtml('<meta http-equiv="Content-Security-Policy" content="default-src *">')).toContain(STATIC_PRINT_CSP)
  const policy = mock.profiles[0].before.mock.calls[0][0] as (details: { resourceType: string; url: string }, cb: (result: { cancel: boolean }) => void) => void
  for (const url of ['https://evil/a', 'http://localhost/a', 'file:///secret', 'cogent-document://preview/private', 'data:text/html,evil']) {
    const cb = vi.fn(); policy({ resourceType: 'image', url }, cb); expect(cb).toHaveBeenCalledWith({ cancel: true })
  }
  const nav = { preventDefault: vi.fn() }; mock.windows[0].view.emit('will-navigate', nav); expect(nav.preventDefault).toHaveBeenCalled()
  expect(mock.windows[0].destroyed).toBe(true); expect(mock.profiles[0].clear).toHaveBeenCalledOnce()
})

it('取消与窗口关闭中止打印，窗口和会话数据均收回', async () => {
  mock.gate = new Promise(() => {})
  const printer = new StaticHtmlPrinter(), controller = new AbortController(), pending = printer.print(request(), controller.signal)
  controller.abort(new Error('用户取消'))
  await expect(pending).rejects.toThrow()
  expect(mock.windows[0].destroyed).toBe(true); expect(mock.profiles[0].clear).toHaveBeenCalledOnce()
})

it('渲染进程崩溃立即失败，dispose 卸载协议并清空 webRequest 与存储', async () => {
  mock.gate = new Promise(() => {})
  const printer = new StaticHtmlPrinter()
  const pending = printer.print(request())
  mock.windows[0].view.emit('render-process-gone', {}, { reason: 'killed' })
  await expect(pending).rejects.toThrow('静态打印渲染进程已退出（killed）')
  expect(mock.windows[0].destroyed).toBe(true)
  await printer.dispose()
  expect(mock.profiles[0].protocolUnhandle).toHaveBeenCalledWith(STATIC_PRINT_SCHEME)
  expect(mock.profiles[0].before).toHaveBeenLastCalledWith(null)
  expect(mock.profiles[0].clear).toHaveBeenCalledTimes(2)
})
