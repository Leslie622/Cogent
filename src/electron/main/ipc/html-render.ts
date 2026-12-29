/**
 * 对话内 HTML 可视化的宿主特权 IPC（docs/模块/对话内HTML可视化.md）：主窗口经 handleTrusted 校验角色、
 * 当前文档与文档代次后，由 Main 向 Host 申请查看租约并换成展示授权；renderer 只拿临时授权 URL。
 * 查看源码、另存与外链都从 Main 持有的冻结页面出发：页面不能直接触发文件保存，renderer 也拿不到 Host 根目录。
 */
import { app, shell, webContents, webFrameMain } from 'electron'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC } from '../../../shared/ipc'
import { htmlRenderDisplayFragment } from '../../../shared/html-render/bootstrap'
import { HTML_RENDER_DEFAULT_THEMES, htmlRenderThemeFragment, readHtmlRenderTheme } from '../../../shared/html-render/theme'
import { htmlRenderFileName } from '../../../shared/html-render/reference'
import { htmlRenderImageUrl, type HtmlRenderGrant, type HtmlRenderScheme } from '../html-render/grants'
import { HtmlRenderDisplay } from '../html-render/display-protocol'
import type { HtmlRenderFonts } from '../html-render/fonts'
import { checkCurrentCaller, documentGeneration, handleTrusted, isTrustedContents } from './trusted'
import type { HostManager } from '../host/manager'
import { showSaveDialog } from '../application/dialogs'
import { instanceDisposer } from '../application/context'
import { nativeWindow, type IpcDeps } from './context'

const ID = /^[A-Za-z0-9_-]{1,128}$/
/** net::ERR_ABORTED：导航被取消（守卫拦下、window.stop()），原文档还在，不算 frame 丢失 */
const NAVIGATION_ABORTED = -3

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw new Error(`${label} 必须是 1–512 字符的 string`)
  return value
}

/** 展示授权 owner：存活条件绑定受信主窗口的文档代次与 Host 代次；受控字体与渲染端同源。 */
export function createHtmlRenderDisplay(host: HostManager, fonts: HtmlRenderFonts, scheme?: HtmlRenderScheme): HtmlRenderDisplay {
  return new HtmlRenderDisplay({
    hostGeneration: () => host.getGeneration(),
    documentAlive: (windowId, docGen) => {
      const contents = webContents.fromId(windowId)
      return contents !== undefined && isTrustedContents(contents, ['main']) && documentGeneration(contents) === docGen
    },
    fonts: (id) => fonts.get(id)
  }, scheme)
}

function safeFrameUrl(frame: { url: string }): string | undefined {
  try { return frame.url } catch { return undefined }
}

export function registerHtmlRenderIpc(deps: IpcDeps, display: HtmlRenderDisplay): void {
  const tracked = new WeakSet<Electron.WebContents>()
  const listenerCleanups = new Set<() => void>()
  instanceDisposer(() => { for (const cleanup of [...listenerCleanups]) cleanup() })
  /** 获准装载的 grant 页面：frame → 租约（frame 丢失通知要按它找出是哪一份展示文档） */
  const frameLeases = new WeakMap<Electron.WebFrameMain, string>()
  /** 旧代文档持有的授权作废，并通知 Host 撤销对应租约（重载、渲染进程崩溃、关闭）。 */
  const releaseStale = (windowId: number, docGen: number): void => {
    const generations = new Set<number>()
    for (const grant of display.grants.releaseWindowExcept(windowId, docGen)) generations.add(grant.binding.docGen)
    for (const generation of generations) void deps.host.request('htmlRenders.releaseDocument', { windowId, docGen: generation }).catch(() => {})
  }
  const track = (sender: Electron.WebContents): void => {
    if (tracked.has(sender)) return
    tracked.add(sender)
    // trusted.ts 先把文档代次加一，这里的监听后注册：按「不是当前代次」作废，不依赖事件先后
    const onNav = (): void => releaseStale(sender.id, documentGeneration(sender))
    const onGone = (): void => releaseStale(sender.id, documentGeneration(sender))
    const onDestroyed = (): void => { cleanup(); releaseStale(sender.id, -1) }
    const onWillFrame = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>): void => {
      if (event.isMainFrame || event.defaultPrevented || event.frame === null) return
      const leaseId = display.grants.leaseOf(event.url)
      if (leaseId !== undefined) frameLeases.set(event.frame, leaseId)
    }
    const onFailLoad = (_event: Electron.Event, errorCode: number, _description: string, _validatedURL: string, isMainFrame: boolean, frameProcessId: number, frameRoutingId: number): void => {
      if (isMainFrame || errorCode === NAVIGATION_ABORTED) return
      const frame = webFrameMain.fromId(frameProcessId, frameRoutingId)
      const leaseId = frame === undefined ? undefined : frameLeases.get(frame)
      if (frame === undefined || leaseId === undefined) return
      const currentUrl = safeFrameUrl(frame)
      if (currentUrl !== undefined && display.grants.leaseOf(currentUrl) === leaseId) return
      frameLeases.delete(frame)
      const grant = display.grants.byLease(leaseId)
      if (grant === undefined || grant.binding.windowId !== sender.id || grant.binding.docGen !== documentGeneration(sender)) return
      sender.send(IPC.htmlRenderLost, { leaseId })
    }
    const cleanup = (): void => {
      listenerCleanups.delete(cleanup)
      if (!sender.isDestroyed()) {
        sender.removeListener('did-start-navigation', onNav)
        sender.removeListener('render-process-gone', onGone)
        sender.removeListener('destroyed', onDestroyed)
        sender.removeListener('will-frame-navigate', onWillFrame)
        sender.removeListener('did-fail-load', onFailLoad)
      }
    }
    listenerCleanups.add(cleanup)
    sender.on('did-start-navigation', onNav)
    sender.on('render-process-gone', onGone)
    sender.once('destroyed', onDestroyed)
    // 守卫在 registerTrustedContents 里先登记，这里后注册：获准装载（没被拦下）的 grant 页面才记 frame
    sender.on('will-frame-navigate', onWillFrame)
    // 页面把自己导到外部地址时，父文档的 frame-src 先于导航守卫拦下（不发网络请求，守卫看不到这次导航），
    // Chromium 仍会在该 frame 里落一页错误页：展示块从此空白，只能事后告知渲染端。原文档还在的失败不算丢失。
    sender.on('did-fail-load', onFailLoad)
  }
  /** 当前窗口当前文档持有的授权；别的窗口、旧文档或已释放的一律拒绝。 */
  const owned = (value: unknown, event: Electron.IpcMainInvokeEvent): HtmlRenderGrant => {
    const grant = display.grants.byLease(text(value, 'leaseId'))
    if (grant === undefined || grant.binding.windowId !== event.sender.id || grant.binding.docGen !== documentGeneration(event.sender)) throw new Error('展示授权不存在或已失效')
    return grant
  }

  handleTrusted(IPC.htmlRenderAcquire, async (event, raw: unknown) => {
    const p = raw as { sessionId?: unknown; renderId?: unknown; theme?: unknown } | null | undefined
    if (typeof p !== 'object' || p === null) throw new Error('html-render:acquire 需要对象参数')
    const sessionId = text(p.sessionId, 'sessionId'), renderId = text(p.renderId, 'renderId')
    if (!ID.test(sessionId) || !ID.test(renderId)) throw new Error('sessionId 与 renderId 必须是有效标识')
    const theme = readHtmlRenderTheme(p.theme, HTML_RENDER_DEFAULT_THEMES.light)
    const windowId = event.sender.id, docGen = documentGeneration(event.sender)
    track(event.sender)
    const hostGeneration = deps.host.getGeneration()
    const lease = await deps.host.requestAtGeneration('htmlRenders.acquire', { windowId, docGen, sessionId, renderId }, hostGeneration)
    let grant: HtmlRenderGrant
    try {
      checkCurrentCaller()
      if (deps.host.getGeneration() !== hostGeneration) throw new Error('Host 已换代')
      grant = display.issue(lease, { sessionId, windowId, docGen, hostGeneration })
    } catch (error) {
      void deps.host.cleanupHtmlRenderLease(lease.leaseId, hostGeneration).catch(() => {})
      throw error
    }
    // 主题经 URL 片段在首次绘制前交给页面；页面读完即从地址栏抹掉。其后是展示标记：
    // 页面不带动聊天滚动、页面根不铺底色（对话内的实例透出宿主背景）
    return {
      leaseId: lease.leaseId,
      url: `${display.pageUrl(grant)}${htmlRenderThemeFragment(theme)}${htmlRenderDisplayFragment()}`,
      title: lease.title,
      sha256: lease.sha256,
      height: lease.height,
      ...(lease.heights !== undefined && { heights: lease.heights }),
      imageUrlBase: htmlRenderImageUrl(grant, 0).slice(0, -1)
    }
  })

  handleTrusted(IPC.htmlRenderRelease, async (event, raw: unknown) => {
    const leaseId = text((raw as { leaseId?: unknown } | null)?.leaseId, 'leaseId')
    const grant = display.grants.byLease(leaseId)
    if (grant === undefined || grant.binding.windowId !== event.sender.id || grant.binding.docGen !== documentGeneration(event.sender)) throw new Error('展示授权不存在或不属于当前窗口')
    display.grants.release(leaseId)
    await deps.host.requestAtGeneration('htmlRenders.release', { leaseId }, grant.binding.hostGeneration).catch(() => {})
    checkCurrentCaller()
    return { ok: true as const }
  })

  handleTrusted(IPC.htmlRenderSource, (event, raw: unknown) => {
    const grant = owned((raw as { leaseId?: unknown } | null)?.leaseId, event)
    return { html: grant.html, sha256: grant.sha256 }
  })

  handleTrusted(IPC.htmlRenderExport, async (event, raw: unknown) => {
    const grant = owned((raw as { leaseId?: unknown } | null)?.leaseId, event)
    const parent = nativeWindow(deps)
    const options = {
      title: '另存可视化',
      defaultPath: join(downloadsDir(), htmlRenderFileName(grant.title)),
      filters: [{ name: 'HTML', extensions: ['html'] }]
    }
    const chosen = parent && !parent.isDestroyed() ? await showSaveDialog(parent, options) : await showSaveDialog(options)
    checkCurrentCaller()
    if (chosen.canceled || chosen.filePath.length === 0) return { canceled: true as const }
    // 等待原生对话框期间，Host 换代或租约释放也会撤销导出授权。
    if (display.grants.byLease(grant.leaseId) !== grant) throw new Error('展示授权已失效')
    // 按原字节导出冻结成品：不改用户源文件，也不把查看时的字体替换写进去
    await writeFile(chosen.filePath, grant.html, { encoding: 'utf8' })
    checkCurrentCaller()
    return { canceled: false as const, path: chosen.filePath }
  })

  handleTrusted(IPC.htmlRenderOpenLink, async (event, raw: unknown) => {
    const p = raw as { leaseId?: unknown; url?: unknown } | null
    owned(p?.leaseId, event)
    const url = text(p?.url, 'url')
    let target: URL
    try { target = new URL(url) } catch { throw new Error('外链地址无效') }
    // 页面经消息桥请求的外链：只交给系统浏览器，且只收没有空白与控制字符的 http(s) 绝对地址
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || /[\s\u0000-\u001f\u007f]/.test(url)) throw new Error('只允许打开 http(s) 链接')
    await shell.openExternal(target.href)
    checkCurrentCaller()
    return { ok: true as const }
  })

  handleTrusted(IPC.htmlRenderTheme, async (_event, raw: unknown) => {
    const theme = readHtmlRenderTheme(raw, HTML_RENDER_DEFAULT_THEMES.light)
    await deps.host.request('htmlRenders.setTheme', { appearance: theme.appearance, variables: { ...theme.variables } })
    checkCurrentCaller()
    return { ok: true as const }
  })
}

function downloadsDir(): string {
  try { return app.getPath('downloads') } catch { return app.getPath('home') }
}
