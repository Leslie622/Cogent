/** 壳 IPC 的统一身份边界：角色、当前文档、顶层 frame 与文档代次缺一不可。 */
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { IPC } from '../../../shared/ipc'
import { desktopInstance, inDesktopInstance, instanceDisposer, type DesktopInstance } from '../application/context'

type Role = 'main' | 'console' | 'embedded' | 'guest'
interface Identity { role: Role; document: string; generation: number; owner?: WebContents; instance?: DesktopInstance }
const callers = new AsyncLocalStorage<() => void>()
export function checkCurrentCaller(): void { callers.getStore()?.() }
const identities = new WeakMap<WebContents, Identity>()
const ipcContentsByInstance = new WeakMap<DesktopInstance, Set<WebContents>>()
const fixedDocuments = new Map<string, string>()

function documentKey(raw: string): string {
  const url = new URL(raw)
  url.hash = ''
  if (url.protocol === 'file:') {
    const fixed = !process.env.ELECTRON_RENDERER_URL && url.href === appDocument()
    const cached = fixed ? fixedDocuments.get(url.href) : undefined
    if (cached !== undefined) return cached
    const path = realpathSync.native(fileURLToPath(url))
    const key = pathToFileURL(process.platform === 'win32' ? path.toLowerCase() : path).href + url.search
    if (fixed) fixedDocuments.set(url.href, key)
    return key
  }
  return url.href
}
export function appDocument(page = 'index.html'): string {
  const instance = desktopInstance()
  if (instance) return instance.rendererUrl
    ? new URL(page === 'index.html' ? instance.rendererUrl : page, instance.rendererUrl).href
    : pathToFileURL(join(instance.rendererRoot, page)).href
  return process.env.ELECTRON_RENDERER_URL
    ? new URL(page === 'index.html' ? process.env.ELECTRON_RENDERER_URL : page, process.env.ELECTRON_RENDERER_URL).href
    : pathToFileURL(join(import.meta.dirname, '../renderer', page)).href
}
export function isAppDocument(raw: string, page = 'index.html'): boolean {
  try { return documentKey(raw) === documentKey(appDocument(page)) } catch { return false }
}
export function isTrustedContents(contents: WebContents, roles: readonly Role[] = ['main', 'console', 'embedded']): boolean {
  const identity = identities.get(contents)
  if (!identity || identity.instance?.signal.aborted || contents.isDestroyed() || !roles.includes(identity.role)) return false
  try {
    return documentKey(contents.getURL()) === identity.document &&
      (!identity.owner || isTrustedContents(identity.owner, ['main', 'embedded']))
  } catch { return false }
}
/** 一次子 frame 导航的事实：目标地址与发起 frame 的当前地址（拿不到时缺省）。 */
export interface SubframeNavigation { url: string; frameUrl?: string }
type SubframeGuard = (navigation: SubframeNavigation, contents: WebContents) => boolean | undefined
const subframeGuards = new Map<DesktopInstance | undefined, SubframeGuard>()

/**
 * 按应用实例登记子 frame 导航守卫，由窗口登记时捕获的实例寻址。守卫返回 undefined 表示普通导航。
 */
export function guardSubframeNavigation(guard: SubframeGuard): () => void {
  const instance = desktopInstance()
  subframeGuards.set(instance, guard)
  const remove = (): void => {
    if (subframeGuards.get(instance) === guard) subframeGuards.delete(instance)
  }
  const unregister = instanceDisposer(remove)
  return () => { unregister(); remove() }
}

const frameUrl = (frame: { url?: string } | null | undefined): string | undefined => {
  if (frame === undefined || frame === null) return undefined
  try { return frame.url } catch { return undefined }
}
export function registerTrustedContents(contents: WebContents, role: Role, document = appDocument(), owner?: WebContents): void {
  const instance = desktopInstance()
  const identity: Identity = { role, document: documentKey(document), generation: 0, owner, instance }
  identities.set(contents, identity)
  const allow = (url: string): boolean => {
    try { return documentKey(url) === identity.document } catch { return false }
  }
  const guardNavigation = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>): void => {
    if (event.isMainFrame) { if (!allow(event.url)) event.preventDefault(); return }
    const navigation = { url: event.url, frameUrl: frameUrl(event.frame) }
    if (subframeGuards.get(instance)?.(navigation, contents) === false) event.preventDefault()
  }
  const onStartNavigation = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean): void => { if (mainFrame && !inPlace) identity.generation++ }
  const onRenderProcessGone = (): void => { identity.generation++ }
  contents.on('will-frame-navigate', guardNavigation)
  contents.on('will-redirect', guardNavigation)
  contents.on('did-start-navigation', onStartNavigation)
  contents.on('render-process-gone', onRenderProcessGone)
  const release = (): void => {
    if (!contents.isDestroyed()) {
      contents.removeListener('will-frame-navigate', guardNavigation)
      contents.removeListener('will-redirect', guardNavigation)
      contents.removeListener('did-start-navigation', onStartNavigation)
      contents.removeListener('render-process-gone', onRenderProcessGone)
    }
    if (identities.get(contents) === identity) identities.delete(contents)
    instance?.contents.delete(contents)
  }
  const unregister = instanceDisposer(release)
  contents.once('destroyed', () => {
    unregister()
    release()
    if (instance) ipcContentsByInstance.get(instance)?.delete(contents)
  })
  if (instance) {
    instance.contents.add(contents)
    let tracked = ipcContentsByInstance.get(instance)
    if (!tracked) { tracked = new Set(); ipcContentsByInstance.set(instance, tracked) }
    tracked.add(contents)
    bindTrustedIpc(contents, instance)
  }
}
/** 当前文档代次（IPC 载荷携带的 docGen 必须与此一致才代表活文档；MCP Apps 实例绑定用它） */
export function documentGeneration(contents: WebContents): number {
  return identities.get(contents)?.generation ?? -1
}

export function captureCaller(event: IpcMainInvokeEvent, roles: readonly Role[]): () => void {
  const identity = identities.get(event.sender)
  const frame = event.senderFrame
  const generation = identity?.generation
  const check = (): void => {
    if (!identity || identities.get(event.sender) !== identity || identity.generation !== generation ||
        !isTrustedContents(event.sender, roles) || !frame || frame !== event.sender.mainFrame || frame.isDestroyed() ||
        documentKey(frame.url) !== identity.document) throw new Error('IPC 调用页面未获授权或文档已失效')
  }
  check()
  return check
}
const common = new Set<string>([IPC.appStatus, IPC.windowClose, IPC.windowMinimize, IPC.windowMaximizeToggle, IPC.settingsGet, 'im3:presentation:get'])
/** 所有特权 invoke 都经此入口，拒绝 iframe；异步结果也不交给后来的文档。 */
export function handleTrusted(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
  const instance = desktopInstance()
  const handler = async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<unknown> => inDesktopInstance(instance, async () => {
    const roles: Role[] = channel === IPC.guestCredentials ? ['guest'] :
      channel === IPC.engineRequest || common.has(channel) ? ['main', 'console', 'embedded'] : ['main']
    const check = captureCaller(event, roles)
    if (channel === IPC.engineRequest && identities.get(event.sender)!.role !== 'main') {
      const method = (args[0] as { method?: unknown } | undefined)?.method
      if (!['inspect.entries', 'inspect.entry', 'session.list', 'session.messages'].includes(String(method)))
        throw new Error('此窗口无权调用该引擎方法')
    }
    const result: unknown = await callers.run(check, () => {
      const response: unknown = listener(event, ...args)
      return response
    })
    check()
    return result
  })
  if (instance) {
    if (instance.handlers.has(channel)) throw new Error(`重复实例 IPC: ${channel}`)
    instance.handlers.set(channel, handler)
    for (const contents of instance.contents) if (!contents.isDestroyed()) contents.ipc.handle(channel, handler)
    instance.disposers.push(() => {
      instance.handlers.delete(channel)
      // 独立快照集合不受 LIFO release 顺序影响，确保所有仍存活的 contents 都移除 IPC handler。
      const targets = new Set([...instance.contents, ...(ipcContentsByInstance.get(instance) ?? [])])
      for (const contents of targets) if (!contents.isDestroyed()) contents.ipc.removeHandler(channel)
    })
  } else ipcMain.handle(channel, handler)
}

function bindTrustedIpc(contents: WebContents, instance: DesktopInstance): void {
  for (const [channel, handler] of instance.handlers) contents.ipc.handle(channel, handler)
}
