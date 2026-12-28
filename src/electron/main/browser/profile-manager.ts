import { showMessageBox } from '../application/dialogs'
/** ProfileManager 拥有本域资源与顺序，通过窄端口消费标签和窗口能力。 */
import { BrowserWindow, session, type DownloadItem, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { type BrowserSitePermission } from '../../../shared/browser'
import { BrowserLocalPreview } from './local-preview'
import { permissionKey, PROMPT_BROWSER_PERMISSIONS } from './policy'
import { BrowserSettings } from './settings'
import type { Profile, Tab } from './state'
import { desktopInstance, inDesktopInstance } from '../application/context'
import { createShutdownTask } from '../../../node/shutdown'
interface Context {
  readonly preview: BrowserLocalPreview
  readonly allowed: (url: string) => boolean
  readonly ownerForGuest: (guest: WebContents) => Tab | undefined
  readonly browserSettings: () => BrowserSettings
  readonly window: (tab: Tab) => BrowserWindow
  readonly tabs: Map<string, Tab>
  readonly trackDownload: (profile: Profile, item: DownloadItem, guest: WebContents) => void
  readonly tab: (owner: WebContents, lease: string) => Tab
  readonly onNetworkDiagnostic?: (guestId: number, entry: { type: string; url: string; status?: number; method?: string; message?: string; durationMs?: number; redirected?: boolean; resourceType?: string }) => void
}
export class ProfileManager {
  private readonly instance = desktopInstance()
  private readonly handlers = new Map<Profile, { preview: () => Promise<void>; download: (event: Electron.Event, item: DownloadItem, guest: WebContents) => void; requestStarts: Map<number, number> }>()
  // 退役中的私密分区可与同一逻辑 ID 的新分区并存，重试必须认原 Session。
  private readonly closing = new Map<Profile, () => Promise<void>>()
  constructor(private readonly context: Context) { }

  readonly profiles = new Map<string, Profile>()

  readonly documents = new Map<number, number>()


  profile(id: string): Profile {
    const existing = this.profiles.get(id)
    if (existing) return existing
    const prefix = this.instance?.partitionPrefix ?? 'cogent-workspace'
    const isPrivate = id.startsWith('private:') || id.startsWith('ephemeral:')
    const partition = isPrivate
      ? `${prefix}-browser-${randomUUID()}`
      : id === 'normal'
        ? `persist:${prefix}-browser-v1`
        : id.startsWith('profile:')
          ? `persist:${prefix}-browser-profile-${id.slice('profile:'.length)}`
          : (() => { throw new Error(`无效的浏览资料标识：${id}`) })()
    const profile: Profile = { id, partition, session: session.fromPartition(partition), private: isPrivate, grants: new Map(), decisions: new Map(), certificates: new Set(), inflight: new Map(), lifetime: new AbortController() }
    const preview = this.context.preview.install(profile.session, profile.partition)
    this.profiles.set(id, profile)
    const requestStarts = new Map<number, number>()
    const MAX_TRACKED_REQUESTS = 4096
    const REQUEST_STALE_MS = 5 * 60_000
    profile.session.webRequest.onBeforeRequest((details, callback) => {
      try {
        const url = new URL(details.url)
        const allowed = ['data:', 'blob:'].includes(url.protocol) || this.context.allowed(details.url)
        if (allowed && !profile.private) {
          const now = Date.now()
          if (requestStarts.size >= MAX_TRACKED_REQUESTS) {
            for (const [id, startedAt] of requestStarts) {
              if (now - startedAt >= REQUEST_STALE_MS || requestStarts.size >= MAX_TRACKED_REQUESTS) {
                requestStarts.delete(id)
                if (requestStarts.size < MAX_TRACKED_REQUESTS - 256) break
              }
            }
          }
          requestStarts.set(details.id, now)
        }
        callback({ cancel: !allowed })
      } catch { callback({ cancel: true }) }
    })
    profile.session.webRequest.onBeforeRedirect(details => {
      if (details.webContentsId !== undefined && !profile.private) {
        this.context.onNetworkDiagnostic?.(details.webContentsId, {
          type: 'Redirect', url: details.url, status: details.statusCode, method: details.method, redirected: true, resourceType: details.resourceType
        })
      }
    })
    profile.session.webRequest.onCompleted(details => {
      const started = requestStarts.get(details.id)
      requestStarts.delete(details.id)
      const durationMs = started !== undefined ? Math.max(0, Date.now() - started) : undefined
      if (details.webContentsId !== undefined && !profile.private && (details.statusCode >= 400 || (durationMs !== undefined && durationMs >= 1000))) {
        this.context.onNetworkDiagnostic?.(details.webContentsId, {
          type: details.statusCode >= 400 ? 'HttpError' : 'SlowRequest',
          url: details.url, status: details.statusCode, method: details.method,
          durationMs, resourceType: details.resourceType
        })
      }
    })
    profile.session.webRequest.onErrorOccurred(details => {
      const started = requestStarts.get(details.id)
      requestStarts.delete(details.id)
      const durationMs = started !== undefined ? Math.max(0, Date.now() - started) : undefined
      if (details.error !== 'net::ERR_ABORTED' && details.webContentsId !== undefined && !profile.private) {
        this.context.onNetworkDiagnostic?.(details.webContentsId, {
          type: 'NetworkError', url: details.url, method: details.method, message: details.error,
          durationMs, resourceType: details.resourceType
        })
      }
    })
    profile.session.setPermissionRequestHandler((guest, permission, callback, details) => inDesktopInstance(this.instance, () => {
      if (profile.lifetime.signal.aborted) { callback(false); return }
      const mediaTypes = ('mediaTypes' in details ? details.mediaTypes : undefined) ?? []
      const origin = this.origin('requestingUrl' in details ? details.requestingUrl : guest.getURL())
      const tab = this.context.ownerForGuest(guest)
      if (!tab || !tab.state.active || !PROMPT_BROWSER_PERMISSIONS.has(permission) || origin === null) { callback(false); return }
      const key = permissionKey(origin, permission, mediaTypes)
      const mediaDecision = permission === 'media' && mediaTypes.length ? mediaTypes.map(type => profile.decisions.get(`${origin}|media|${type}`) ?? 'ask') : [profile.decisions.get(`${origin}|${permission}`) ?? 'ask']
      const saved = profile.private ? mediaDecision.includes('deny') ? 'deny' : mediaDecision.every(value => value === 'allow') ? 'allow' : 'ask' : this.context.browserSettings().get(origin, permission, mediaTypes)
      if (saved !== 'ask') { callback(saved === 'allow'); return }
      const guestId = guest.id
      const document = this.documents.get(guestId)
      if (document === undefined) { callback(false); return }
      const grantKey = `${key}|${guestId}|${document}`
      if (profile.grants.get(guestId)?.has(key)) { callback(true); return }
      let flight = profile.inflight.get(grantKey)
      if (!flight) {
        flight = showMessageBox(this.context.window(tab), { type: 'question', title: '网站权限', message: `${origin}\n请求${this.permissionLabel(permission)}${mediaTypes.length ? `（${mediaTypes.join('、')}）` : ''}`, buttons: profile.private ? ['本次允许', '拒绝'] : ['本次允许', '始终允许', '拒绝'], defaultId: profile.private ? 1 : 2, cancelId: profile.private ? 1 : 2 }).then(result => result.response).finally(() => profile.inflight.delete(grantKey))
        profile.inflight.set(grantKey, flight)
      }
      void flight.then(choice => {
        if (!this.context.tabs.has(tab.state.lease) || this.documents.get(guestId) !== document || guest.isDestroyed() || !tab.state.active) { callback(false); return }
        const always = !profile.private && choice === 1
        if (always) this.context.browserSettings().set(origin, permission, 'allow', mediaTypes)
        if (choice === 0) {
          const grants = profile.grants.get(guestId) ?? new Set<string>()
          grants.add(key)
          profile.grants.set(guestId, grants)
        }
        callback(always || choice === 0)
      }).catch(() => callback(false))
    }))
    profile.session.setPermissionCheckHandler((guest, permission, requestingOrigin, details) => {
      if (profile.lifetime.signal.aborted) return false
      const origin = this.origin(requestingOrigin)
      if (permission === 'clipboard-sanitized-write') return true
      if (!guest || !origin || !this.context.ownerForGuest(guest)?.state.active || !PROMPT_BROWSER_PERMISSIONS.has(permission)) return false
      const mediaTypes = permission === 'media' && (details.mediaType === 'audio' || details.mediaType === 'video') ? [details.mediaType] : []
      if (permission === 'media' && !mediaTypes.length) return false
      const persistent = profile.private ? profile.decisions.get(permission === 'media' ? `${origin}|media|${mediaTypes[0]}` : `${origin}|${permission}`) === 'allow' : this.context.browserSettings().get(origin, permission, mediaTypes) === 'allow'
      const grants = profile.grants.get(guest.id)
      return persistent || (grants !== undefined && [...grants].some(key => key.startsWith(`${origin}|${permission}|`) && (permission !== 'media' || key.split('|')[2].split(',').includes(mediaTypes[0]))))
    })
    profile.session.setDevicePermissionHandler(() => false)
    profile.session.setDisplayMediaRequestHandler((_request, callback) => callback({}))
    const download = (_event: Electron.Event, item: DownloadItem, guest: WebContents): void => inDesktopInstance(this.instance, () => {
      if (profile.lifetime.signal.aborted) item.cancel()
      else this.context.trackDownload(profile, item, guest)
    })
    profile.session.on('will-download', download)
    this.handlers.set(profile, { preview, download, requestStarts })
    return profile
  }

  /** Session 随 partition 保活，但插件运行代次必须归还全部处理器，才能在同账号重新激活。 */
  release(profile: Profile): Promise<void> {
    const previous = this.closing.get(profile)
    if (previous) return previous()
    if (this.profiles.get(profile.id) !== profile) return Promise.resolve()
    this.profiles.delete(profile.id)
    profile.lifetime.abort()
    profile.grants.clear(); profile.decisions.clear(); profile.certificates.clear(); profile.inflight.clear()
    const handlers = this.handlers.get(profile)!
    this.handlers.delete(profile)
    handlers.requestStarts.clear()
    const close = createShutdownTask([
      { name: '下载监听', close: () => { profile.session.removeListener('will-download', handlers.download) } },
      { name: '网络过滤', close: () => {
        profile.session.webRequest.onBeforeRequest(null)
        profile.session.webRequest.onBeforeRedirect(null)
        profile.session.webRequest.onCompleted(null)
        profile.session.webRequest.onErrorOccurred(null)
      } },
      { name: '权限请求', close: () => profile.session.setPermissionRequestHandler(null) },
      { name: '权限检查', close: () => profile.session.setPermissionCheckHandler(null) },
      { name: '设备权限', close: () => profile.session.setDevicePermissionHandler(null) },
      { name: '共享屏幕权限', close: () => profile.session.setDisplayMediaRequestHandler(null) },
      { name: '网页预览协议', close: handlers.preview },
      { name: '浏览连接', close: () => profile.session.closeAllConnections() },
      ...(profile.private ? [
        { name: '临时站点存储', close: () => profile.session.clearStorageData() },
        { name: '临时身份缓存', close: () => profile.session.clearAuthCache() },
        { name: '临时网页缓存', close: () => profile.session.clearCache() }
      ] : [])
    ])
    const release = () => close().then(() => { this.closing.delete(profile) })
    this.closing.set(profile, release)
    return release()
  }

  async dispose(): Promise<void> {
    const profiles = [...this.profiles.values(), ...this.closing.keys()]
    const results = await Promise.allSettled(profiles.map(profile => this.release(profile)))
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
    this.documents.clear()
    if (failures.length) throw new AggregateError(failures, '浏览 Profile 清理失败')
  }

  origin(value: string): string | null { try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.origin : null } catch { return null } }

  permissionLabel(permission: string): string { return ({ media: '使用摄像头或麦克风', geolocation: '获取位置', notifications: '发送通知', 'clipboard-read': '读取剪贴板', fullscreen: '进入全屏', pointerLock: '锁定指针', keyboardLock: '锁定键盘', 'speaker-selection': '选择音频输出' } as Record<string, string>)[permission] ?? permission }

  permissions(owner: WebContents, lease: string): BrowserSitePermission[] {
    const tab = this.context.tab(owner, lease), origin = this.origin(tab.state.url)
    if (!origin) return []
    return [...PROMPT_BROWSER_PERMISSIONS].flatMap(permission => (permission === 'media' ? ['audio', 'video'] as const : [null]).map(type => ({ origin, permission, ...(type !== null && { mediaTypes: [type] }), decision: tab.profile.private ? tab.profile.decisions.get(type !== null ? `${origin}|media|${type}` : `${origin}|${permission}`) ?? 'ask' : this.context.browserSettings().get(origin, permission, type !== null ? [type] : []) })))
  }

  permission(owner: WebContents, lease: string, value: BrowserSitePermission): void {
    const tab = this.context.tab(owner, lease)
    if (this.origin(tab.state.url) !== value.origin || !PROMPT_BROWSER_PERMISSIONS.has(value.permission)) throw new Error('只能修改当前站点的已知权限')
    if (value.permission === 'media' && !value.mediaTypes?.length) throw new Error('请分别指定摄像头或麦克风权限')
    if (!tab.profile.private) this.context.browserSettings().set(value.origin, value.permission, value.decision, value.mediaTypes)
    else if (value.permission === 'media') for (const type of value.mediaTypes!) tab.profile.decisions.set(`${value.origin}|media|${type}`, value.decision)
    else tab.profile.decisions.set(`${value.origin}|${value.permission}`, value.decision)
    for (const [guestId, grants] of tab.profile.grants) {
      for (const key of grants) if (key.startsWith(`${value.origin}|${value.permission}|`)) grants.delete(key)
      if (!grants.size) tab.profile.grants.delete(guestId)
    }
    // 重新加载使已开启的采集与旧文档一起结束；不是只修改未来请求的回调。
    for (const peer of this.context.tabs.values()) if (peer.profile === tab.profile && this.origin(peer.state.url) === value.origin && peer.guest && !peer.guest.isDestroyed()) peer.guest.reload()
    for (const peer of this.context.tabs.values()) if (peer.profile === tab.profile) for (const popup of peer.popups) if (!popup.isDestroyed() && this.origin(popup.webContents.getURL()) === value.origin) popup.reload()
  }

  async clearData(owner: WebContents, lease: string, all: boolean): Promise<void> {
    const tab = this.context.tab(owner, lease)
    await tab.profile.session.clearCache()
    if (all) { await tab.profile.session.clearStorageData(); await tab.profile.session.clearAuthCache(); tab.profile.grants.clear() }
  }

  /** WebContents 可以重用，临时授权和未答复的请求只属于旧文档。 */
  advanceDocument(profile: Profile, guestId: number): number {
    profile.grants.delete(guestId)
    const revision = (this.documents.get(guestId) ?? 0) + 1
    this.documents.set(guestId, revision)
    return revision
  }

  forgetDocument(profile: Profile, guestId: number): void {
    profile.grants.delete(guestId)
    this.documents.delete(guestId)
  }
}
