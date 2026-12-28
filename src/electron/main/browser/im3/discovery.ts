/** IM3 业务页发现、账号代次隔离、原页无损展示与轻量写动作互斥（不依赖 Cogent 聊天窗口或 IM3 宿主改动）。 */
import { randomBytes } from 'node:crypto'
import { app, BrowserWindow, webContents, type WebContents } from 'electron'
import {
  WORKSPACE_PAGE_LIMIT, workspaceJsonBytes,
  type WorkspaceIm3Container, type WorkspaceStatus, type WorkspaceStatusPage, type WorkspaceStatusTab
} from '../../../../protocol'
import { isIm3MainShellUrl, stripUrlSensitiveQuery } from '../../../../shared/browser'
import { safeLabel } from '../control/observe'

const ACCOUNT_OWNERS_KEY = '__cogentIm3AccountOwners'

function accountOwnersMap(): WeakMap<WebContents, string> {
  const g = globalThis as Record<string, unknown>
  if (!(g[ACCOUNT_OWNERS_KEY] instanceof WeakMap)) {
    g[ACCOUNT_OWNERS_KEY] = new WeakMap<WebContents, string>()
  }
  return g[ACCOUNT_OWNERS_KEY] as WeakMap<WebContents, string>
}

export interface Im3PageEntry {
  page: string
  wc: WebContents
  id: string
  wcId: number
  container: WorkspaceIm3Container
  document: number
  lastActiveAt: number
  hasNativeBridge: true
}

export interface Im3ExternalOpenEvent {
  url: string
  sourceWcId: number | null
  kind: string
  timestamp: number
}

export interface Im3RegistryOptions {
  accountScope: string
  signal: AbortSignal
  isExcluded?: (wc: WebContents) => boolean
  rendererUrl?: string
  /** 可选宿主观测口（im3-plugin 新版注入）：主进程唤起系统外部浏览器时触发。旧宿主缺省时静默降级。 */
  observeExternalOpen?: (listener: (event: Im3ExternalOpenEvent) => void) => () => void
}

const HIDDEN_SHELL_SUBSTRINGS = [
  '/react-screenshots/dist/electron.html',
  '/app/main/message.html',
  '/app/main/shell-overlay.html',
  '/app/main/tabs-window.html',
  '/app/login/index.html',
  '/plugins/cogent/'
]

function normalizedFileOrUrl(rawUrl: string): string {
  return rawUrl.replace(/\\/g, '/').toLowerCase()
}

function isExcludedUrl(rawUrl: string, rendererUrl?: string): boolean {
  if (!rawUrl || rawUrl === 'about:blank') return true
  if (rendererUrl && rawUrl.startsWith(rendererUrl.split('#')[0])) return true
  const lower = normalizedFileOrUrl(rawUrl)
  if (HIDDEN_SHELL_SUBSTRINGS.some(part => lower.includes(part.toLowerCase()))) return true
  return !/^(?:https?|file):\/\//i.test(rawUrl)
}

function classifyContainer(wc: WebContents): WorkspaceIm3Container {
  if (isIm3MainShellUrl(wc.getURL())) return 'main'
  const host = wc.hostWebContents
  if (!host || host.isDestroyed()) {
    return wc.getType() === 'window' ? 'dialog' : 'main'
  }
  const hostUrl = normalizedFileOrUrl(host.getURL())
  if (hostUrl.includes('/app/main/shell-overlay.html')) return 'popup'
  if (hostUrl.includes('/app/main/tabs-window.html')) return 'tabs-window'
  return 'main'
}

export class Im3PageRegistry {
  private readonly byWc = new Map<WebContents, Im3PageEntry>()
  private readonly byPage = new Map<string, Im3PageEntry>()
  private readonly observed = new WeakSet<WebContents>()
  private readonly owners = accountOwnersMap()
  private readonly cleanups = new Set<() => void>()
  private revision = 1
  private activeWriter?: string
  private activeWritePage?: string
  private lastVisiblePage?: string
  private disposed = false
  private initialized = false
  private readonly pageCreatedListeners = new Set<(entry: Im3PageEntry) => void>()
  private readonly pageDestroyedListeners = new Set<(page: string) => void>()
  private readonly frameHintListeners = new Set<(entry: Im3PageEntry) => void>()
  private readonly externalOpenListeners = new Set<(event: Im3ExternalOpenEvent) => void>()

  constructor(private readonly options: Im3RegistryOptions) {
    // 对齐 IM3 platform.js:113-114 顺序：先挂监听，再 getAllWebContents() 补扫。
    const onCreated = (_event: Electron.Event, wc: WebContents) => { this.track(wc) }
    app.on('web-contents-created', onCreated)
    this.cleanups.add(() => app.removeListener('web-contents-created', onCreated))
    if (options.observeExternalOpen) {
      const stopExternal = options.observeExternalOpen((event) => {
        if (this.disposed) return
        for (const listener of [...this.externalOpenListeners]) {
          try { listener(event) } catch { /* 观测订阅异常不影响主流程 */ }
        }
      })
      this.cleanups.add(stopExternal)
    }
    for (const wc of webContents.getAllWebContents()) this.track(wc)
    this.initialized = true
    const onAbort = () => this.dispose()
    options.signal.addEventListener('abort', onAbort, { once: true })
    this.cleanups.add(() => options.signal.removeEventListener('abort', onAbort))
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private bump(): void {
    this.revision++
  }

  private isBusinessPage(wc: WebContents): boolean {
    if (this.disposed || wc.isDestroyed()) return false
    if (String(wc.getType()) === 'devtools') return false
    if (this.options.isExcluded?.(wc)) return false
    const url = wc.getURL()
    if (isExcludedUrl(url, this.options.rendererUrl)) return false
    // 防止原地 changeUserInfo 切号复用主窗时，新账号误收编旧账号遗留的业务 guest；IM3 主窗本身由各账号共享。
    if (!isIm3MainShellUrl(url)) {
      const owner = this.owners.get(wc)
      if (owner !== undefined && owner !== this.options.accountScope) return false
    }
    return true
  }

  private ensureEntry(wc: WebContents): Im3PageEntry | undefined {
    if (!this.isBusinessPage(wc)) {
      const existing = this.byWc.get(wc)
      if (existing) {
        this.byWc.delete(wc)
        this.byPage.delete(existing.page)
        this.bump()
      }
      return undefined
    }
    if (!isIm3MainShellUrl(wc.getURL()) && !this.owners.has(wc)) {
      this.owners.set(wc, this.options.accountScope)
    }
    let entry = this.byWc.get(wc)
    const nextContainer = classifyContainer(wc)
    if (!entry) {
      entry = {
        page: 'page:' + randomBytes(6).toString('hex'),
        wc,
        id: `im3-${wc.id}`,
        wcId: wc.id,
        container: nextContainer,
        document: 1,
        lastActiveAt: 0,
        hasNativeBridge: true
      }
      this.byWc.set(wc, entry)
      this.byPage.set(entry.page, entry)
      this.bump()
      if (this.initialized) {
        for (const listener of [...this.pageCreatedListeners]) {
          try { listener(entry) } catch { /* 观测订阅异常不影响主流程 */ }
        }
      }
    } else if (entry.container !== nextContainer) {
      entry.container = nextContainer
      this.bump()
    }
    return entry
  }

  private track(wc: WebContents): void {
    if (this.disposed || wc.isDestroyed() || this.observed.has(wc)) return
    this.observed.add(wc)

    // 先检查是否属于其他账号遗留的业务页：此时绝不能覆盖其原 owner。
    const initialUrl = wc.getURL()
    if (String(wc.getType()) !== 'devtools' && !this.options.isExcluded?.(wc) && !isExcludedUrl(initialUrl, this.options.rendererUrl)) {
      this.ensureEntry(wc)
    }

    const onAttach = (_event: Electron.Event, guest: WebContents) => { this.track(guest) }
    const onNavigate = () => {
      const entry = this.ensureEntry(wc)
      if (entry) {
        entry.document++
        this.bump()
      }
    }
    const onInPage = () => {
      const entry = this.ensureEntry(wc)
      if (entry) {
        entry.document++
        this.bump()
      }
    }
    const onTitle = () => {
      if (this.ensureEntry(wc)) this.bump()
    }
    const onFocus = () => {
      const entry = this.ensureEntry(wc)
      if (entry) {
        entry.lastActiveAt = Date.now()
        this.lastVisiblePage = entry.page
        this.bump()
      }
    }
    const cleanupWc = () => {
      if (wc.isDestroyed()) return
      wc.removeListener('did-attach-webview', onAttach)
      wc.removeListener('did-navigate', onNavigate)
      wc.removeListener('did-navigate-in-page', onInPage)
      wc.removeListener('page-title-updated', onTitle)
      wc.removeListener('focus', onFocus)
      wc.removeListener('destroyed', onDestroyed)
    }
    const onDestroyed = () => {
      // 及时移除已销毁 WebContents 的清理闭包，防止长生命周期下持有闭包引用。
      this.cleanups.delete(cleanupWc)
      const entry = this.byWc.get(wc)
      if (entry) {
        this.byWc.delete(wc)
        this.byPage.delete(entry.page)
        if (this.lastVisiblePage === entry.page) this.lastVisiblePage = undefined
        if (this.activeWritePage === entry.page) this.activeWritePage = undefined
        for (const listener of [...this.pageDestroyedListeners]) listener(entry.page)
        this.bump()
      }
    }
    wc.on('did-attach-webview', onAttach)
    wc.on('did-navigate', onNavigate)
    wc.on('did-navigate-in-page', onInPage)
    wc.on('page-title-updated', onTitle)
    wc.on('focus', onFocus)
    wc.once('destroyed', onDestroyed)
    this.cleanups.add(cleanupWc)
  }

  private findShell(): WebContents | undefined {
    return webContents.getAllWebContents().find(wc => {
      if (wc.isDestroyed() || this.options.isExcluded?.(wc)) return false
      return normalizedFileOrUrl(wc.getURL()).includes('/app/main/index.html')
    })
  }

  private async queryShellActiveState(): Promise<{ pluginSelected: boolean; activeWcIds: Set<number> }> {
    const activeWcIds = new Set<number>()
    const shell = this.findShell()
    if (!shell || shell.isDestroyed()) return { pluginSelected: false, activeWcIds }
    try {
      const result = await shell.executeJavaScript(`(() => {
        const content = document.getElementById('content');
        const pluginSelected = !!content?.classList.contains('im3-plugin-selected');
        const ids = [];
        for (const el of document.querySelectorAll('webview')) {
          try {
            if (el.classList.contains('active') && getComputedStyle(el).display !== 'none' && typeof el.getWebContentsId === 'function') {
              ids.push(el.getWebContentsId());
            }
          } catch {}
        }
        return { pluginSelected, ids };
      })()`) as { pluginSelected?: boolean; ids?: number[] }
      for (const id of result.ids ?? []) activeWcIds.add(id)
      return { pluginSelected: result.pluginSelected === true, activeWcIds }
    } catch {
      return { pluginSelected: false, activeWcIds }
    }
  }

  private refreshAll(): Im3PageEntry[] {
    if (this.disposed) return []
    for (const wc of webContents.getAllWebContents()) {
      this.track(wc)
      this.ensureEntry(wc)
    }
    for (const [wc, entry] of [...this.byWc]) {
      if (wc.isDestroyed() || !this.isBusinessPage(wc)) {
        this.byWc.delete(wc)
        this.byPage.delete(entry.page)
      }
    }
    return [...this.byWc.values()]
  }

  private isEntryCurrentlyVisible(entry: Im3PageEntry, shellState: { pluginSelected: boolean; activeWcIds: Set<number> }): boolean {
    if (entry.wc.isDestroyed()) return false
    if (entry.wc.getType() !== 'webview') {
      const win = BrowserWindow.fromWebContents(entry.wc)
      return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
    }
    if (entry.container === 'dialog' || entry.container === 'tabs-window') {
      const win = BrowserWindow.fromWebContents(entry.wc)
      return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
    }
    if (entry.container === 'main') {
      return !shellState.pluginSelected && shellState.activeWcIds.has(entry.wcId)
    }
    return false
  }

  private pickPreferredEntry(
    shellState: { pluginSelected: boolean; activeWcIds: Set<number> },
    entries?: Iterable<Im3PageEntry>,
    includeHiddenPluginMain = false
  ): Im3PageEntry | undefined {
    let picked: Im3PageEntry | undefined
    for (const entry of entries ?? this.byWc.values()) {
      if (entry.wc.isDestroyed()) continue
      const isVisible = this.isEntryCurrentlyVisible(entry, shellState)
      const isActiveMain = includeHiddenPluginMain && entry.wc.getType() === 'webview' && entry.container === 'main' && shellState.activeWcIds.has(entry.wcId)
      if (!isVisible && !isActiveMain) continue
      // 优先把主窗内活动业务 <webview> 标为 selected/visible，避免外层壳窗覆盖“刚才那张单”。
      const candidateIsGuest = entry.wc.getType() === 'webview'
      const currentIsGuest = picked?.wc.getType() === 'webview'
      if (!picked || (candidateIsGuest && !currentIsGuest) || (candidateIsGuest === currentIsGuest && entry.lastActiveAt > picked.lastActiveAt)) {
        picked = entry
      }
    }
    return picked
  }

  async snapshot(offset = 0, requestedRevision?: number): Promise<WorkspaceStatus> {
    if (this.disposed) return { status: 'disabled' }
    if (requestedRevision !== undefined && requestedRevision !== this.revision) {
      return { status: 'changed' }
    }
    const entries = this.refreshAll()
    const shellState = await this.queryShellActiveState()
    if (this.isDisposed()) return { status: 'disabled' }

    const activeIds = new Set<number>()
    for (const entry of entries) {
      const isVisible = this.isEntryCurrentlyVisible(entry, shellState)
      const isActiveMain = entry.wc.getType() === 'webview' && entry.container === 'main' && shellState.activeWcIds.has(entry.wcId)
      if (isVisible || isActiveMain) {
        activeIds.add(entry.wcId)
        if (isActiveMain && !shellState.pluginSelected) entry.lastActiveAt = Math.max(entry.lastActiveAt, Date.now())
        if (isActiveMain) this.lastVisiblePage = entry.page
      }
    }
    const visibleEntry = this.pickPreferredEntry(shellState, entries, true)

    const sorted = entries.sort((a, b) => {
      const aActive = Number(activeIds.has(a.wcId))
      const bActive = Number(activeIds.has(b.wcId))
      if (aActive !== bActive) return bActive - aActive
      if (a.lastActiveAt !== b.lastActiveAt) return b.lastActiveAt - a.lastActiveAt
      return a.wcId - b.wcId
    })

    const total = sorted.length
    if (total === 0) {
      return {
        status: 'empty',
        source: 'im3',
        observedAt: Date.now(),
        revision: this.revision,
        panel: 'hidden',
        selectedTabId: null,
        visibleTabId: null,
        total: 0,
        omitted: 0,
        tabs: []
      }
    }
    if (offset >= total) return { status: 'changed' }

    const slice = sorted.slice(offset, offset + WORKSPACE_PAGE_LIMIT.items)
    const tabs: WorkspaceStatusTab[] = []
    const visibleOnly = visibleEntry && !shellState.pluginSelected ? visibleEntry : undefined
    const selected = visibleEntry ?? (this.lastVisiblePage ? this.byPage.get(this.lastVisiblePage) : undefined)
    for (const entry of slice) {
      const sanitizedUrl = stripUrlSensitiveQuery(entry.wc.getURL())
      const title = safeLabel(entry.wc.getTitle() || sanitizedUrl, 120)
      const item: WorkspaceStatusTab = {
        id: entry.id,
        kind: 'browser',
        title,
        loading: entry.wc.isLoadingMainFrame(),
        target: entry.page,
        url: sanitizedUrl.slice(0, 2048),
        active: activeIds.has(entry.wcId),
        lastActiveAt: entry.lastActiveAt,
        container: entry.container
      }
      tabs.push(item)
      const candidate: WorkspaceStatusPage = {
        status: 'ok',
        source: 'im3',
        observedAt: Date.now(),
        revision: this.revision,
        panel: visibleOnly ? 'visible' : 'background',
        selectedTabId: selected?.id ?? null,
        visibleTabId: visibleOnly?.id ?? null,
        visibleTarget: visibleOnly?.page ?? null,
        total,
        omitted: Math.max(0, total - offset - tabs.length),
        tabs
      }
      if (workspaceJsonBytes(candidate) > WORKSPACE_PAGE_LIMIT.bytes && tabs.length > 1) {
        tabs.pop()
        break
      }
    }

    return {
      status: 'ok',
      source: 'im3',
      observedAt: Date.now(),
      revision: this.revision,
      panel: visibleOnly ? 'visible' : 'background',
      selectedTabId: selected?.id ?? null,
      visibleTabId: visibleOnly?.id ?? null,
      visibleTarget: visibleOnly?.page ?? null,
      total,
      omitted: Math.max(0, total - offset - tabs.length),
      tabs
    }
  }

  hasPage(target: string): boolean {
    if (this.disposed) return false
    if (target.startsWith('page:')) return this.byPage.has(target)
    if (target.startsWith('tab:im3-')) {
      const wcId = Number(target.slice('tab:im3-'.length))
      return Number.isInteger(wcId) && [...this.byWc.values()].some(entry => entry.wcId === wcId)
    }
    return false
  }

  async resolve(target: string): Promise<Im3PageEntry | undefined> {
    if (this.disposed) return undefined
    this.refreshAll()
    if (target.startsWith('page:')) {
      const entry = this.byPage.get(target)
      return entry && this.isBusinessPage(entry.wc) ? entry : undefined
    }
    if (target.startsWith('tab:im3-')) {
      const wcId = Number(target.slice('tab:im3-'.length))
      const entry = [...this.byWc.values()].find(item => item.wcId === wcId)
      return entry && this.isBusinessPage(entry.wc) ? entry : undefined
    }
    if (target === 'visible' || target === 'selected') {
      const shellState = await this.queryShellActiveState()
      const visible = this.pickPreferredEntry(shellState)
      if (visible) return visible
      if (target === 'selected' && this.lastVisiblePage) {
        const prev = this.byPage.get(this.lastVisiblePage)
        if (prev && this.isBusinessPage(prev.wc)) return prev
      }
      return this.pickPreferredEntry(shellState, undefined, true)
    }
    return undefined
  }

  async presentation(entry: Im3PageEntry): Promise<{ state: 'visible' | 'background' | 'unknown'; visibleTarget?: string }> {
    const shellState = await this.queryShellActiveState()
    if (this.isEntryCurrentlyVisible(entry, shellState)) {
      // 协议校验（validate.ts validPageResult）要求 state === 'visible' 时 visibleTarget === page。
      return { state: 'visible', visibleTarget: entry.page }
    }
    const primary = this.pickPreferredEntry(shellState)
    if (primary) return { state: 'background', visibleTarget: primary.page }
    return { state: 'background' }
  }

  /**
   * 写入动作前置可见性检查：IM3 在插件选中态会对 #content 下的 <webview> 设置
   * visibility:hidden / pointer-events:none，直接派发键鼠会中断并误触发待确认锁。
   * 主窗口自身（左侧导航栏 #chatSidebar）不受 #content 遮挡，仍可直接点击。
   */
  async writeBlockReason(entry: Im3PageEntry): Promise<string | undefined> {
    if (entry.wc.isDestroyed()) return '原 IM3 页面已关闭或销毁，请重新打开'
    if (entry.wc.getType() !== 'webview' || entry.container === 'dialog' || entry.container === 'tabs-window') {
      const win = BrowserWindow.fromWebContents(entry.wc)
      if (!win || win.isDestroyed()) return '目标窗口已关闭'
      if (!win.isVisible() || win.isMinimized()) {
        return '目标 IM3 窗口当前处于隐藏或最小化状态，无法接收键鼠输入；请先调用 browser_act({ action: "display", target }) 露出该窗口后再操作'
      }
      return undefined
    }
    if (entry.container === 'main') {
      const shellState = await this.queryShellActiveState()
      if (!shellState.activeWcIds.has(entry.wcId)) {
        return '目标 IM3 页面当前是非活动后台标签（隐藏态），无法直接接收点击/输入；请先在 IM3 切到该页，或仅在用户明确要求切换时点击主窗口左侧导航栏'
      }
      if (shellState.pluginSelected) {
        return '目标 IM3 页面当前被插件面板遮挡（visibility: hidden），无法接收点击/输入；请先调用 browser_act({ action: "display", target }) 露出该页后再操作'
      }
    }
    return undefined
  }

  /** 无损展示策略（不改 im3-plugin，不点侧栏菜单以免销毁 no-cache）：仅隐藏覆盖插件或前置独立/主窗。 */
  async present(entry: Im3PageEntry): Promise<{ displayed: boolean; reason?: string }> {
    if (entry.wc.isDestroyed()) return { displayed: false, reason: '原页面已关闭或销毁，请重新打开' }
    if (entry.wc.getType() !== 'webview' || entry.container === 'dialog' || entry.container === 'tabs-window') {
      const win = BrowserWindow.fromWebContents(entry.wc)
      if (!win || win.isDestroyed()) return { displayed: false, reason: '目标窗口已关闭' }
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      entry.lastActiveAt = Date.now()
      return { displayed: true }
    }
    if (entry.container === 'main') {
      const shellState = await this.queryShellActiveState()
      if (!shellState.activeWcIds.has(entry.wcId)) {
        return { displayed: false, reason: '目标页面当前不在主窗活动标签中；为避免销毁未缓存标签，未自动点击侧栏菜单，请先在 IM3 切到该页' }
      }
      if (shellState.pluginSelected) {
        const shell = this.findShell()
        if (!shell || shell.isDestroyed()) return { displayed: false, reason: 'IM3 主窗口不可用' }
        await shell.executeJavaScript("document.querySelector('#chatSidebar')?.dispatchEvent(new Event('im3-content-navigation')); true")
        const after = await this.queryShellActiveState()
        if (after.pluginSelected) return { displayed: false, reason: '未能收起插件视图以露出原业务页' }
      }
      entry.lastActiveAt = Date.now()
      this.lastVisiblePage = entry.page
      return { displayed: true }
    }
    return { displayed: false, reason: '浮层抽屉页面暂不支持自动前置，可继续后台读取或由用户手动展开' }
  }

  /** 预览列表与 AI 发现共用同一份过滤清单。 */
  async listForPreview(): Promise<Array<{ entry: Im3PageEntry; active: boolean; visible: boolean; busy: boolean }>> {
    if (this.disposed) return []
    const entries = this.refreshAll()
    const shellState = await this.queryShellActiveState()
    if (this.isDisposed()) return []
    return entries
      .filter(entry => !entry.wc.isDestroyed())
      .map(entry => {
        const visible = this.isEntryCurrentlyVisible(entry, shellState)
        const active = visible || (entry.wc.getType() === 'webview' && entry.container === 'main' && shellState.activeWcIds.has(entry.wcId))
        return { entry, active, visible, busy: this.activeWritePage === entry.page }
      })
      .sort((a, b) => {
        if (a.visible !== b.visible) return Number(b.visible) - Number(a.visible)
        if (a.active !== b.active) return Number(b.active) - Number(a.active)
        if (a.entry.lastActiveAt !== b.entry.lastActiveAt) return b.entry.lastActiveAt - a.entry.lastActiveAt
        return a.entry.wcId - b.entry.wcId
      })
  }

  onPageCreated(listener: (entry: Im3PageEntry) => void): () => void {
    this.pageCreatedListeners.add(listener)
    return () => { this.pageCreatedListeners.delete(listener) }
  }

  onPageDestroyed(listener: (page: string) => void): () => void {
    this.pageDestroyedListeners.add(listener)
    return () => { this.pageDestroyedListeners.delete(listener) }
  }

  onExternalOpen(listener: (event: Im3ExternalOpenEvent) => void): () => void {
    this.externalOpenListeners.add(listener)
    return () => { this.externalOpenListeners.delete(listener) }
  }

  onFrameHint(listener: (entry: Im3PageEntry) => void): () => void {
    this.frameHintListeners.add(listener)
    return () => { this.frameHintListeners.delete(listener) }
  }

  notifyFrameHint(entry: Im3PageEntry): void {
    if (this.disposed || entry.wc.isDestroyed()) return
    for (const listener of [...this.frameHintListeners]) listener(entry)
  }

  /** 轻量写动作互斥：同一时刻只允许一个写入动作在 IM3 上执行；只读不互斥。 */
  acquireWrite(ownerId: string, page?: string): string | undefined {
    if (this.activeWriter !== undefined && this.activeWriter !== ownerId) {
      return '另一个任务正在操作 IM3 页面，请稍后重试'
    }
    this.activeWriter = ownerId
    if (page !== undefined) this.activeWritePage = page
    return undefined
  }

  releaseWrite(ownerId: string): void {
    if (this.activeWriter === ownerId) {
      this.activeWriter = undefined
      this.activeWritePage = undefined
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.activeWriter = undefined
    this.activeWritePage = undefined
    const cleanups = [...this.cleanups].reverse()
    this.cleanups.clear()
    for (const cleanup of cleanups) cleanup()
    this.pageCreatedListeners.clear()
    this.pageDestroyedListeners.clear()
    this.frameHintListeners.clear()
    this.externalOpenListeners.clear()
    this.byWc.clear()
    this.byPage.clear()
  }
}
