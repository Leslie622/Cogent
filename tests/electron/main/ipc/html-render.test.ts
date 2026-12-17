/** 可视化专属 IPC：主窗口经统一身份入口申请查看租约；查看源码、另存与外链都从 Main 持有的冻结页面出发；frame 丢失通知。 */
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { IPC } from '../../../../src/shared/ipc'
import { htmlRenderDisplayFragment } from '../../../../src/shared/html-render/bootstrap'
import { HTML_RENDER_DEFAULT_THEMES, htmlRenderThemeFragment } from '../../../../src/shared/html-render/theme'
import { htmlRenderFileName } from '../../../../src/shared/html-render/reference'
import { HtmlRenderDisplay } from '../../../../src/electron/main/html-render/display-protocol'
import { registerHtmlRenderIpc } from '../../../../src/electron/main/ipc/html-render'
import { registerTrustedContents } from '../../../../src/electron/main/ipc/trusted'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw?: unknown) => unknown>(),
  save: vi.fn<() => Promise<{ canceled: boolean; filePath?: string }>>(),
  external: vi.fn<(url: string) => Promise<void>>(),
  frames: new Map<string, { url: string }>()
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, raw?: unknown) => unknown) => { mocks.handlers.set(channel, handler) } },
  dialog: { showSaveDialog: mocks.save }, shell: { openExternal: mocks.external }, app: { getPath: () => 'C:\\Users\\test' },
  webContents: { fromId: () => undefined },
  webFrameMain: { fromId: (processId: number, routingId: number) => mocks.frames.get(`${processId}:${routingId}`) },
  protocol: {}, session: {}
}))
const DOWNLOADS = 'C:\\Users\\test'
const url = 'https://cogent.test/index.html'
const PAGE = '<!doctype html><html><head><title>t</title></head><body><p>冻结的页面</p></body></html>'
const call = (channel: string, event: unknown, raw?: unknown): Promise<never> => mocks.handlers.get(channel)!(event, raw) as Promise<never>

/** 可信主窗口：身份与文档代次都走真实的 registerTrustedContents。 */
function page(id = 1) {
  const frame = { url, isDestroyed: () => false }
  const sent: Array<[string, unknown]> = []
  const emitter = Object.assign(new EventEmitter(), {
    id, getURL: () => url, mainFrame: frame, isDestroyed: () => false,
    send: (channel: string, payload: unknown) => { sent.push([channel, payload]) }
  })
  const contents = emitter as unknown as WebContents
  registerTrustedContents(contents, 'main', url)
  return {
    emitter, frame, sent, contents,
    event: { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent,
    /** 主文档重载：同 URL，文档代次加一 */
    reload: () => { emitter.emit('did-start-navigation', {}, url, false, true) }
  }
}

function setup() {
  const lease = {
    leaseId: randomUUID(), renderId: randomUUID(), title: 'a/b:季度销量?', sha256: createHash('sha256').update(PAGE).digest('hex'),
    height: 300, html: PAGE, images: [{ mime: 'image/png' }]
  }
  // 同真实 Host：每次申请签发新的 leaseId
  const host = {
    getGeneration: () => 7,
    requestAtGeneration: vi.fn(() => Promise.resolve({ ...lease, leaseId: randomUUID() })),
    cleanupHtmlRenderLease: vi.fn(async () => {}),
    request: vi.fn(() => Promise.resolve({ ok: true as const }))
  }
  const display = new HtmlRenderDisplay({ hostGeneration: () => 7, documentAlive: () => true })
  registerHtmlRenderIpc({ host, getWindow: () => null } as never, display)
  const acquire = (target: { event: IpcMainInvokeEvent }) => call(IPC.htmlRenderAcquire, target.event, { sessionId: 's1', renderId: lease.renderId, theme: HTML_RENDER_DEFAULT_THEMES.dark }) as Promise<{
    leaseId: string; url: string; title: string; sha256: string; height: number; imageUrlBase: string
  }>
  return { lease, host, display, acquire }
}
const roots: string[] = []
beforeEach(() => { mocks.handlers.clear(); mocks.frames.clear(); mocks.external.mockReset().mockResolvedValue(); mocks.save.mockReset() })
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

it('acquire：Main 自己取窗口与文档代次，向 Host 申请租约后换成临时授权；主题经 URL 片段交给页面', async () => {
  const { host, display, lease, acquire } = setup()
  const main = page()
  const view = await acquire(main)
  expect(host.requestAtGeneration).toHaveBeenCalledExactlyOnceWith('htmlRenders.acquire', { windowId: 1, docGen: 0, sessionId: 's1', renderId: lease.renderId }, 7)
  const grant = display.grants.byLease(view.leaseId)!
  expect(view).toEqual({ leaseId: view.leaseId, url: display.pageUrl(grant) + htmlRenderThemeFragment(HTML_RENDER_DEFAULT_THEMES.dark) + htmlRenderDisplayFragment(), title: lease.title, sha256: lease.sha256, height: 300, imageUrlBase: `cogent-html://${grant.token}/image/` })
  // renderer 自报的会话只是查询键；grant 本身留在 Main，不在回执里
  expect(view.url).toMatch(/^cogent-html:\/\/[a-f0-9]{48}\/page\.html#cogent-theme=/)
  for (const bad of [null, 'x', 7, {}, { sessionId: 's1' }, { sessionId: '', renderId: lease.renderId }, { sessionId: '../x', renderId: lease.renderId }, { sessionId: 's1', renderId: 'bad id!' }]) {
    await expect(call(IPC.htmlRenderAcquire, main.event, bad), JSON.stringify(bad)).rejects.toThrow()
  }
  // iframe、未登记页面与别的角色都过不了统一身份入口
  await expect(call(IPC.htmlRenderAcquire, { sender: {}, senderFrame: {} }, { sessionId: 's1', renderId: lease.renderId })).rejects.toThrow('未获授权')
  await expect(call(IPC.htmlRenderAcquire, { sender: main.contents, senderFrame: {} }, { sessionId: 's1', renderId: lease.renderId })).rejects.toThrow('未获授权')
  expect(host.requestAtGeneration).toHaveBeenCalledOnce()
})

it('授权签不出来时把租约退还 Host；窗口文档在等待期间换代会作废', async () => {
  const { host, display, lease, acquire } = setup()
  host.requestAtGeneration.mockResolvedValueOnce({ ...lease, sha256: '0'.repeat(64) })
  await expect(acquire(page())).rejects.toThrow('可视化页面与租约摘要不符')
  expect(host.cleanupHtmlRenderLease).toHaveBeenCalledExactlyOnceWith(lease.leaseId, 7)
  expect(display.grants.size).toBe(0)
  const main = page()
  let complete!: (value: typeof lease) => void
  host.requestAtGeneration.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
  const pending = acquire(main)
  main.reload()
  complete({ ...lease })
  await expect(pending).rejects.toThrow('文档已失效')
  expect(display.grants.size).toBe(0)
  expect(host.cleanupHtmlRenderLease).toHaveBeenCalledTimes(2)
})

it('release 只认本窗口仍持有的授权，并转告 Host；重复释放与越权都拒绝', async () => {
  const { host, display, acquire } = setup()
  const main = page(), stranger = page(2)
  const view = await acquire(main)
  await expect(call(IPC.htmlRenderRelease, stranger.event, { leaseId: view.leaseId })).rejects.toThrow('展示授权不存在或不属于当前窗口')
  await expect(call(IPC.htmlRenderRelease, main.event, { leaseId: randomUUID() })).rejects.toThrow('展示授权不存在或不属于当前窗口')
  await expect(call(IPC.htmlRenderRelease, main.event, null)).rejects.toThrow()
  expect(display.grants.byLease(view.leaseId)).toBeDefined()
  await expect(call(IPC.htmlRenderRelease, main.event, { leaseId: view.leaseId })).resolves.toEqual({ ok: true })
  expect(host.requestAtGeneration).toHaveBeenLastCalledWith('htmlRenders.release', { leaseId: view.leaseId }, 7)
  expect(display.grants.size).toBe(0)
  await expect(call(IPC.htmlRenderRelease, main.event, { leaseId: view.leaseId })).rejects.toThrow('展示授权不存在或不属于当前窗口')
})

it('source 按原字节回传冻结页面；只给当前窗口当前文档持有的授权', async () => {
  const { lease, acquire } = setup()
  const main = page(), stranger = page(2)
  const view = await acquire(main)
  await expect(call(IPC.htmlRenderSource, stranger.event, { leaseId: view.leaseId })).rejects.toThrow('展示授权不存在或已失效')
  await expect(call(IPC.htmlRenderSource, main.event, { leaseId: randomUUID() })).rejects.toThrow('展示授权不存在或已失效')
  await expect(call(IPC.htmlRenderSource, main.event, { leaseId: view.leaseId })).resolves.toEqual({ html: PAGE, sha256: lease.sha256 })
  main.reload()
  await expect(call(IPC.htmlRenderSource, main.event, { leaseId: view.leaseId })).rejects.toThrow('展示授权不存在或已失效')
})

it('export：原生保存对话框选目标，按原字节写出；取消不写，等待中文档换代的作废', async () => {
  const { lease, acquire } = setup()
  const root = await mkdtemp(join(tmpdir(), 'cogent-html-export-')); roots.push(root)
  const main = page()
  const view = await acquire(main)
  mocks.save.mockResolvedValueOnce({ canceled: true, filePath: '' })
  await expect(call(IPC.htmlRenderExport, main.event, { leaseId: view.leaseId })).resolves.toEqual({ canceled: true })
  const target = join(root, 'out.html')
  mocks.save.mockResolvedValueOnce({ canceled: false, filePath: target })
  await expect(call(IPC.htmlRenderExport, main.event, { leaseId: view.leaseId })).resolves.toEqual({ canceled: false, path: target })
  expect(await readFile(target, 'utf8')).toBe(PAGE)
  // 默认文件名由标题推导：去掉平台非法字符
  expect(mocks.save).toHaveBeenLastCalledWith({ title: '另存可视化', defaultPath: join(DOWNLOADS, 'a b 季度销量.html'), filters: [{ name: 'HTML', extensions: ['html'] }] })
  expect(htmlRenderFileName(lease.title)).toBe('a b 季度销量.html')
  // 对话框打开期间主文档重载：不再写出
  const next = await acquire(main)
  let choose!: (value: { canceled: boolean; filePath: string }) => void
  mocks.save.mockImplementationOnce(() => new Promise((resolve) => { choose = resolve }))
  const pending = call(IPC.htmlRenderExport, main.event, { leaseId: next.leaseId })
  main.reload()
  choose({ canceled: false, filePath: join(root, 'late.html') })
  await expect(pending).rejects.toThrow('文档已失效')
  await expect(readFile(join(root, 'late.html'))).rejects.toThrow()
})

it('openLink 只收没有空白与控制字符的 http(s) 绝对地址，交给系统浏览器；须持有本窗口的授权', async () => {
  const { acquire } = setup()
  const main = page()
  const view = await acquire(main)
  const link = (value: unknown) => call(IPC.htmlRenderOpenLink, main.event, { leaseId: view.leaseId, url: value })
  for (const bad of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,<script>1</script>', 'cogent-html://x/page.html', 'https://example.com/a b', 'https://example.com/\n', 'not a url', '', 7, undefined]) {
    await expect(link(bad), String(bad)).rejects.toThrow()
  }
  await expect(call(IPC.htmlRenderOpenLink, main.event, { leaseId: randomUUID(), url: 'https://example.com/' })).rejects.toThrow('展示授权不存在或已失效')
  expect(mocks.external).not.toHaveBeenCalled()
  await expect(link('HTTPS://Example.com/a%20b?x=1#frag')).resolves.toEqual({ ok: true })
  expect(mocks.external).toHaveBeenCalledExactlyOnceWith('https://example.com/a%20b?x=1#frag')
})

it('setTheme 把查看器登记的主题收窄后转给 Host', async () => {
  const { host } = setup()
  const main = page()
  await expect(call(IPC.htmlRenderTheme, main.event, { appearance: 'dark', variables: { '--background': 'red', '--not-a-variable': '1; }', '--foreground': 'blue;color:' } })).resolves.toEqual({ ok: true })
  expect(host.request).toHaveBeenCalledExactlyOnceWith('htmlRenders.setTheme', { appearance: 'dark', variables: { ...HTML_RENDER_DEFAULT_THEMES.dark.variables, '--background': 'red' } })
  await expect(call(IPC.htmlRenderTheme, main.event, 'nonsense')).resolves.toEqual({ ok: true })
  expect(host.request).toHaveBeenLastCalledWith('htmlRenders.setTheme', { appearance: 'light', variables: HTML_RENDER_DEFAULT_THEMES.light.variables })
})

it('frame 丢失：页面把自己导到外部地址后落成错误页，Main 通知渲染端；原文档还在的失败、主 frame 与别的 frame 都不算', async () => {
  const { display, acquire } = setup()
  const main = page()
  const view = await acquire(main)
  const grantUrl = view.url.split('#')[0]
  const frame = { url: grantUrl }
  mocks.frames.set('4:9', frame)
  const failLoad = (errorCode: number, target: string, isMainFrame = false) => main.emitter.emit('did-fail-load', {}, errorCode, 'failed', target, isMainFrame, 4, 9)
  const navigate = (url: string, frame: { url: string } | null, isMainFrame = false, defaultPrevented = false) => ({ url, frame, isMainFrame, defaultPrevented, preventDefault: vi.fn() })
  // 没记过 frame（导航被守卫拦下的不算获准装载）：认不出是哪份展示文档
  main.emitter.emit('will-frame-navigate', navigate(grantUrl, frame, false, true))
  failLoad(-30, 'https://evil.test/')
  expect(main.sent).toEqual([])
  // 获准装载的 grant 页面记下 frame ↔ 租约
  main.emitter.emit('will-frame-navigate', navigate('https://evil.test/', frame))
  failLoad(-30, 'https://evil.test/')
  expect(main.sent).toEqual([])
  // 主文档导航到 grant 地址仍由主 frame 的守卫拦下（页面不能当主文档装进窗口）
  const toTop = navigate(grantUrl, null, true)
  main.emitter.emit('will-frame-navigate', toTop)
  expect(toTop.preventDefault).toHaveBeenCalledOnce()
  main.emitter.emit('will-frame-navigate', navigate(grantUrl, frame))
  // 导航被取消（原文档还在）、frame 还停在自己的页面上、主 frame 的失败：都不算丢失
  failLoad(-3, 'https://evil.test/')
  failLoad(-30, 'https://evil.test/')
  failLoad(-30, 'https://evil.test/', true)
  expect(main.sent).toEqual([])
  // frame 里已经换成错误页
  frame.url = 'https://evil.test/'
  failLoad(-30, 'https://evil.test/')
  expect(main.sent).toEqual([[IPC.htmlRenderLost, { leaseId: view.leaseId }]])
  // 只通知一次；授权本身没有失效
  failLoad(-30, 'https://evil.test/')
  expect(main.sent).toHaveLength(1)
  expect(display.grants.byLease(view.leaseId)).toBeDefined()
})

it('主文档换代：旧代文档持有的授权作废并通知 Host 撤销对应租约', async () => {
  const { host, display, lease, acquire } = setup()
  const main = page()
  const view = await acquire(main)
  main.reload()
  expect(display.grants.byLease(view.leaseId)).toBeUndefined()
  expect(host.request).toHaveBeenCalledExactlyOnceWith('htmlRenders.releaseDocument', { windowId: 1, docGen: 0 })
  await expect(call(IPC.htmlRenderSource, main.event, { leaseId: view.leaseId })).rejects.toThrow('展示授权不存在或已失效')
  // 新一代文档重新申请：按新的文档代次签发
  const next = await acquire(main)
  expect(host.requestAtGeneration).toHaveBeenLastCalledWith('htmlRenders.acquire', { windowId: 1, docGen: 1, sessionId: 's1', renderId: lease.renderId }, 7)
  expect(next.leaseId).not.toBe(view.leaseId)
})
