import { showOpenDialog } from '../../application/dialogs'
/** 主窗口顶层的浏览器白名单；网页和子 frame 无权请求 lease 或桌面文件资源。 */
import { sharedFileViewGrants } from '../../file-views/grants'
import { handleTrusted, checkCurrentCaller } from '../trusted'
import { app, ipcMain } from 'electron'
import { z } from 'zod'
import { BROWSER_CHANNEL, type BrowserMethod } from '../../../../shared/browser'
import { installBrowserRuntime } from '../../browser/runtime'
import { sharedBrowserSettings } from '../../browser/settings'
import { sharedExternalBrowserManager } from '../../browser/external/manager'
import { Im3Thumbnails } from '../../browser/im3/thumbnails'
import { IPC, type BrowserSettingsSnapshot, type Im3PagesListResult, type Im3PagesPresentResult } from '../../../../shared/ipc'
import type { BrowserPreviewSource } from '../../browser/local-preview'
import type { IpcDeps } from '../context'
import { nativeWindow } from '../context'
import { desktopInstance, inDesktopInstance, instanceDisposer } from '../../application/context'
import { handleBrowserReference, isBrowserReferenceMethod } from './reference'
import { registerExternalBrowserIpc } from './external'
import type { BrowserReferenceMethods } from '../../../../shared/browser/reference'

const id = z.string().min(1).max(4096)
const lease = z.object({ lease: id })
const entry = z.object({ url: z.string().max(16384), title: z.string().max(4096) })
const schemas = {
  reserve: z.object({ scopeId: id, tabId: id, privateGroupId: id.optional(), profileId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/i).optional(), ephemeral: z.boolean().optional() }),
  attach: lease.extend({ webContentsId: z.number().int().positive() }),
  navigate: lease.extend({ url: z.string().max(16384) }),
  back: lease, forward: lease, reload: lease, stop: lease, close: lease, release: lease,
  visibility: lease.extend({ active: z.boolean() }),
  find: lease.extend({ text: z.string().max(4096), forward: z.boolean().optional(), findNext: z.boolean().optional() }),
  zoom: lease.extend({ factor: z.number().min(0.25).max(5) }),
  history: lease,
  goTo: lease.extend({ index: z.number().int().min(0) }),
  preferences: lease.extend({ search: z.enum(['bing', 'google', 'duckduckgo']).optional() }),
  restore: lease.extend({ entries: z.array(entry).min(1).max(500), index: z.number().int().min(0) }).refine(value => value.index < value.entries.length),
  permissions: lease,
  permission: lease.extend({ origin: z.string().url(), permission: id, mediaTypes: z.array(z.enum(['audio', 'video'])).min(1).max(2).optional(), decision: z.enum(['ask', 'allow', 'deny']) }),
  downloads: lease,
  download: lease.extend({ id, action: z.enum(['cancel', 'pause', 'resume', 'open', 'reveal']) }),
  clearData: lease.extend({ all: z.boolean() }), external: lease,
  preview: lease.extend({ source: z.object({ leaseId: id }), pickRoot: z.boolean().optional() }),
  promptReply: lease.extend({ requestId: id, value: z.string().max(100000).nullable() }),
  screenshot: lease,
  screenshotReveal: lease.extend({ id })
} satisfies Record<Exclude<BrowserMethod, keyof BrowserReferenceMethods>, z.ZodType>

export interface BrowserIpcDeps extends IpcDeps {
  resolveBrowserPreview?: (source: { leaseId: string }, selectedRoot?: string) => Promise<BrowserPreviewSource>
}
export function registerBrowserIpc(deps: BrowserIpcDeps): void {
  const grants = sharedFileViewGrants()
  const runtime = installBrowserRuntime({
    getProtectedPorts: () => { const port = deps.host.getHttpPort(); return port === undefined ? [] : [port] },
    authorizeUploadPaths: async (paths) => {
      for (const filePath of paths) {
        if (!await grants.containsPath(filePath)) {
          throw new Error(`文件未在已授权目录或文件范围内：${filePath}（请省略 paths 使用原生选择框，或先授权该文件/目录）`)
        }
      }
    }
  })
  const instance = desktopInstance()
  const promptListener = (event: Electron.IpcMainEvent, raw: unknown): void => inDesktopInstance(instance, () => {
    if (!runtime.ownsGuest(event.sender)) return
    const parsed = z.object({ kind: z.enum(['prompt', 'alert', 'confirm']).default('prompt'), message: z.string().max(10000), defaultValue: z.string().max(10000) }).safeParse(raw)
    if (!parsed.success) { event.returnValue = null; return }
    runtime.prompt(event, parsed.data.message, parsed.data.defaultValue, parsed.data.kind)
  })
  ipcMain.on('cogent:browser:prompt', promptListener)
  instanceDisposer(() => { ipcMain.removeListener('cogent:browser:prompt', promptListener) })
  const settings = sharedBrowserSettings()
  const externalManager = deps.externalBrowser ?? sharedExternalBrowserManager({
    userData: desktopInstance()?.desktopUserData ?? app.getPath('userData'),
    channel: app.isPackaged ? 'stable' : 'dev',
    getProtectedPorts: () => { const port = deps.host.getHttpPort(); return port === undefined ? [] : [port] }
  })
  if (settings.aiControl()) {
    void externalManager.maybeAutoStart()
  }
  registerExternalBrowserIpc(externalManager)
  if (!deps.externalBrowser) instanceDisposer(() => externalManager.dispose())
  const settingsSnapshot = (): BrowserSettingsSnapshot => ({
    aiControlEnabled: settings.aiControl(),
    im3BrowserEnabled: settings.im3Browser(),
    im3PreviewButtonEnabled: settings.im3PreviewButton(),
    isIm3Plugin: deps.im3Browser !== undefined,
    defaultOpenBrowser: settings.defaultOpenBrowser()
  })
  const broadcastSettings = (): void => {
    const win = deps.getWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(IPC.browserSettingsChanged, settingsSnapshot())
  }
  const unsubscribeSettings = settings.subscribe(broadcastSettings)
  instanceDisposer(unsubscribeSettings)
  const thumbnails = deps.im3Browser
    ? new Im3Thumbnails({
      registry: deps.im3Browser,
      settings,
      isEnabled: () => settings.aiControl() && settings.im3Browser()
    })
    : undefined
  if (thumbnails) instanceDisposer(() => thumbnails.dispose())
  handleTrusted(IPC.browserSettingsGet, () => settingsSnapshot())
  handleTrusted(IPC.browserSettingsSet, (_event, raw: unknown) => {
    const patch = z.object({
      aiControlEnabled: z.boolean().optional(),
      im3BrowserEnabled: z.boolean().optional(),
      im3PreviewButtonEnabled: z.boolean().optional(),
      defaultOpenBrowser: z.enum(['builtin', 'chrome', 'edge']).optional()
    }).strict().parse(raw)
    if (patch.aiControlEnabled !== undefined) {
      settings.aiControl(patch.aiControlEnabled)
      if (!patch.aiControlEnabled) void externalManager.disconnectAll({ revoke: false })
      else void externalManager.maybeAutoStart()
    }
    if (patch.defaultOpenBrowser !== undefined) settings.defaultOpenBrowser(patch.defaultOpenBrowser)
    if (patch.im3BrowserEnabled !== undefined && deps.im3Browser !== undefined) settings.im3Browser(patch.im3BrowserEnabled)
    // 后写 im3PreviewButtonEnabled：同时传 { im3BrowserEnabled: true, im3PreviewButtonEnabled: false } 时尊重显式选择。
    if (patch.im3PreviewButtonEnabled !== undefined && deps.im3Browser !== undefined) settings.im3PreviewButton(patch.im3PreviewButtonEnabled)
    return settingsSnapshot()
  })
  handleTrusted(IPC.im3PagesList, (_event, raw: unknown): Promise<Im3PagesListResult> => {
    if (!thumbnails) return Promise.resolve({ allowed: false, reason: '当前运行环境不支持 IM3 页面预览', items: [] })
    const parsed = z.object({
      refresh: z.string().min(1).max(128).optional(),
      refreshAll: z.boolean().optional()
    }).strict().parse(raw ?? {})
    return thumbnails.list(parsed)
  })
  handleTrusted(IPC.im3PagesPresent, (_event, raw: unknown): Promise<Im3PagesPresentResult> => {
    if (!thumbnails) return Promise.resolve({ displayed: false, reason: '当前运行环境不支持 IM3 页面预览' })
    const parsed = z.object({ page: z.string().min(1).max(128) }).strict().parse(raw)
    return thumbnails.present(parsed.page)
  })
  handleTrusted(BROWSER_CHANNEL.request, async (event, raw: unknown) => {
    const window = deps.getWindow()
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('浏览器操作仅允许主窗口顶层页面')
    const request = z.object({ method: z.string(), params: z.unknown() }).parse(raw)
    if (isBrowserReferenceMethod(request.method)) {
      if (request.method === 'referenceStart' && !deps.host.getStatus().workspaceReferenceSources?.includes('web'))
        throw new Error('当前引擎不支持网页引用，请更新后重试')
      return handleBrowserReference(runtime, event.sender, request.method, request.params)
    }
    if (!Object.hasOwn(schemas, request.method)) throw new Error('未知浏览器操作')
    const owner = event.sender
    switch (request.method as keyof typeof schemas) {
      case 'reserve': return runtime.reserve(owner, schemas.reserve.parse(request.params))
      case 'attach': { const p = schemas.attach.parse(request.params); return runtime.attach(owner, p.lease, p.webContentsId) }
      case 'navigate': { const p = schemas.navigate.parse(request.params); return runtime.navigate(owner, p.lease, p.url) }
      case 'back': case 'forward': case 'reload': case 'stop': return runtime.command(owner, lease.parse(request.params).lease, request.method as 'back' | 'forward' | 'reload' | 'stop')
      case 'visibility': { const p = schemas.visibility.parse(request.params); return runtime.visibility(owner, p.lease, p.active) }
      case 'close': return runtime.close(owner, lease.parse(request.params).lease)
      case 'release': return runtime.release(owner, lease.parse(request.params).lease)
      case 'find': { const p = schemas.find.parse(request.params); return runtime.find(owner, p.lease, p.text, p.forward, p.findNext) }
      case 'zoom': { const p = schemas.zoom.parse(request.params); return runtime.zoom(owner, p.lease, p.factor) }
      case 'history': return runtime.history(owner, lease.parse(request.params).lease)
      case 'goTo': { const p = schemas.goTo.parse(request.params); return runtime.goTo(owner, p.lease, p.index) }
      case 'preferences': { const p = schemas.preferences.parse(request.params); return runtime.preferences(owner, p.lease, p.search) }
      case 'restore': { const p = schemas.restore.parse(request.params); return runtime.restore(owner, p.lease, p.entries, p.index) }
      case 'permissions': return runtime.permissions(owner, lease.parse(request.params).lease)
      case 'permission': { const p = schemas.permission.parse(request.params); return runtime.permission(owner, p.lease, p) }
      case 'downloads': return runtime.listDownloads(owner, lease.parse(request.params).lease)
      case 'download': { const p = schemas.download.parse(request.params); return runtime.download(owner, p.lease, p.id, p.action) }
      case 'clearData': { const p = schemas.clearData.parse(request.params); return runtime.clearData(owner, p.lease, p.all) }
      case 'external': return runtime.external(owner, lease.parse(request.params).lease)
      case 'preview': {
        const p = schemas.preview.parse(request.params)
        if (!deps.resolveBrowserPreview) throw new Error('文件网页预览服务尚未连接')
        runtime.state(owner, p.lease)
        let selectedRoot: string | undefined
        if (p.pickRoot) {
          const parent = nativeWindow(deps)
          const openOpts: Electron.OpenDialogOptions = { title: '选择HTML资源目录', properties: ['openDirectory'] }
          const selected = await (parent && !parent.isDestroyed() ? showOpenDialog(parent, openOpts) : showOpenDialog(openOpts))
          checkCurrentCaller()
          runtime.state(owner, p.lease) // 原生选择框可跨重载/关页存活；迟到结果不重新授权。
          if (selected.canceled) return runtime.state(owner, p.lease)
          selectedRoot = selected.filePaths[0]
        }
        const source = await deps.resolveBrowserPreview(p.source, selectedRoot)
        return runtime.localPreviewSource(owner, p.lease, source)
      }
      case 'promptReply': { const p = schemas.promptReply.parse(request.params); return runtime.promptReply(owner, p.lease, p.requestId, p.value) }
      case 'screenshot': return runtime.screenshot(owner, lease.parse(request.params).lease)
      case 'screenshotReveal': { const p = schemas.screenshotReveal.parse(request.params); return runtime.screenshotReveal(owner, p.lease, p.id) }
    }
  })
}
