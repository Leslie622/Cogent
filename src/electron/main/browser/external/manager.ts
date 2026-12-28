/** P6 外部浏览器统一注册表：管理 MV3 扩展资料、直连 CDP/Electron 实例、隔离启动实例、外开接力基线与物理标签写互斥。 */
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  WORKSPACE_PAGE_LIMIT, workspaceJsonBytes,
  type WorkspaceExternalBrowser, type WorkspaceExternalConnection, type WorkspaceStatusPage, type WorkspaceStatusTab
} from '../../../../protocol'
import { stripUrlSensitiveQuery } from '../../../../shared/browser'
import { resolveExistingBrowserExtensionDir } from '../../app-paths'
import { storageRoot } from '../../storage-root'
import { safeLabel } from '../control/observe'
import type { CdpTransport } from '../inspection/transport'
import { DirectCdpClient, validateLoopbackCdpEndpoint } from './direct-cdp'
import {
  ExtensionBridge,
  type ExtensionBridgeEvent,
  type ExtensionTabSummary,
  type ExternalBrowserBrand
} from './extension-bridge'
import { EXTENSION_ID } from './extension-constants'
import { resolveExtensionInstallDir, syncBrowserExtensionDirectory } from './extension-sync'
import { discoverBrowserExecutable, launchIsolatedBrowser, type LaunchedIsolatedBrowser } from './launcher'
import { ExternalBrowserStore, type DirectEndpointRecord, type IsolatedProfileRecord } from './store'

export interface ExternalPageEntry {
  readonly page: string
  readonly physicalKey: string
  readonly sourceKey: string
  readonly connection: WorkspaceExternalConnection
  readonly browser: WorkspaceExternalBrowser
  readonly profileId: string
  readonly profileLabel: string
  readonly runtimeInstanceId: string
  readonly tabId?: number
  readonly targetId?: string
  readonly installId?: string
  readonly directClient?: DirectCdpClient
  readonly isolated?: LaunchedIsolatedBrowser
  readonly url: () => string
  readonly title: () => string
  readonly isAlive: () => boolean
  readonly active: () => boolean
  readonly windowFocused: () => boolean
  readonly groupId: () => number | undefined
  readonly createTransport: () => CdpTransport
  document: number
  lastActiveAt: number
}

interface ExternalOpenIntent {
  at: number
  expectedOrigin?: string
  baselineTabs: Map<string, Set<number>> // installId -> tabIds present before click
  matchedPhysicalKeys: Set<string>
}

export interface ExternalBrowserStatusSnapshot {
  extensionId: string
  extensionDir: string | null
  listeningPort: number | null
  profiles: Array<{
    installId: string
    id: string
    alias: string
    browser: ExternalBrowserBrand
    connected: boolean
    selected: boolean
    attachedCount: number
  }>
  directEndpoints: Array<DirectEndpointRecord & { connected: boolean; targetCount: number; browserLabel?: string }>
  isolatedProfiles: Array<IsolatedProfileRecord & { running: boolean; executableFound: boolean }>
  customPaths: { chrome?: string; edge?: string }
}

const HIGH_ENTROPY_SEGMENT = /^[A-Za-z0-9_-]{24,}$/
const HEX_SEGMENT = /^[a-f0-9]{24,}$/i

export function sanitizeExternalUrl(raw: string): string {
  const scrubbed = stripUrlSensitiveQuery(raw)
  try {
    const parsed = new URL(scrubbed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return scrubbed
    const parts = parsed.pathname.split('/').map(segment => {
      if (HEX_SEGMENT.test(segment)) return '[id]'
      if (HIGH_ENTROPY_SEGMENT.test(segment) && /[a-z]/i.test(segment) && /\d/.test(segment)) return '[token]'
      return segment
    })
    parsed.pathname = parts.join('/')
    return parsed.href.slice(0, 512)
  } catch {
    return scrubbed.slice(0, 512)
  }
}

export function isOrdinaryExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function originOf(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin
  } catch { /* ignore */ }
  return undefined
}

export interface ExternalManagerOptions {
  root?: string
  userData?: string
  channel?: string
  getProtectedPorts?: () => readonly number[]
  expectedExtensionId?: string
  portStart?: number
  portEnd?: number
}

export class ExternalBrowserManager {
  readonly store: ExternalBrowserStore
  readonly bridge: ExtensionBridge
  private readonly userData: string
  private readonly channel: string
  private readonly getProtectedPorts: () => readonly number[]
  private readonly directClients = new Map<string, DirectCdpClient>()
  private readonly isolatedInstances = new Map<string, LaunchedIsolatedBrowser>()
  private readonly inFlightIsolated = new Map<string, Promise<LaunchedIsolatedBrowser>>()
  private readonly physicalToEntry = new Map<string, ExternalPageEntry>()
  private readonly handleToEntry = new Map<string, ExternalPageEntry>()
  private readonly extTabsCache = new Map<string, Map<number, ExtensionTabSummary>>()
  private readonly focusedWindowByInstall = new Map<string, number>()
  private readonly writeLocks = new Map<string, string>() // physicalKey -> writerId
  private readonly detachListeners = new Set<(installId: string, tabId: number, reason?: string) => void>()
  private openIntent: ExternalOpenIntent | null = null
  private revision = 1
  private extensionDir: string | null = null
  private readonly offBridge: () => void

  constructor(options: ExternalManagerOptions = {}) {
    this.store = new ExternalBrowserStore(options.root ?? storageRoot())
    this.userData = options.userData ?? ''
    this.channel = options.channel ?? 'stable'
    this.getProtectedPorts = options.getProtectedPorts ?? (() => [])
    this.bridge = new ExtensionBridge({
      authStore: this.store,
      expectedExtensionId: options.expectedExtensionId ?? EXTENSION_ID,
      portStart: options.portStart,
      portEnd: options.portEnd
    })
    this.offBridge = this.bridge.onEvent(ev => this.handleBridgeEvent(ev))
  }

  private handleBridgeEvent(ev: ExtensionBridgeEvent): void {
    if (ev.type === 'connected') {
      const meta = this.store.ensureProfile(ev.profile.installId, ev.profile.browser)
      const sameBrand = this.bridge.listProfiles().filter(p => p.browser === ev.profile.browser)
      if (!this.store.selectedProfile(ev.profile.browser) && sameBrand.length === 1) {
        this.store.selectProfile(ev.profile.browser, ev.profile.installId)
      }
      if (ev.runtimeChanged) {
        this.dropEntriesByInstall(ev.profile.installId)
      }
      this.revision++
      void this.refreshExtensionTabs(ev.profile.installId).catch(() => {})
      void meta
    } else if (ev.type === 'disconnected') {
      this.dropEntriesByInstall(ev.installId)
      this.extTabsCache.delete(ev.installId)
      this.focusedWindowByInstall.delete(ev.installId)
      this.revision++
    } else if (ev.type === 'tabCreated') {
      this.upsertExtensionTab(ev.installId, ev.tab, true)
    } else if (ev.type === 'tabUpdated') {
      this.upsertExtensionTab(ev.installId, ev.tab, Boolean(ev.changeInfo.url))
    } else if (ev.type === 'tabRemoved') {
      const cache = this.extTabsCache.get(ev.installId)
      cache?.delete(ev.tabId)
      for (const [pkey, entry] of [...this.physicalToEntry.entries()]) {
        if (entry.installId === ev.installId && entry.tabId === ev.tabId) {
          this.physicalToEntry.delete(pkey)
          this.handleToEntry.delete(entry.page)
          this.writeLocks.delete(pkey)
        }
      }
      this.revision++
    } else if (ev.type === 'windowFocusChanged') {
      if (ev.windowId >= 0) this.focusedWindowByInstall.set(ev.installId, ev.windowId)
      this.revision++
    } else if (ev.type === 'debuggerDetach') {
      for (const listener of [...this.detachListeners]) {
        try { listener(ev.installId, ev.tabId, ev.reason) } catch { /* ignore */ }
      }
    }
  }

  private dropEntriesByInstall(installId: string): void {
    for (const [pkey, entry] of [...this.physicalToEntry.entries()]) {
      if (entry.installId === installId) {
        this.physicalToEntry.delete(pkey)
        this.handleToEntry.delete(entry.page)
        this.writeLocks.delete(pkey)
      }
    }
  }

  private upsertExtensionTab(installId: string, tab: ExtensionTabSummary, trackIntent: boolean): void {
    if (tab.incognito) return
    let cache = this.extTabsCache.get(installId)
    if (!cache) {
      cache = new Map()
      this.extTabsCache.set(installId, cache)
    }
    const prev = cache.get(tab.id)
    cache.set(tab.id, tab)
    const entry = this.ensureExtensionEntry(installId, tab)
    if (entry) {
      if (prev && prev.url !== tab.url) entry.document++
      entry.lastActiveAt = Date.now()
      if (trackIntent && this.openIntent && Date.now() - this.openIntent.at <= 10 * 60_000) {
        const baseline = this.openIntent.baselineTabs.get(installId)
        const isNew = !baseline?.has(tab.id)
        const navigated = Boolean(prev && prev.url !== tab.url && isOrdinaryExternalUrl(tab.url))
        if (isNew || navigated) {
          this.openIntent.matchedPhysicalKeys.add(entry.physicalKey)
        }
      }
    }
    this.revision++
  }

  private ensureExtensionEntry(installId: string, tab: ExtensionTabSummary): ExternalPageEntry | undefined {
    if (!isOrdinaryExternalUrl(tab.url)) return undefined
    const profile = this.bridge.getProfile(installId)
    if (!profile) return undefined
    const meta = this.store.ensureProfile(installId, profile.browser)
    const physicalKey = `ext:${installId}:${profile.runtimeInstanceId}:${tab.id}`
    const existing = this.physicalToEntry.get(physicalKey)
    if (existing) return existing
    const page = `page:${randomBytes(6).toString('hex')}`
    const entry: ExternalPageEntry = {
      page,
      physicalKey,
      sourceKey: `ext:${installId}`,
      connection: 'extension',
      browser: profile.browser,
      profileId: meta.id,
      profileLabel: meta.alias || (profile.browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome'),
      runtimeInstanceId: profile.runtimeInstanceId,
      installId,
      tabId: tab.id,
      url: () => this.extTabsCache.get(installId)?.get(tab.id)?.url ?? '',
      title: () => this.extTabsCache.get(installId)?.get(tab.id)?.title ?? '',
      isAlive: () => Boolean(this.bridge.getProfile(installId)?.runtimeInstanceId === profile.runtimeInstanceId && this.extTabsCache.get(installId)?.has(tab.id)),
      active: () => Boolean(this.extTabsCache.get(installId)?.get(tab.id)?.active),
      windowFocused: () => {
        const currentTab = this.extTabsCache.get(installId)?.get(tab.id)
        if (!currentTab) return false
        return this.focusedWindowByInstall.get(installId) === currentTab.windowId
      },
      groupId: () => {
        const gid = this.extTabsCache.get(installId)?.get(tab.id)?.groupId
        return typeof gid === 'number' && gid >= 0 ? gid : undefined
      },
      createTransport: () => this.bridge.createTransport(installId, profile.runtimeInstanceId, tab.id),
      document: 1,
      lastActiveAt: Date.now()
    }
    this.physicalToEntry.set(physicalKey, entry)
    this.handleToEntry.set(page, entry)
    return entry
  }

  private ensureDirectEntry(sourceId: string, client: DirectCdpClient, connection: 'direct' | 'isolated', browser: WorkspaceExternalBrowser, profileLabel: string, targetId: string, isolated?: LaunchedIsolatedBrowser): ExternalPageEntry | undefined {
    const info = client.getTarget(targetId)
    if (!info) return undefined
    const physicalKey = `${connection}:${sourceId}:${targetId}`
    const existing = this.physicalToEntry.get(physicalKey)
    if (existing) return existing
    const page = `page:${randomBytes(6).toString('hex')}`
    const entry: ExternalPageEntry = {
      page,
      physicalKey,
      sourceKey: `${connection}:${sourceId}`,
      connection,
      browser,
      profileId: sourceId,
      profileLabel,
      runtimeInstanceId: sourceId,
      targetId,
      directClient: client,
      isolated,
      url: () => client.getTarget(targetId)?.url ?? '',
      title: () => client.getTarget(targetId)?.title ?? '',
      isAlive: () => client.isAlive && client.getTarget(targetId) !== undefined,
      active: () => true,
      windowFocused: () => false,
      groupId: () => undefined,
      createTransport: () => client.createTransport(targetId),
      document: 1,
      lastActiveAt: Date.now()
    }
    this.physicalToEntry.set(physicalKey, entry)
    this.handleToEntry.set(page, entry)
    return entry
  }

  onDebuggerDetach(listener: (installId: string, tabId: number, reason?: string) => void): () => void {
    this.detachListeners.add(listener)
    return () => { this.detachListeners.delete(listener) }
  }

  async ensureBridgeStarted(): Promise<number> {
    return this.bridge.start()
  }

  async maybeAutoStart(): Promise<void> {
    if (this.store.hasAnyToken() || this.bridge.listeningPort !== null) {
      await this.bridge.start().catch(() => {})
    }
  }

  syncExtensionFiles(): string | null {
    const bundled = resolveExistingBrowserExtensionDir()
    if (!bundled) return null
    if (!this.userData) {
      this.extensionDir = bundled
      return bundled
    }
    try {
      const target = resolveExtensionInstallDir(this.userData, this.channel)
      syncBrowserExtensionDirectory(bundled, target)
      this.extensionDir = target
      return target
    } catch {
      this.extensionDir = bundled
      return bundled
    }
  }

  hasConnectedTargets(): boolean {
    return this.bridge.listProfiles().length > 0 || this.directClients.size > 0 || this.isolatedInstances.size > 0
  }

  recordExternalOpenIntent(rawUrl?: string): void {
    const baselineTabs = new Map<string, Set<number>>()
    for (const profile of this.bridge.listProfiles()) {
      const cached = this.extTabsCache.get(profile.installId)
      baselineTabs.set(profile.installId, new Set(cached ? cached.keys() : []))
    }
    this.openIntent = {
      at: Date.now(),
      expectedOrigin: rawUrl ? originOf(rawUrl) : undefined,
      baselineTabs,
      matchedPhysicalKeys: new Set()
    }
  }

  private async refreshExtensionTabs(installId: string): Promise<void> {
    const tabs = await this.bridge.listTabs(installId)
    const cache = new Map<number, ExtensionTabSummary>()
    for (const tab of tabs) {
      if (tab.incognito) continue
      cache.set(tab.id, tab)
      this.ensureExtensionEntry(installId, tab)
    }
    this.extTabsCache.set(installId, cache)
  }

  async refreshAll(): Promise<void> {
    await Promise.all(this.bridge.listProfiles().map(p => this.refreshExtensionTabs(p.installId).catch(() => {})))
    for (const [id, client] of this.directClients) {
      if (!client.isAlive) { this.directClients.delete(id); continue }
      const meta = this.store.listDirectEndpoints().find(ep => ep.id === id)
      const browser: WorkspaceExternalBrowser = /edg/i.test(client.browserLabel) ? 'edge' : /chrome/i.test(client.browserLabel) ? 'chrome' : 'electron'
      for (const target of client.listTargets()) {
        this.ensureDirectEntry(id, client, 'direct', browser, meta?.label ?? client.browserLabel, target.targetId)
      }
    }
    for (const [id, iso] of this.isolatedInstances) {
      if (!iso.client.isAlive) { this.isolatedInstances.delete(id); continue }
      for (const target of iso.client.listTargets()) {
        this.ensureDirectEntry(id, iso.client, 'isolated', iso.brand, iso.client.browserLabel, target.targetId, iso)
      }
    }
  }

  async snapshot(offset = 0, expectedRevision?: number): Promise<WorkspaceStatusPage | { status: 'changed' }> {
    await this.refreshAll()
    if (expectedRevision !== undefined && expectedRevision !== this.revision) {
      return { status: 'changed' }
    }
    const intent = this.openIntent && Date.now() - this.openIntent.at <= 10 * 60_000 ? this.openIntent : null
    const entries = [...this.physicalToEntry.values()].filter(entry => entry.isAlive() && isOrdinaryExternalUrl(entry.url()))
    entries.sort((a, b) => {
      const am = intent?.matchedPhysicalKeys.has(a.physicalKey) ? 1 : 0
      const bm = intent?.matchedPhysicalKeys.has(b.physicalKey) ? 1 : 0
      if (am !== bm) return bm - am
      return b.lastActiveAt - a.lastActiveAt
    })
    const total = entries.length
    if (total === 0) {
      return {
        status: 'empty',
        source: 'external',
        observedAt: Date.now(),
        revision: this.revision,
        panel: 'unknown',
        selectedTabId: null,
        visibleTabId: null,
        total: 0,
        omitted: 0,
        tabs: []
      }
    }
    const tabs: WorkspaceStatusTab[] = []
    for (let i = offset; i < entries.length && tabs.length < WORKSPACE_PAGE_LIMIT.items; i++) {
      const entry = entries[i]
      const cleanUrl = sanitizeExternalUrl(entry.url())
      const openedAfterClick = intent?.matchedPhysicalKeys.has(entry.physicalKey) ? true : undefined
      const tab: WorkspaceStatusTab = {
        id: entry.page.slice(5),
        kind: 'browser',
        title: safeLabel(entry.title() || cleanUrl, 120),
        target: entry.page,
        url: cleanUrl,
        active: entry.active(),
        lastActiveAt: entry.lastActiveAt,
        browser: entry.browser,
        profileId: entry.profileId,
        profileLabel: entry.profileLabel,
        connection: entry.connection,
        windowFocused: entry.windowFocused(),
        ...(entry.groupId() !== undefined && { groupId: entry.groupId() }),
        ...(openedAfterClick && { openedAfterClick: true })
      }
      const nextPage: WorkspaceStatusPage = {
        status: 'ok',
        source: 'external',
        observedAt: Date.now(),
        revision: this.revision,
        panel: 'unknown',
        selectedTabId: null,
        visibleTabId: null,
        total,
        omitted: total - offset - (tabs.length + 1),
        tabs: [...tabs, tab]
      }
      if (workspaceJsonBytes(nextPage) > WORKSPACE_PAGE_LIMIT.bytes) break
      tabs.push(tab)
    }
    return {
      status: 'ok',
      source: 'external',
      observedAt: Date.now(),
      revision: this.revision,
      panel: 'unknown',
      selectedTabId: null,
      visibleTabId: null,
      total,
      omitted: Math.max(0, total - offset - tabs.length),
      tabs
    }
  }

  resolve(target: string): ExternalPageEntry | undefined {
    const entry = this.handleToEntry.get(target)
    if (!entry || !entry.isAlive()) return undefined
    return entry
  }

  hasPage(target: string): boolean {
    return this.handleToEntry.has(target)
  }

  acquireWrite(physicalKey: string, writerId: string): string | undefined {
    const holder = this.writeLocks.get(physicalKey)
    if (holder && holder !== writerId) return '另一个任务正在操作这个外部网页标签，请稍后重试'
    this.writeLocks.set(physicalKey, writerId)
    return undefined
  }

  releaseWrite(writerId: string): void {
    for (const [key, holder] of [...this.writeLocks.entries()]) {
      if (holder === writerId) this.writeLocks.delete(key)
    }
  }

  /** 按显式参数或默认值选择扩展资料；绝不跨资料静默回退。 */
  resolveExtensionProfile(browser: ExternalBrowserBrand, profileQuery?: string): string {
    const connected = this.bridge.listProfiles().filter(p => p.browser === browser)
    if (profileQuery) {
      const installId = this.store.findInstallByProfileIdOrAlias(profileQuery, browser)
      if (!installId) throw new Error(`未找到 ${browser} 资料「${profileQuery}」`)
      if (!connected.some(p => p.installId === installId)) {
        throw new Error(`目标资料「${profileQuery}」当前未连接，请在设置 → 浏览器中连接该资料（不会静默改用其他资料）`)
      }
      return installId
    }
    const selected = this.store.selectedProfile(browser)
    if (selected) {
      if (!connected.some(p => p.installId === selected)) {
        const label = this.store.getProfile(selected)?.alias || browser
        throw new Error(`已选 ${label} 资料当前未连接，请在设置 → 浏览器中连接（不会静默改用其他资料）`)
      }
      return selected
    }
    if (connected.length === 0) {
      throw new Error(`${browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome'} 扩展尚未连接，请在设置 → 浏览器中点击连接`)
    }
    if (connected.length > 1) {
      throw new Error(`检测到多个已连接的 ${browser} 资料，请先在设置 → 浏览器中选择默认资料或传 profile 参数`)
    }
    return connected[0].installId
  }

  async openInExtension(browser: ExternalBrowserBrand, url: string, profileQuery?: string): Promise<ExternalPageEntry> {
    const installId = this.resolveExtensionProfile(browser, profileQuery)
    const created = await this.bridge.createBackgroundWindow(installId, url)
    const tab = created.tabs.at(0)
    if (!tab) throw new Error('未能创建外部浏览器任务窗口')
    await this.bridge.groupTabs(installId, [tab.id], { title: 'Cogent', color: 'blue' }).catch(() => {})
    this.upsertExtensionTab(installId, tab, false)
    const entry = this.ensureExtensionEntry(installId, tab)
    if (!entry) throw new Error('新打开的外部页面地址不可控')
    return entry
  }

  /** 在外部浏览器新开空白页（about:blank），放入 Cogent 标签组但不登记为可读取的普通网页句柄。 */
  async openBlankInExtension(browser: ExternalBrowserBrand, profileQuery?: string): Promise<{ browser: ExternalBrowserBrand; profileLabel: string }> {
    const installId = this.resolveExtensionProfile(browser, profileQuery)
    const created = await this.bridge.createBackgroundWindow(installId, 'about:blank')
    const tab = created.tabs.at(0)
    if (!tab) throw new Error('未能创建外部浏览器任务窗口')
    await this.bridge.groupTabs(installId, [tab.id], { title: 'Cogent', color: 'blue' }).catch(() => {})
    const meta = this.store.ensureProfile(installId, browser)
    return { browser, profileLabel: meta.alias || (browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome') }
  }

  private dropEntriesBySource(sourceKey: string): void {
    for (const [pkey, entry] of [...this.physicalToEntry.entries()]) {
      if (entry.sourceKey === sourceKey) {
        this.physicalToEntry.delete(pkey)
        this.handleToEntry.delete(entry.page)
        this.writeLocks.delete(pkey)
      }
    }
  }

  private resolveIsolatedTarget(browser: ExternalBrowserBrand, profileQuery?: string): { instanceKey: string; userDataDir?: string } {
    if (profileQuery) {
      const record = this.store.listIsolatedProfiles().find(p => p.browser === browser && (p.id === profileQuery || p.label === profileQuery))
      if (!record) throw new Error(`未找到具名隔离资料「${profileQuery}」，请先在设置 → 浏览器 → 高级中创建`)
      return { instanceKey: record.id, userDataDir: join(this.store.storageDir, 'browser-profiles', record.id) }
    }
    return { instanceKey: `ephemeral-${randomBytes(6).toString('hex')}` }
  }

  /** 按 instanceKey 加在途启动锁，避免并发请求对同一 userDataDir 重复拉起浏览器。 */
  private async getOrLaunchIsolated(
    browser: ExternalBrowserBrand,
    instanceKey: string,
    userDataDir: string | undefined,
    initialUrl: string
  ): Promise<{ launched: LaunchedIsolatedBrowser; freshlyLaunched: boolean }> {
    const active = this.isolatedInstances.get(instanceKey)
    if (active && active.client.isAlive) {
      return { launched: active, freshlyLaunched: false }
    }
    const existingLaunch = this.inFlightIsolated.get(instanceKey)
    if (existingLaunch) {
      return { launched: await existingLaunch, freshlyLaunched: false }
    }
    const launchPromise = launchIsolatedBrowser({
      brand: browser,
      customPath: this.store.getCustomPath(browser),
      userDataDir,
      initialUrl,
      protectedPorts: this.getProtectedPorts()
    }).then(launched => {
      this.isolatedInstances.set(instanceKey, launched)
      launched.client.onClose(() => {
        if (this.isolatedInstances.get(instanceKey) === launched) {
          this.isolatedInstances.delete(instanceKey)
          this.dropEntriesBySource(`isolated:${instanceKey}`)
          this.revision++
        }
        if (launched.ephemeral) {
          void launched.close().catch(() => {})
        }
      })
      return launched
    }).finally(() => {
      if (this.inFlightIsolated.get(instanceKey) === launchPromise) {
        this.inFlightIsolated.delete(instanceKey)
      }
    })
    this.inFlightIsolated.set(instanceKey, launchPromise)
    return { launched: await launchPromise, freshlyLaunched: true }
  }

  /** 启动隔离浏览器并打开 about:blank。 */
  async openBlankInIsolated(browser: ExternalBrowserBrand, profileQuery?: string): Promise<{ browser: ExternalBrowserBrand; profileLabel: string }> {
    const { instanceKey, userDataDir } = this.resolveIsolatedTarget(browser, profileQuery)
    const { launched, freshlyLaunched } = await this.getOrLaunchIsolated(browser, instanceKey, userDataDir, 'about:blank')
    if (!freshlyLaunched) {
      await launched.client.createTarget('about:blank')
    }
    return { browser, profileLabel: launched.client.browserLabel }
  }

  /** 切换并聚焦单个外部标签页（扩展走 tabs.reveal，直连/隔离走 Target.activateTarget）。 */
  async displayPage(entry: ExternalPageEntry): Promise<void> {
    if (entry.connection === 'extension' && entry.installId !== undefined && entry.tabId !== undefined) {
      const updated = await this.bridge.revealTab(entry.installId, entry.tabId)
      const cache = this.extTabsCache.get(entry.installId)
      if (cache) {
        for (const [id, tab] of cache) {
          if (tab.windowId === updated.windowId) cache.set(id, { ...tab, active: id === updated.id })
        }
        cache.set(updated.id, updated)
      }
      this.focusedWindowByInstall.set(entry.installId, updated.windowId)
      entry.lastActiveAt = Date.now()
      this.revision++
      return
    }
    if (entry.directClient && entry.targetId !== undefined) {
      await entry.directClient.activateTarget(entry.targetId)
      entry.lastActiveAt = Date.now()
      this.revision++
      return
    }
    throw new Error('目标外部标签已失效或不支持切换前台')
  }

  /** 关闭单个外部标签页（仅关闭指定 tab/target，绝不调用 Browser.close 关闭整个浏览器）。 */
  async closePage(entry: ExternalPageEntry): Promise<void> {
    if (entry.connection === 'extension' && entry.installId !== undefined && entry.tabId !== undefined) {
      await this.bridge.closeTab(entry.installId, entry.tabId)
      this.extTabsCache.get(entry.installId)?.delete(entry.tabId)
    } else if (entry.directClient && entry.targetId !== undefined) {
      await entry.directClient.closeTarget(entry.targetId)
    } else {
      throw new Error('目标外部标签已失效或不支持关闭')
    }
    this.physicalToEntry.delete(entry.physicalKey)
    this.handleToEntry.delete(entry.page)
    this.writeLocks.delete(entry.physicalKey)
    this.revision++
  }

  async openInIsolated(browser: ExternalBrowserBrand, url: string, profileQuery?: string): Promise<ExternalPageEntry> {
    const { instanceKey, userDataDir } = this.resolveIsolatedTarget(browser, profileQuery)
    const { launched, freshlyLaunched } = await this.getOrLaunchIsolated(browser, instanceKey, userDataDir, url)
    const urlPrefix = url.split('#')[0]
    let targets = launched.client.listTargets()
    if (freshlyLaunched && !targets.some(t => t.url.startsWith(urlPrefix))) {
      const waitDeadline = Date.now() + 1500
      while (Date.now() < waitDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100))
        targets = launched.client.listTargets()
        if (targets.some(t => t.url.startsWith(urlPrefix))) break
      }
    }
    const targetId = targets.find(t => t.url.startsWith(urlPrefix))?.targetId ?? await launched.client.createTarget(url)
    const deadline = Date.now() + 3000
    while (!launched.client.getTarget(targetId) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const entry = this.ensureDirectEntry(instanceKey, launched.client, 'isolated', browser, launched.client.browserLabel, targetId, launched)
    if (!entry) throw new Error('隔离浏览器页面尚未就绪')
    return entry
  }

  async connectDirectEndpoint(label: string, rawUrl: string): Promise<DirectEndpointRecord> {
    const validated = await validateLoopbackCdpEndpoint(rawUrl, this.getProtectedPorts())
    const client = await DirectCdpClient.connect(validated, { ownsInstance: false })
    const record = this.store.addDirectEndpoint(label || validated.origin, validated.wsUrl ?? validated.origin)
    this.directClients.set(record.id, client)
    client.onClose(() => {
      if (this.directClients.get(record.id) === client) {
        this.directClients.delete(record.id)
        for (const [pkey, entry] of [...this.physicalToEntry.entries()]) {
          if (entry.sourceKey === `direct:${record.id}`) {
            this.physicalToEntry.delete(pkey)
            this.handleToEntry.delete(entry.page)
          }
        }
        this.revision++
      }
    })
    await this.refreshAll()
    this.revision++
    return record
  }

  async removeDirectEndpoint(id: string): Promise<boolean> {
    const client = this.directClients.get(id)
    if (client) {
      this.directClients.delete(id)
      // 借用实例仅断连 WS，绝不调 Browser.close
      await client.close()
    }
    const removed = this.store.removeDirectEndpoint(id)
    for (const [pkey, entry] of [...this.physicalToEntry.entries()]) {
      if (entry.sourceKey === `direct:${id}`) {
        this.physicalToEntry.delete(pkey)
        this.handleToEntry.delete(entry.page)
      }
    }
    this.revision++
    return removed
  }

  async removeIsolatedProfile(id: string): Promise<boolean> {
    const iso = this.isolatedInstances.get(id)
    if (iso) {
      this.isolatedInstances.delete(id)
      await iso.close()
    }
    const removed = this.store.removeIsolatedProfile(id)
    for (const [pkey, entry] of [...this.physicalToEntry.entries()]) {
      if (entry.sourceKey === `isolated:${id}`) {
        this.physicalToEntry.delete(pkey)
        this.handleToEntry.delete(entry.page)
        this.writeLocks.delete(pkey)
      }
    }
    if (removed) {
      const dir = join(this.store.storageDir, 'browser-profiles', id)
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    this.revision++
    return removed
  }

  status(): ExternalBrowserStatusSnapshot {
    const connectedById = new Map(this.bridge.listProfiles().map(p => [p.installId, p]))
    const profiles = [...connectedById.values()].map(profile => {
      const meta = this.store.ensureProfile(profile.installId, profile.browser)
      return {
        installId: profile.installId,
        id: meta.id,
        alias: meta.alias,
        browser: profile.browser,
        connected: true,
        selected: this.store.selectedProfile(profile.browser) === profile.installId,
        attachedCount: profile.attachedTabs.length
      }
    })
    const directEndpoints = this.store.listDirectEndpoints().map(ep => {
      const client = this.directClients.get(ep.id)
      return {
        ...ep,
        connected: Boolean(client?.isAlive),
        targetCount: client?.isAlive ? client.listTargets().length : 0,
        ...(client?.isAlive && { browserLabel: client.browserLabel })
      }
    })
    const isolatedProfiles = this.store.listIsolatedProfiles().map(iso => ({
      ...iso,
      running: Boolean(this.isolatedInstances.get(iso.id)?.client.isAlive),
      executableFound: discoverBrowserExecutable(iso.browser, this.store.getCustomPath(iso.browser)) !== null
    }))
    return {
      extensionId: EXTENSION_ID,
      extensionDir: this.extensionDir ?? this.syncExtensionFiles(),
      listeningPort: this.bridge.listeningPort,
      profiles,
      directEndpoints,
      isolatedProfiles,
      customPaths: {
        ...(this.store.getCustomPath('chrome') && { chrome: this.store.getCustomPath('chrome') }),
        ...(this.store.getCustomPath('edge') && { edge: this.store.getCustomPath('edge') })
      }
    }
  }

  async disconnectAll(options: { revoke?: boolean } = {}): Promise<void> {
    for (const profile of this.bridge.listProfiles()) {
      await this.bridge.disconnect(profile.installId, options)
    }
    for (const [id, client] of [...this.directClients.entries()]) {
      this.directClients.delete(id)
      await client.close()
    }
    for (const [id, iso] of [...this.isolatedInstances.entries()]) {
      this.isolatedInstances.delete(id)
      await iso.close()
    }
    this.physicalToEntry.clear()
    this.handleToEntry.clear()
    this.writeLocks.clear()
  }

  async dispose(): Promise<void> {
    this.offBridge()
    if (managersByRoot.get(this.store.storageDir) === this) {
      managersByRoot.delete(this.store.storageDir)
    }
    await this.disconnectAll({ revoke: false })
    await this.bridge.close()
  }
}

const managersByRoot = new Map<string, ExternalBrowserManager>()

export function sharedExternalBrowserManager(options: ExternalManagerOptions = {}): ExternalBrowserManager {
  const root = options.root ?? storageRoot()
  let existing = managersByRoot.get(root)
  if (!existing) {
    existing = new ExternalBrowserManager({ ...options, root })
    managersByRoot.set(root, existing)
  }
  return existing
}
