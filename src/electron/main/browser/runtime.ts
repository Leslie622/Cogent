import { showMessageBox } from '../application/dialogs'
import { DownloadManager } from './download-manager'
import { HistoryController } from './history-controller'
import { ProfileManager } from './profile-manager'
import { PromptManager } from './prompt-manager'
import type { BrowserRuntimeDeps, Download, Profile, Tab } from './state'
/** 普通浏览器资源 owner：lease 绑定父窗口/工作面/标签，调试归已授权的人工引用操作。 */
import { app, BrowserWindow, clipboard, dialog, Menu, shell, webContents, type DownloadItem, type IpcMainEvent, type WebContents, type WebPreferences } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BROWSER_CHANNEL, browserAddress, type BrowserCloseResult, type BrowserDownload, type BrowserEvent, type BrowserHistoryEntry, type BrowserReservation, type BrowserScreenshot, type BrowserSitePermission, type BrowserState } from '../../../shared/browser'
import { captureFullPagePng } from './inspection/picture'
import { edgeExternalUrl } from './external-url'
import { BrowserLocalPreview, type BrowserPreviewSource } from './local-preview'
import { allowedBrowserUrl } from './policy'
import { BrowserSettings, sharedBrowserSettings } from './settings'
import { desktopInstance, inDesktopInstance, instanceDisposer, type DesktopInstance } from '../application/context'
import { createShutdownTask } from '../../../node/shutdown'
import { BrowserReferenceOperations } from './reference/operations'
import { matchesShortcut } from '../../../shared/shortcuts'
import { readSettingsFile } from '../ipc/settings'

export class BrowserTabRuntime {
  private readonly historyController: HistoryController
  private readonly downloadManager: DownloadManager
  private readonly promptManager: PromptManager
  private readonly profileManager: ProfileManager

  private readonly tabs = new Map<string, Tab>()
  private readonly tabChanges = new EventEmitter()
  private readonly screenshots = new Map<string, { lease: string; path: string }>()
  private readonly referenceOperations = new BrowserReferenceOperations((tab, event) => this.send(tab, event))

  private get downloads() { return this.downloadManager.downloads }


  private readonly owners = new Map<number, () => void>()
  private get documents() { return this.profileManager.documents }

  private settings: BrowserSettings | Error
  private readonly preview = new BrowserLocalPreview()
  private generation = 0
  private readonly instance = desktopInstance()
  private disposed = false
  private stop: (() => Promise<void>) | undefined
  private readonly onQuit = (): void => { void this.dispose().catch(error => console.error('浏览器退出清理失败', error)) }

  constructor(private readonly deps: BrowserRuntimeDeps) {
    const owner = () => this
    this.historyController = new HistoryController({
      tab: (...args) => this.tab(...args),
      guest: (...args) => this.guest(...args),
      publish: (...args) => this.publish(...args),
      requireUrl: (...args) => this.requireUrl(...args),
      navigate: (...args) => this.navigate(...args),
      get tabs() { return owner().tabs }
    })
    this.downloadManager = new DownloadManager({
      ownerForGuest: (...args) => this.ownerForGuest(...args),
      send: (...args) => this.send(...args),
      destroy: (...args) => this.destroy(...args),
      tab: (...args) => this.tab(...args)
    })
    this.promptManager = new PromptManager({
      send: (...args) => this.send(...args),
      ownerForGuest: (...args) => this.ownerForGuest(...args),
      get documents() { return owner().documents },
      tab: (...args) => this.tab(...args)
    })
    this.profileManager = new ProfileManager({
      get preview() { return owner().preview },
      allowed: (...args) => this.allowed(...args),
      ownerForGuest: (...args) => this.ownerForGuest(...args),
      browserSettings: (...args) => this.browserSettings(...args),
      window: (...args) => this.window(...args),
      get tabs() { return owner().tabs },
      trackDownload: (...args) => this.trackDownload(...args),
      tab: (...args) => this.tab(...args),
      onNetworkDiagnostic: (guestId, entry) => this.recordNetworkDiagnostic(guestId, entry)
    })

    try { this.settings = sharedBrowserSettings() } catch (error) { this.settings = error instanceof Error ? error : new Error(String(error)) }
    app.on('will-quit', this.onQuit)
    instanceDisposer(() => this.dispose())
  }

  dispose(): Promise<void> {
    if (this.stop) return this.stop()
    this.disposed = true
    app.removeListener('will-quit', this.onQuit)
    this.stop = createShutdownTask([
      ...[...this.downloads.values()].filter(download => !download.done).map(download => ({ name: '网页下载', close: () => { if (!download.done) download.item.cancel() } })),
      ...[...this.tabs.values()].map(tab => ({ name: '网页标签', close: () => this.destroy(tab) })),
      ...[...this.owners.values()].map(close => ({ name: '网页所属窗口监听', close })),
      { name: '浏览 Profile', close: () => this.profileManager.dispose() },
      { name: '网页资源授权', close: () => this.preview.dispose() },
      { name: '网页下载索引', close: () => this.downloads.clear() }
    ])
    return this.stop()
  }

  reserve(owner: WebContents, params: { scopeId: string; tabId: string; privateGroupId?: string; profileId?: string; ephemeral?: boolean }): BrowserReservation {
    if (this.disposed) throw new Error('浏览器实例已关闭')
    this.browserSettings()
    if (params.profileId !== undefined && !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(params.profileId)) {
      throw new Error('浏览资料 profileId 格式无效（仅允许字母、数字、下划线或连字符，1-32 位）')
    }
    // lease属于本次初始化而非逻辑tab。StrictMode重挂或重试的旧回调仍要释放自己的lease，
    // 若按tab复用授权，旧effect的迟到release会撤销新webview，后者永远等不到dom-ready。
    const profileKey = params.privateGroupId !== undefined
      ? `private:${owner.id}:${params.privateGroupId}`
      : params.ephemeral === true
        ? `ephemeral:${owner.id}:${randomUUID()}`
        : params.profileId !== undefined && params.profileId !== 'default' && params.profileId !== 'normal'
          ? `profile:${params.profileId.toLowerCase()}`
          : 'normal'
    const profile = this.profile(profileKey)
    const lease = randomUUID()
    const state: BrowserState = { ...params, lease, generation: ++this.generation, url: '', title: '浏览器', favicon: null, loading: false, canGoBack: false, canGoForward: false, zoom: 1, error: null, crashed: false, active: false, held: false }
    const tab: Tab = { owner, profile, state, attaching: false, document: 0, cleanup: [], popups: new Set() }
    this.tabs.set(lease, tab)
    if (!this.owners.has(owner.id)) {
      const release = () => {
        for (const item of this.tabs.values()) if (item.owner === owner) this.destroy(item)
      }
      const navigate = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean): void => { if (mainFrame && !inPlace) release() }
      const cleanup = (): void => {
        owner.removeListener('render-process-gone', release)
        owner.removeListener('did-start-navigation', navigate)
        owner.removeListener('destroyed', destroyed)
        this.owners.delete(owner.id)
      }
      const destroyed = (): void => { release(); cleanup() }
      this.owners.set(owner.id, cleanup)
      owner.on('render-process-gone', release)
      owner.on('did-start-navigation', navigate)
      owner.once('destroyed', destroyed)
    }
    return this.reservation(tab)
  }

  private reservation(tab: Tab): BrowserReservation {
    return { lease: tab.state.lease, partition: tab.profile.partition, bootstrapUrl: `about:blank#${tab.state.lease}`, state: { ...tab.state } }
  }

  configureAttachment(owner: WebContents, preferences: WebPreferences, params: Record<string, string>): boolean | undefined {
    if (!params.src.startsWith('about:blank#')) return undefined
    const tab = this.tabs.get(params.src.slice('about:blank#'.length))
    if (!tab || tab.owner !== owner || tab.attaching || tab.guest || params.partition !== tab.profile.partition) return false
    tab.attaching = true
    for (const key of Object.keys(preferences)) if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
    Object.assign(preferences, {
      partition: tab.profile.partition, sandbox: true, contextIsolation: true, webSecurity: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false,
      allowRunningInsecureContent: false, plugins: false, navigateOnDragDrop: false, backgroundThrottling: true,
      preload: join(import.meta.dirname, '../preload/browser-dialog.cjs'), safeDialogs: true,
    })
    delete params.preload
    delete params.nodeintegration
    delete params.disablewebsecurity
    params.allowpopups = 'true'
    return true
  }

  attach(owner: WebContents, lease: string, id: number): BrowserState {
    const tab = this.tab(owner, lease)
    const guest = webContents.fromId(id)
    if (!guest || guest.getType() !== 'webview' || guest.hostWebContents !== owner || guest.session !== tab.profile.session || guest.getURL() !== `about:blank#${lease}`) throw new Error('网页实例与标签授权不匹配')
    if (tab.guest === guest) return { ...tab.state }
    if (tab.guest) throw new Error('标签已绑定另一个网页实例')
    tab.guest = guest
    if (!tab.profile.private) tab.state.referenceView = randomUUID()
    this.bind(tab, guest)
    return this.publish(tab)
  }

  state(owner: WebContents, lease: string): BrowserState { return { ...this.tab(owner, lease).state } }

  stopControl(owner: WebContents, scopeId: string) {
    for (const tab of this.tabs.values()) if (tab.owner === owner && tab.state.scopeId === scopeId) tab.control?.stop()
  }

  controlUrl(url: string): boolean {
    return /^https?:\/\//iu.test(url) && this.allowed(url)
  }

  controlTab(owner: WebContents, sessionId: string, tabId: string) {
    const matches = [...this.tabs.values()].filter(tab => tab.owner === owner && tab.state.scopeId === sessionId &&
      tab.state.tabId === tabId && tab.state.referenceView && !tab.profile.private && !tab.closing && !tab.state.held &&
      tab.guest && !tab.guest.isDestroyed() && tab.guest.session === tab.profile.session)
    return matches.length === 1 ? matches[0] : undefined
  }

  controlTabByLease(owner: WebContents, sessionId: string, lease: string) {
    const tab = this.tabs.get(lease)
    if (!tab || tab.owner !== owner || tab.state.scopeId !== sessionId || !tab.state.referenceView ||
        tab.profile.private || tab.closing || tab.state.held || !tab.guest || tab.guest.isDestroyed() ||
        tab.guest.session !== tab.profile.session) return undefined
    return tab
  }

  visibleControlTab(owner: WebContents, sessionId: string) {
    const matches = [...this.tabs.values()].filter(tab => tab.owner === owner && tab.state.scopeId === sessionId && tab.state.active)
    if (matches.length !== 1) return undefined
    const tab = matches[0]
    const window = this.window(tab)
    return !window.isDestroyed() && window.isVisible() && !window.isMinimized() &&
      this.controlTabByLease(owner, sessionId, tab.state.lease) === tab ? tab : undefined
  }

  /** 普通开页从挂载到主文档加载，使用真实资源事件结束等待。 */
  waitForOpenedTab(owner: WebContents, sessionId: string, tabId: string, signal: AbortSignal, timeoutMs: number, waitForLoad: boolean): Promise<Tab | undefined> {
    return new Promise(resolve => {
      let mounted: Tab | undefined
      const finish = (tab?: Tab) => {
        clearTimeout(timer)
        this.tabChanges.removeListener(tabId, changed)
        signal.removeEventListener('abort', aborted)
        resolve(tab)
      }
      const aborted = () => finish()
      const changed = () => {
        const tab = this.controlTab(owner, sessionId, tabId)
        if (mounted && tab !== mounted) { finish(); return }
        if (!tab) return
        mounted = tab
        if (tab.state.error || tab.state.crashed || tab.document > 0 && this.controlUrl(tab.guest!.getURL()) && (!waitForLoad || !tab.guest!.isLoadingMainFrame())) finish(tab)
      }
      const timer = setTimeout(() => finish(mounted), timeoutMs)
      this.tabChanges.on(tabId, changed)
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) aborted()
      else changed()
    })
  }

  referenceContext(owner: WebContents, lease: string, scopeId: string) {
    return this.controlContext(owner, lease, scopeId, { requireActive: true, requireFocused: true, requireIdle: true })
  }

  controlContext(owner: WebContents, lease: string, scopeId: string, options: { requireActive?: boolean; requireFocused?: boolean; requireIdle?: boolean; allowPrompts?: boolean } = {}) {
    const { requireActive = true, requireFocused = false, requireIdle = false, allowPrompts = true } = options
    const tab = this.tab(owner, lease)
    const guest = this.guest(tab)
    const window = this.window(tab)
    const document = tab.document
    const check = () => {
      if (this.tabs.get(lease) !== tab || tab.state.scopeId !== scopeId || tab.guest !== guest ||
          !tab.state.referenceView || tab.profile.private || tab.state.held || tab.closing || tab.document !== document ||
          (requireActive && !tab.state.active) || guest.isDestroyed() || window.isDestroyed() || !window.isVisible() ||
          (requireFocused && !window.isFocused()) || window.isMinimized() ||
          tab.state.crashed || tab.state.error || (requireIdle && guest.isLoadingMainFrame()) ||
          this.promptManager.hasAuthentication(tab) || (!allowPrompts && this.promptManager.pendingForTab(tab) !== undefined))
        throw new Error('此网页当前不可操作，请确认标签可见且未崩溃')
      const url = guest.getURL()
      if (!this.allowed(url) || !/^(?:https?|cogent-preview):\/\//i.test(url))
        throw new Error('此来源不支持网页操作')
    }
    check()
    return { tab, guest, window, check, operations: this.referenceOperations }
  }

  activePrompt(tab: Tab) { return this.promptManager.pendingForTab(tab) }
  replyActivePrompt(tab: Tab, decision: 'accept' | 'dismiss', promptText?: string) {
    return this.promptManager.answerForTab(tab, decision, promptText)
  }

  /** 按 Main 注入策略核验显式上传路径是否位于已授权文件/目录内。 */
  async authorizeUploadPaths(paths: readonly string[]): Promise<void> {
    if (!this.deps.authorizeUploadPaths) return
    await this.deps.authorizeUploadPaths(paths)
  }

  setViewport(owner: WebContents, lease: string, viewport: { width: number; height: number } | null): BrowserState {
    const tab = this.tab(owner, lease)
    this.referenceOperations.cancel(tab, '网页视口已变化，请重新选取')
    tab.state.viewport = viewport
    return this.publish(tab)
  }

  endReference(owner: WebContents, lease: string, key: string): void {
    const tab = this.tabs.get(lease)
    if (tab?.owner === owner) this.referenceOperations.end(tab, key)
  }

  draftPromotion(owner: WebContents, draftId: string) {
    const scope = 'draft:' + draftId
    return (sessionId: string) => {
      for (const tab of this.tabs.values()) {
        if (tab.owner !== owner || tab.state.scopeId !== scope) continue
        this.referenceOperations.cancel(tab, '草稿已转为正式会话')
        tab.state.scopeId = sessionId
        this.publish(tab)
      }
    }
  }
  private tab(owner: WebContents, lease: string): Tab {
    const tab = this.tabs.get(lease)
    if (!tab || tab.owner !== owner) throw new Error('网页标签已关闭或不属于当前窗口')
    return tab
  }
  private guest(tab: Tab): WebContents {
    if (!tab.guest || tab.guest.isDestroyed()) throw new Error('网页尚未就绪，请重试此标签')
    return tab.guest
  }
  private allowed(url: string): boolean { return allowedBrowserUrl(url, this.deps.getProtectedPorts(), this.preview.hosts) }
  private browserSettings(): BrowserSettings {
    if (this.settings instanceof Error) throw new Error(`浏览器站点策略读取失败，请修复 browser-settings.json 后重启：${this.settings.message}`)
    return this.settings
  }
  private requireUrl(url: string): void { if (!this.allowed(url)) throw new Error('此地址的协议或受保护端口不允许浏览') }
  private send(tab: Tab, event: BrowserEvent): void { if (!tab.owner.isDestroyed()) tab.owner.send(BROWSER_CHANNEL.event, event) }
  private publish(tab: Tab): BrowserState {
    const guest = tab.guest
    if (guest && !guest.isDestroyed()) {
      const url = guest.getURL()
      if (!(tab.closeAttempt !== undefined && url === 'about:blank')) {
        if (!url.startsWith('about:blank#')) tab.state.url = url === 'about:blank' || url.startsWith('cogent-preview:') ? '' : url
        tab.state.localFile = url.startsWith('cogent-preview:') ? tab.previewPath : undefined
        const title = guest.getTitle()
        tab.state.title = url.startsWith('about:blank') ? '浏览器' : title.replace(/cogent-preview:\/\/[a-f\d-]+/gi, '本地网页') || '浏览器'
      }
      tab.state.loading = guest.isLoading()
      tab.state.canGoBack = tab.restored ? tab.restored.index > 0 : guest.navigationHistory.canGoBack()
      tab.state.canGoForward = tab.restored ? tab.restored.index < tab.restored.entries.length - 1 : guest.navigationHistory.canGoForward()
      tab.state.zoom = guest.getZoomFactor()
    }
    const state = { ...tab.state }
    this.tabChanges.emit(state.tabId)
    this.send(tab, { type: 'state', scopeId: state.scopeId, tabId: state.tabId, state })
    return state
  }

  async navigate(owner: WebContents, lease: string, value: string): Promise<BrowserState> {
    const tab = this.tab(owner, lease)
    const search = { bing: 'https://www.bing.com/search?q=', google: 'https://www.google.com/search?q=', duckduckgo: 'https://duckduckgo.com/?q=' }[this.browserSettings().search()]
    const url = value.startsWith('cogent-preview:') ? value : browserAddress(value, search)
    this.requireUrl(url)
    tab.state.error = null
    tab.state.crashed = false
    tab.state.loading = true
    this.publish(tab)
    try { await this.guest(tab).loadURL(url) }
    catch (error) {
      if (!(error instanceof Error && error.message.includes('ERR_ABORTED'))) { tab.state.error = String(error).replace(/cogent-preview:\/\/[a-f\d-]+/gi, '本地网页'); this.publish(tab); throw new Error(tab.state.error) }
    }
    return this.publish(tab)
  }
  command(owner: WebContents, lease: string, command: 'back' | 'forward' | 'reload' | 'stop'): BrowserState {
    const tab = this.tab(owner, lease), guest = this.guest(tab)
    if (tab.restored && (command === 'back' || command === 'forward')) {
      const index = tab.restored.index + (command === 'back' ? -1 : 1)
      if (index >= 0 && index < tab.restored.entries.length) this.traverseRestored(tab, index)
      return this.publish(tab)
    }
    if (command === 'back' && guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack()
    if (command === 'forward' && guest.navigationHistory.canGoForward()) guest.navigationHistory.goForward()
    if (command === 'reload') { tab.state.error = null; if (tab.restored) tab.restored.pending = tab.restored.index; guest.reload() }
    if (command === 'stop') { if (tab.restored) tab.restored.pending = undefined; guest.stop() }
    return this.publish(tab)
  }
  visibility(owner: WebContents, lease: string, active: boolean): BrowserState {
    const tab = this.tab(owner, lease)
    if (tab.state.active !== active) {
      tab.visibilityRevision = (tab.visibilityRevision ?? 0) + 1
      if (!active) tab.control?.cancel('原网页已切到后台')
    }
    tab.state.active = active
    if (!active) this.referenceOperations.cancel(tab, '原网页已切到后台')
    if (!active && tab.guest && !tab.guest.isDestroyed() && tab.guest.isFocused() && !owner.isDestroyed()) owner.focus()
    return this.publish(tab)
  }
  find(owner: WebContents, lease: string, text: string, forward = true, findNext = false): void {
    const guest = this.guest(this.tab(owner, lease))
    if (text) guest.findInPage(text, { forward, findNext: !findNext })
    else guest.stopFindInPage('clearSelection')
  }
  zoom(owner: WebContents, lease: string, factor: number): BrowserState {
    const tab = this.tab(owner, lease)
    tab.control?.cancel('网页缩放已变化')
    this.referenceOperations.cancel(tab, '网页缩放已变化，请重新选取')
    this.guest(tab).setZoomFactor(factor)
    return this.publish(tab)
  }
  history(owner: WebContents, lease: string): { entries: BrowserHistoryEntry[]; index: number } { return this.historyController.history(owner, lease) }

  goTo(owner: WebContents, lease: string, index: number): BrowserState { return this.historyController.goTo(owner, lease, index) }

  preferences(owner: WebContents, lease: string, search?: 'bing' | 'google' | 'duckduckgo'): { search: 'bing' | 'google' | 'duckduckgo' } { this.tab(owner, lease); return { search: this.browserSettings().search(search) } }
  async restore(owner: WebContents, lease: string, entries: BrowserHistoryEntry[], index: number): Promise<BrowserState> { return this.historyController.restore(owner, lease, entries, index) }

  private traverseRestored(tab: Tab, index: number): void { return this.historyController.traverseRestored(tab, index) }

  private recordNavigation(tab: Tab, inPage: boolean): void { return this.historyController.recordNavigation(tab, inPage) }

  async localPreviewSource(owner: WebContents, lease: string, source: BrowserPreviewSource): Promise<BrowserState> {
    let url: string | undefined
    let tab: Tab | undefined
    let previousPath: string | undefined
    const request = Symbol('preview')
    try {
      tab = this.tab(owner, lease)
      previousPath = tab.previewPath
      tab.previewRequest = request
      url = await this.preview.authorizeSource(tab.state.lease, source, tab.profile.partition)
      if (this.tab(owner, lease) !== tab || tab.previewRequest !== request) throw new Error('网页预览请求已被替换')
      tab.previewPath = source.path
      await this.navigate(owner, lease, url)
      if (this.tab(owner, lease) !== tab || tab.previewRequest !== request) throw new Error('网页预览请求已被替换')
      if (!this.guest(tab).getURL().startsWith(`cogent-preview://${new URL(url).hostname}/`)) throw new Error('网页预览导航未完成或已取消')
      this.preview.commit(lease, url)
      // 被撤销的capability不能成为Back/Forward目标；只移除旧预览项，保留HTTP历史。
      const history = this.guest(tab).navigationHistory, entries = history.getAllEntries(), active = history.getActiveIndex()
      for (let index = entries.length - 1;index >= 0;index--) if (index !== active && entries[index].url.startsWith('cogent-preview:') && !this.allowed(entries[index].url)) history.removeEntryAtIndex(index)
      return this.publish(tab)
    } catch (error) {
      if (tab !== undefined && this.tabs.get(lease) === tab && tab.previewRequest === request) { tab.previewPath = previousPath; this.publish(tab) }
      if (url) this.preview.revokeUrl(url)
      else await source.release()
      throw error
    }
  }
  async saveScreenshotPng(owner: WebContents, lease: string, png: Buffer): Promise<BrowserScreenshot> {
    this.tab(owner, lease)
    const now = new Date()
    const pad = (value: number, width = 2) => String(value).padStart(width, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const id = randomUUID()
    const name = `cogent-browser-${stamp}-${id.slice(0, 6)}.png`
    let directory: string
    try { directory = join(app.getPath('pictures'), 'Cogent') }
    catch { directory = join(app.getPath('userData'), 'browser-screenshots') }
    await mkdir(directory, { recursive: true })
    const filePath = join(directory, name)
    await writeFile(filePath, png, { flag: 'wx' })
    const owned = [...this.screenshots.entries()].filter(([, value]) => value.lease === lease)
    while (owned.length >= 50) {
      const oldest = owned.shift()
      if (oldest !== undefined) this.screenshots.delete(oldest[0])
    }
    this.screenshots.set(id, { lease, path: filePath })
    return { id, path: filePath, name, base64: png.toString('base64') }
  }

  async screenshot(owner: WebContents, lease: string): Promise<BrowserScreenshot> {
    const tab = this.tab(owner, lease)
    const guest = this.guest(tab)
    const window = this.window(tab)
    if (guest.isDestroyed() || window.isDestroyed() || !window.isVisible() || window.isMinimized() || tab.state.crashed)
      throw new Error('网页画面不可用，请确认窗口可见后重试')
    const png = await captureFullPagePng(guest, AbortSignal.timeout(5000))
    return this.saveScreenshotPng(owner, lease, png)
  }

  screenshotReveal(owner: WebContents, lease: string, id: string): void {
    this.tab(owner, lease)
    const record = this.screenshots.get(id)
    if (!record || record.lease !== lease) throw new Error('截图记录已失效，请重新截图')
    shell.showItemInFolder(record.path)
  }

  async external(owner: WebContents, lease: string): Promise<void> {
    const url = this.tab(owner, lease).state.url
    if (!/^https?:/i.test(url)) throw new Error('此页面不能通过网络地址交给系统浏览器')
    this.requireUrl(url)
    const compatible = edgeExternalUrl(url)
    // 只兼容实测会丢弃此地址的 Windows Edge；其他默认浏览器仍收到原 URL，也不为普通地址查询系统关联。
    const target = process.platform === 'win32' && compatible !== url && app.getApplicationNameForProtocol(url) === 'Microsoft Edge' ? compatible : url
    await shell.openExternal(target)
  }

  private pushDiagnostic(tab: Tab, entry: Omit<import('./state').ControlDiagnostic, 'at' | 'document'>): void {
    if (tab.profile.private) return
    const events = tab.controlDiagnostics ??= []
    if (events.length >= 128) events.shift()
    events.push({ ...entry, at: Date.now(), document: tab.document })
  }

  private recordNetworkDiagnostic(guestId: number, entry: { type: string; url: string; status?: number; method?: string; message?: string; durationMs?: number; redirected?: boolean; resourceType?: string }): void {
    const tab = [...this.tabs.values()].find(item => item.guest?.id === guestId)
    if (!tab) return
    let cleanUrl = ''
    try {
      const parsed = new URL(entry.url)
      if (!/^https?:$/u.test(parsed.protocol)) return
      cleanUrl = parsed.origin + parsed.pathname.slice(0, 120)
    } catch { return }
    this.pushDiagnostic(tab, {
      type: entry.type, level: 'network', url: cleanUrl,
      status: entry.status, method: entry.method?.slice(0, 16), message: entry.message?.slice(0, 120),
      durationMs: entry.durationMs, redirected: entry.redirected, resourceType: entry.resourceType?.slice(0, 24)
    })
  }

  private bind(tab: Tab, guest: WebContents): void {
    const guestId = guest.id
    this.documents.set(guestId, 0)
    guest.on('console-message', details => {
      if (details.level === 'error' || details.level === 'warning') {
        const type = details.level === 'warning'
          ? 'ConsoleWarning'
          : /\b(TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError)\b/u.exec(details.message)?.[1] ?? 'ConsoleError'
        const sanitized = details.message.replace(/(?:Bearer\s+|[?&](?:token|secret|key|password|sig|signature|auth)=)\S+/giu, '[已隐藏]').slice(0, 200)
        this.pushDiagnostic(tab, { type, level: details.level, message: sanitized, line: details.lineNumber > 0 ? details.lineNumber : undefined })
      }
    })
    guest.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace && tab.control && !tab.control.busy && !tab.control.navigating) tab.control.cancel('网页正在导航')
      this.referenceOperations.cancel(tab, '网页正在导航，请重新选取')
      if (!inPlace) this.cancelPrompts(tab)
      if (mainFrame && !inPlace) {
        tab.controlDiagnostics = undefined
        tab.document = this.advanceDocument(tab.profile, guestId)
        tab.state.error = null
        tab.state.favicon = null
      }
    })
    const update = () => { this.publish(tab) }
    guest.on('did-navigate', () => { this.recordNavigation(tab, false); update() })
    guest.on('did-navigate-in-page', (_event, _url, mainFrame) => { if (mainFrame) this.recordNavigation(tab, true); update() })
    guest.on('did-start-loading', update)
    guest.on('did-stop-loading', update)
    guest.on('page-title-updated', () => { if (tab.restored && !(tab.closeAttempt !== undefined && guest.getURL() === 'about:blank')) tab.restored.entries[tab.restored.index].title = guest.getTitle(); update() })
    guest.on('did-fail-load', (_event, code, message, _url, mainFrame) => {
      if (code !== -3) this.pushDiagnostic(tab, { type: 'LoadError ' + code, level: 'error', message: message.slice(0, 160) })
      if (mainFrame && code !== -3) { tab.state.error = `${message}（${code}）`; tab.state.loading = false; this.publish(tab) }
    })
    guest.on('page-favicon-updated', (_event, urls) => { void this.favicon(tab, urls[0]) })
    guest.on('will-frame-navigate', event => {
      if (!this.allowed(event.url)) event.preventDefault()
    })
    guest.on('will-redirect', (event, url) => {
      if (!this.allowed(url)) event.preventDefault()
    })
    guest.on('will-attach-webview', event => event.preventDefault())
    guest.on('will-prevent-unload', event => {
      tab.control?.cancel('等待卸载确认')
      // Electron 的 will-prevent-unload 为同步事件契约，必须保留 showMessageBoxSync。
      const win = this.instance ? this.instance.getContainer(tab.owner) : BrowserWindow.fromWebContents(tab.owner)
      const options: Electron.MessageBoxSyncOptions = { type: 'question', title: '离开网页', message: '此网页可能有未保存的内容，仍然离开？', buttons: ['离开', '留在此页'], defaultId: 1, cancelId: 1 }
      const leave = (win ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options)) === 0
      if (leave) event.preventDefault()
      else if (tab.closeAttempt !== undefined) tab.closeAttempt.canceled = true
    })
    guest.on('render-process-gone', (_event, details) => {
      tab.control?.stop()
      this.referenceOperations.cancel(tab, '网页进程已停止')
      tab.document = this.advanceDocument(tab.profile, guestId)
      tab.state.crashed = true
      tab.state.error = `网页进程已停止（${details.reason}）`
      tab.state.loading = false
      this.cancelPrompts(tab)
      this.publish(tab)
    })
    guest.once('destroyed', () => {
      this.forgetDocument(tab.profile, guestId)
      tab.closeResult?.({ closed: true, keepMounted: false })
      this.finish(tab)
    })
    guest.on('focus', () => { if (!tab.state.active && !tab.owner.isDestroyed()) tab.owner.focus() })
    guest.on('found-in-page', (_event, result) => this.send(tab, { type: 'find', lease: tab.state.lease, scopeId: tab.state.scopeId, tabId: tab.state.tabId, matches: result.matches, active: result.activeMatchOrdinal }))
    guest.on('before-mouse-event', (_event, mouse) => {
      if (this.referenceOperations.ownsInput(tab)) return
      if (!tab.state.active || !tab.control?.busy) return
      if (mouse.type === 'mouseDown' && (tab.control.agentInputUntil ?? 0) < Date.now()) {
        // 无遮罩接管：绝不 preventDefault，让用户首击正常生效，同时更新可见代次并中断当前 Agent 批次。
        tab.visibilityRevision = (tab.visibilityRevision ?? 0) + 1
        tab.control.cancel('用户接管网页，已停止当前操作')
      }
    })
    guest.on('input-event', (_event, input) => {
      if (this.referenceOperations.ownsInput(tab)) return
      if (!tab.state.active || !tab.control?.busy) return
      if ((input.type === 'mouseWheel' || input.type === 'gestureScrollBegin') && (tab.control.agentInputUntil ?? 0) < Date.now()) {
        tab.visibilityRevision = (tab.visibilityRevision ?? 0) + 1
        tab.control.cancel('用户滚动接管网页，已停止当前操作')
      }
    })
    guest.on('before-input-event', (event, input) => inDesktopInstance(this.instance, () => {
      if (this.referenceOperations.ownsInput(tab)) return
      if (input.type !== 'keyDown' || !tab.state.active) return
      const shortcutEvent = { key: input.key, ctrlKey: input.control, metaKey: input.meta, shiftKey: input.shift, altKey: input.alt }
      // 只有可能命中浏览器快捷键的按键才读 settings.json（普通打字不反复读盘）
      const shortcutCandidate = input.control || input.meta || input.alt || /^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(input.key)
      const overrides = shortcutCandidate ? readSettingsFile().shortcuts : undefined
      const command = matchesShortcut('workspace.reopenTab', shortcutEvent, overrides) ? 'reopen'
        : matchesShortcut('workspace.newTab', shortcutEvent, overrides) ? 'new'
        : matchesShortcut('workspace.closeTab', shortcutEvent, overrides) ? 'close'
        : matchesShortcut('browser.address', shortcutEvent, overrides) ? 'address'
        : matchesShortcut('browser.find', shortcutEvent, overrides) ? 'find'
        : matchesShortcut('workspace.previousTab', shortcutEvent, overrides) ? 'previous'
        : matchesShortcut('workspace.nextTab', shortcutEvent, overrides) ? 'next'
        : undefined
      if (command) { tab.control?.cancel('用户快捷键'); event.preventDefault(); tab.owner.focus(); this.send(tab, { type: 'shortcut', lease: tab.state.lease, scopeId: tab.state.scopeId, tabId: tab.state.tabId, command }) }
      else if (matchesShortcut('browser.reload', shortcutEvent, overrides)) { tab.control?.cancel('用户刷新'); event.preventDefault(); this.command(tab.owner, tab.state.lease, 'reload') }
      else if (matchesShortcut('browser.back', shortcutEvent, overrides) || matchesShortcut('browser.forward', shortcutEvent, overrides)) {
        tab.control?.cancel('用户导航'); event.preventDefault()
        this.command(tab.owner, tab.state.lease, matchesShortcut('browser.back', shortcutEvent, overrides) ? 'back' : 'forward')
      }
      else if (matchesShortcut('browser.zoomReset', shortcutEvent, overrides) || matchesShortcut('browser.zoomIn', shortcutEvent, overrides) || matchesShortcut('browser.zoomOut', shortcutEvent, overrides)) {
        tab.control?.cancel('用户缩放'); event.preventDefault()
        const zoomReset = matchesShortcut('browser.zoomReset', shortcutEvent, overrides)
        const zoom = zoomReset ? 1 : guest.getZoomFactor() + (matchesShortcut('browser.zoomOut', shortcutEvent, overrides) ? -0.1 : 0.1)
        this.zoom(tab.owner, tab.state.lease, zoomReset ? zoom : Math.max(0.25, Math.min(5, zoom)))
      }
      else if (tab.control?.busy && (tab.control.agentInputUntil ?? 0) < Date.now()) {
        tab.visibilityRevision = (tab.visibilityRevision ?? 0) + 1
        tab.control.cancel('用户键盘输入接管网页，已停止当前操作')
      }
    }))
    this.installPopupSafety(tab, guest)
    guest.on('context-menu', (_event, params) => {
      if (this.referenceOperations.ownsInput(tab)) return
      const items: Electron.MenuItemConstructorOptions[] = []
      if (params.linkURL && this.allowed(params.linkURL)) items.push({ label: '在新标签页打开链接', click: () => this.open(tab, params.linkURL, false) }, { label: '复制链接地址', click: () => clipboard.writeText(params.linkURL) })
      if (params.isEditable) items.push({ role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' })
      else if (params.selectionText) items.push({ role: 'copy', label: '复制' })
      if (params.srcURL && this.allowed(params.srcURL)) items.push({ label: '下载图片或媒体', click: () => guest.downloadURL(params.srcURL) })
      if (items.length) Menu.buildFromTemplate(items).popup({ window: this.window(tab) })
    })
  }
  private installPopupSafety(tab: Tab, guest: WebContents): void {
    guest.on('login', (event, details, auth, callback) => {
      event.preventDefault()
      const origin = this.origin(details.url)
      if (!tab.state.active || !origin) { callback(); return }
      const message = `${auth.isProxy ? '代理服务器' : '网站'}：${auth.host}:${auth.port}\n页面：${origin}\n验证区域：${auth.realm}`
      this.ask(tab, guest, 'authentication', message, '', value => {
        if (value === null) { callback(); return }
        let input: unknown
        try { input = JSON.parse(value) as unknown } catch { callback(); return }
        if (typeof input !== 'object' || input === null || !('username' in input) || !('password' in input) || typeof input.username !== 'string' || typeof input.password !== 'string' || input.username.length > 4096 || input.password.length > 16384) { callback(); return }
        callback(input.username, input.password)
      }, `${origin}|${auth.isProxy}|${auth.host}|${auth.port}|${auth.realm}`)
    })
    guest.on('certificate-error', (event, value, error, certificate, callback, isMainFrame) => {
      let url: URL
      try { url = new URL(value) } catch { callback(false); return }
      const local = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || /^127\./.test(url.hostname) || url.hostname === '[::1]'
      if (!isMainFrame || !local || !tab.state.active) { callback(false); return }
      event.preventDefault()
      const key = `${url.origin}|${createHash('sha256').update(certificate.data).digest('hex')}`
      if (tab.profile.certificates.has(key)) { callback(true); return }
      const document = this.documents.get(guest.id)
      void inDesktopInstance(this.instance, () => showMessageBox(this.window(tab), { type: 'warning', title: '本地开发站点证书', message: `${url.origin}\n${error}\n仅对此地址和当前证书继续？`, buttons: ['继续访问', '取消'], defaultId: 1, cancelId: 1 })).then(result => {
        const allow = result.response === 0 && this.documents.get(guest.id) === document && !guest.isDestroyed()
        if (allow) tab.profile.certificates.add(key)
        callback(allow)
      }).catch(() => callback(false))
    })
    guest.setWindowOpenHandler(details => {
      if (!tab.state.active) return { action: 'deny' }
      if (tab.popups.size >= 8) return { action: 'deny' }
      if (details.url !== 'about:blank' && !this.allowed(details.url)) return { action: 'deny' }
      if (details.disposition === 'foreground-tab' || details.disposition === 'background-tab') {
        if (!details.postBody && !details.frameName && details.url !== 'about:blank') {
          const id = randomUUID()
          const background = details.disposition === 'background-tab'
          if (tab.controlEffects?.source === guest) tab.controlEffects.publish({ kind: 'tab', tabId: id, disposition: background ? 'background' : 'foreground' })
          this.open(tab, details.url, background, id)
          return { action: 'deny' }
        }
      }
      // JS window proxy/opener/POST 必须由 Chromium 创建真实子窗口，不能 deny 后只重开 URL。
      return { action: 'allow', overrideBrowserWindowOptions: { parent: this.window(tab), autoHideMenuBar: true, width: 720, height: 720, webPreferences: { session: tab.profile.session, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, safeDialogs: true, webSecurity: true, allowRunningInsecureContent: false, navigateOnDragDrop: false, preload: join(import.meta.dirname, '../preload/browser-dialog.cjs') } } }
    })
    guest.on('did-create-window', popup => {
      if (tab.controlEffects?.source === guest) tab.controlEffects.publish({ kind: 'popup' })
      tab.popups.add(popup)
      this.instance?.trackChild(popup, tab.owner)
      const contents = popup.webContents
      const contentsId = contents.id
      this.documents.set(contentsId, 0)
      const retireDocument = (): void => { this.advanceDocument(tab.profile, contentsId); this.cancelPrompts(tab) }
      contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) retireDocument() })
      contents.on('render-process-gone', retireDocument)
      contents.on('will-frame-navigate', event => { if (!this.allowed(event.url)) event.preventDefault() })
      contents.on('will-redirect', (event, url) => { if (!this.allowed(url)) event.preventDefault() })
      this.installPopupSafety(tab, contents)
      contents.on('will-attach-webview', event => event.preventDefault())
      popup.once('closed', () => { this.forgetDocument(tab.profile, contentsId); tab.popups.delete(popup) })
    })
  }
  private window(tab: Tab): BrowserWindow { const win = this.instance ? this.instance.getContainer(tab.owner) : BrowserWindow.fromWebContents(tab.owner); if (!win) throw new Error('浏览器所属窗口已关闭'); return win }
  private open(tab: Tab, url: string, background: boolean, newTabId = randomUUID()): void {
    if (!this.allowed(url)) return
    this.send(tab, { type: 'open', scopeId: tab.state.scopeId, tabId: tab.state.tabId, newTabId, url, background, ...(tab.state.privateGroupId !== undefined && { privateGroupId: tab.state.privateGroupId }) })
  }
  private async favicon(tab: Tab, value: string | undefined): Promise<void> {
    if (!value || !this.allowed(value)) return
    // 本地网页预览的 CSP 禁外联；页面里的 <link rel="icon"> 会由 Chromium 触发主进程 fetch，必须在这里截断。
    if (tab.state.localFile !== undefined || tab.guest?.getURL().startsWith('cogent-preview:')) return
    const generation = tab.document
    try {
      const response = await tab.profile.session.fetch(value, { signal: AbortSignal.any([AbortSignal.timeout(5000), tab.profile.lifetime.signal]) })
      const mime = response.headers.get('content-type') ?? ''
      if (!/^image\/(?:png|jpeg|gif|webp|x-icon|vnd.microsoft.icon)(?:;|$)/i.test(mime) || Number(response.headers.get('content-length')) > 262144) return
      const reader = response.body?.getReader()
      if (!reader) return
      const parts: Uint8Array[] = []; let size = 0
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        const chunk: unknown = part.value
        if (!(chunk instanceof Uint8Array)) throw new Error('网页图标响应不是字节流')
        size += chunk.length
        if (size > 262144) { await reader.cancel(); return }
        parts.push(chunk)
      }
      if (tab.document === generation && this.tabs.has(tab.state.lease)) { tab.state.favicon = `data:${mime.split(';')[0]};base64,${Buffer.concat(parts).toString('base64')}`; this.publish(tab) }
    } catch { /* 外站图标不是页面加载成功的前提；失败保留类型图标。 */ }
  }
  private profile(id: string): Profile { return this.profileManager.profile(id) }

  private origin(value: string): string | null { return this.profileManager.origin(value) }


  private ownerForGuest(guest: WebContents): Tab | undefined { return [...this.tabs.values()].find(tab => tab.guest === guest || [...tab.popups].some(popup => !popup.isDestroyed() && popup.webContents === guest)) }
  /** 全局同步消息先按 guest 归属分派，外来实例不得答复并覆盖真正 owner 的结果。 */
  ownsGuest(contents: WebContents): boolean { return !this.disposed && this.ownerForGuest(contents) !== undefined }
  permissions(owner: WebContents, lease: string): BrowserSitePermission[] { return this.profileManager.permissions(owner, lease) }

  permission(owner: WebContents, lease: string, value: BrowserSitePermission): void { return this.profileManager.permission(owner, lease, value) }

  async clearData(owner: WebContents, lease: string, all: boolean): Promise<void> { return this.profileManager.clearData(owner, lease, all) }

  private trackDownload(profile: Profile, item: DownloadItem, guest: WebContents): void { return this.downloadManager.trackDownload(profile, item, guest) }

  private activeDownloads(tab: Tab): Download[] { return this.downloadManager.activeDownloads(tab) }

  listDownloads(owner: WebContents, lease: string): BrowserDownload[] { return this.downloadManager.listDownloads(owner, lease) }

  async download(owner: WebContents, lease: string, id: string, action: 'cancel' | 'pause' | 'resume' | 'open' | 'reveal'): Promise<void> { return this.downloadManager.download(owner, lease, id, action) }


  close(owner: WebContents, lease: string): Promise<BrowserCloseResult> {
    const tab = this.tab(owner, lease)
    if (tab.closing) return tab.closing
    const operation = this.closeTab(tab)
    tab.closing = operation
    void operation.finally(() => { if (tab.closing === operation) tab.closing = undefined }).catch(() => { })
    return operation
  }
  private async closeTab(tab: Tab): Promise<BrowserCloseResult> {
    tab.control?.cancel('网页正在关闭')
    this.referenceOperations.cancel(tab, '网页正在关闭')
    const downloads = this.activeDownloads(tab)
    if (downloads.length) {
      const document = tab.document
      const { response: choice } = await showMessageBox(this.window(tab), { type: 'question', title: '关闭下载中的标签', message: '未保存的网页内容将关闭，是否继续下载？', buttons: ['关闭标签并继续下载', '取消下载并关闭', '返回网页'], defaultId: 2, cancelId: 2 })
      if (!this.tabs.has(tab.state.lease) || tab.document !== document) return { closed: false, keepMounted: false }
      if (choice === 2) return Promise.resolve({ closed: false, keepMounted: false })
      if (choice === 0) { tab.state.held = true; tab.state.active = false; this.guest(tab).setAudioMuted(true); this.publish(tab); return Promise.resolve({ closed: true, keepMounted: true }) }
      for (const download of downloads) download.item.cancel()
    }
    if (!tab.guest || tab.guest.isDestroyed()) { this.finish(tab); return Promise.resolve({ closed: true, keepMounted: false }) }
    const guest = this.guest(tab), previousUrl = guest.getURL(), attempt = { canceled: false }
    tab.closeAttempt = attempt
    const operation = (async (): Promise<BrowserCloseResult> => {
      // Electron40的webview.close桥会忽略beforeunload取消；公开导航API走Chromium
      // 自身的取消路径。等about:blank提交后才强制销毁，取消必须先等ERR_ABORTED。
      try { await guest.loadURL('about:blank') }
      catch (error) {
        if (guest.isDestroyed()) return { closed: true, keepMounted: false }
        if (attempt.canceled && guest.getURL() === previousUrl) return { closed: false, keepMounted: false }
        throw error
      }
      if (guest.isDestroyed()) return { closed: true, keepMounted: false }
      if (attempt.canceled || guest.getURL() !== 'about:blank') throw new Error('网页未完成关闭确认，原标签保留')
      return await new Promise<BrowserCloseResult>(resolve => { tab.closeResult = resolve; guest.close({ waitForBeforeUnload: false }) })
    })()
    try { return await operation } finally { if (tab.closeAttempt === attempt) tab.closeAttempt = undefined }
  }
  release(owner: WebContents, lease: string): void {
    const tab = this.tabs.get(lease)
    if (!tab) return
    if (tab.owner !== owner) throw new Error('网页标签不属于当前窗口')
    if (!tab.state.held) this.destroy(tab)
  }
  private cancelPrompts(tab: Tab): void { return this.promptManager.cancelPrompts(tab) }

  prompt(event: IpcMainEvent, message: string, defaultValue: string, kind: 'prompt' | 'alert' | 'confirm' = 'prompt'): void {
    const tab = this.ownerForGuest(event.sender)
    if (tab && event.senderFrame === event.sender.mainFrame) {
      this.referenceOperations.cancel(tab, '网页需要响应对话框')
    }
    this.promptManager.prompt(event, message, defaultValue, kind)
  }

  private ask(tab: Tab, sender: WebContents, kind: 'prompt' | 'alert' | 'confirm' | 'authentication', message: string, defaultValue: string, reply: (value: string | null) => void, key?: string): void {
    if (kind === 'authentication') tab.control?.cancel('需要身份验证')
    this.referenceOperations.cancel(tab, '网页需要响应对话框')
    this.promptManager.ask(tab, sender, kind, message, defaultValue, reply, key)
  }

  promptReply(owner: WebContents, lease: string, requestId: string, value: string | null): void { return this.promptManager.promptReply(owner, lease, requestId, value) }

  private destroy(tab: Tab): void {
    this.cancelPrompts(tab)
    if (!this.disposed) for (const item of this.activeDownloads(tab)) item.item.cancel()
    for (const popup of tab.popups) if (!popup.isDestroyed()) popup.destroy()
    if (tab.guest && !tab.guest.isDestroyed()) tab.guest.close({ waitForBeforeUnload: false })
    this.finish(tab)
  }
  private advanceDocument(profile: Profile, guestId: number): number { return this.profileManager.advanceDocument(profile, guestId) }

  private forgetDocument(profile: Profile, guestId: number): void { return this.profileManager.forgetDocument(profile, guestId) }

  private finish(tab: Tab): void {
    tab.control?.stop()
    if (tab.closeResult !== undefined) {
      const resolveClose = tab.closeResult
      tab.closeResult = undefined
      resolveClose({ closed: true, keepMounted: false })
    }
    if (!this.tabs.delete(tab.state.lease)) return
    this.tabChanges.emit(tab.state.tabId)
    this.referenceOperations.cancel(tab)
    for (const [id, record] of this.screenshots) if (record.lease === tab.state.lease) this.screenshots.delete(id)
    this.cancelPrompts(tab)
    if (tab.guest && !tab.guest.isDestroyed()) this.forgetDocument(tab.profile, tab.guest.id)
    for (const popup of tab.popups) if (!popup.isDestroyed()) popup.destroy()
    this.preview.revoke(tab.state.lease)
    for (const release of tab.cleanup) release()
    this.send(tab, { type: 'released', scopeId: tab.state.scopeId, tabId: tab.state.tabId, lease: tab.state.lease })
    if (!this.disposed && tab.profile.private && ![...this.tabs.values()].some(peer => peer.profile === tab.profile)) {
      for (const [id, download] of this.downloads) if (download.profile === tab.profile) this.downloads.delete(id)
      void this.profileManager.release(tab.profile).catch(error => console.error('临时浏览数据清理失败', error))
    }
  }
}

let runtime: BrowserTabRuntime | undefined
const instanceRuntimes = new WeakMap<DesktopInstance, BrowserTabRuntime>()
export function installBrowserRuntime(deps: BrowserRuntimeDeps): BrowserTabRuntime {
  const created = new BrowserTabRuntime(deps)
  const instance = desktopInstance()
  if (instance) { instanceRuntimes.set(instance, created); instanceDisposer(() => { instanceRuntimes.delete(instance) }) }
  else runtime = created
  return created
}
export function configureBrowserAttachment(owner: WebContents, preferences: WebPreferences, params: Record<string, string>): boolean | undefined { const instance = desktopInstance(); return (instance ? instanceRuntimes.get(instance) : runtime)?.configureAttachment(owner, preferences, params) }
export function currentBrowserRuntime() {
  const instance = desktopInstance()
  return instance ? instanceRuntimes.get(instance) : runtime
}
export function browserDraftPromotion(owner: WebContents, draftId: string): ((sessionId: string) => void) | undefined {
  const instance = desktopInstance()
  return (instance ? instanceRuntimes.get(instance) : runtime)?.draftPromotion(owner, draftId)
}

export type { BrowserRuntimeDeps } from "./state"
