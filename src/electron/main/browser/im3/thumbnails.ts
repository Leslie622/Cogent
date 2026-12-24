/**
 * IM3 缩略图采集与内存 LRU 缓存（供预览图列表 IPC 使用；零 debugger 占用）。
 *
 * 依据 P5.4 Step 2.0 实测结果（Electron 40.9.3 / 未改 im3-plugin）：
 * - 可见主窗与可见业务 `<webview>`：capturePage() 12–23ms，320px JPEG(70) 约 2–4 KB；
 * - display:none 或 visibility:hidden 的后台 `<webview>`：capturePage() 必超时（2.5s+）。
 *
 * 因此策略为：
 * 1. 关闭面板时零轮询、零后台抓图；仅在 onFrameHint 且目标页当前可见时顺手更新缓存；
 * 2. 打开面板时只自动抓 visible 页（全局并发 ≤ 2，超时 1s）；
 * 3. background 页直接返回缓存的最后一次可见画面（标 stale），仅在显式 single-page refresh 时尝试一次抓帧；
 * 4. 复用 picture.ts 同款 WeakSet<WebContents> 防止无取消接口的 capturePage() 超时堆积。
 */
import type { WebContents } from 'electron'
import { stripUrlSensitiveQuery } from '../../../../shared/browser'
import type { Im3PagePreviewItem, Im3PagesListParams, Im3PagesListResult, Im3PagesPresentResult } from '../../../../shared/ipc'
import { safeLabel } from '../control/observe'
import type { BrowserSettings } from '../settings'
import type { Im3PageEntry, Im3PageRegistry } from './discovery'

const THUMB_MAX_WIDTH = 320
const THUMB_JPEG_QUALITY = 70
const CAPTURE_TIMEOUT_MS = 1000
const MAX_CONCURRENCY = 2
const MAX_CACHE_ENTRIES = 48
const VISIBLE_MIN_INTERVAL_MS = 450

interface CachedThumb {
  jpeg: Uint8Array
  capturedAt: number
}

export interface Im3ThumbnailsOptions {
  registry: Im3PageRegistry
  settings: BrowserSettings
  isEnabled: () => boolean
  /** 仅测试注入时钟；默认 Date.now */
  now?: () => number
}

export class Im3Thumbnails {
  private readonly cache = new Map<string, CachedThumb>()
  private readonly pendingCapture = new WeakSet<WebContents>()
  private readonly cleanups: Array<() => void> = []
  private readonly now: () => number
  private disposed = false

  constructor(private readonly options: Im3ThumbnailsOptions) {
    this.now = options.now ?? Date.now
    this.cleanups.push(
      options.registry.onPageDestroyed(page => {
        this.cache.delete(page)
      }),
      options.registry.onFrameHint(entry => {
        if (this.disposed || !this.options.isEnabled()) return
        void this.captureIfVisible(entry)
      }),
      options.settings.subscribe(() => {
        if (!this.options.isEnabled()) this.cache.clear()
      })
    )
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private async captureIfVisible(entry: Im3PageEntry): Promise<void> {
    if (entry.wc.isDestroyed() || this.isDisposed()) return
    const presentation = await this.options.registry.presentation(entry)
    if (presentation.state !== 'visible' || this.isDisposed() || !this.options.isEnabled()) return
    await this.captureOne(entry, true)
  }

  private putCache(page: string, jpeg: Uint8Array): CachedThumb {
    const entry: CachedThumb = { jpeg, capturedAt: this.now() }
    this.cache.delete(page)
    this.cache.set(page, entry)
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    return entry
  }

  private async captureOne(entry: Im3PageEntry, respectThrottle: boolean): Promise<CachedThumb | undefined> {
    if (this.disposed || !this.options.isEnabled()) return undefined
    const wc = entry.wc
    if (wc.isDestroyed()) return undefined
    const existing = this.cache.get(entry.page)
    if (respectThrottle && existing && this.now() - existing.capturedAt < VISIBLE_MIN_INTERVAL_MS) {
      return existing
    }
    if (this.pendingCapture.has(wc)) return existing
    this.pendingCapture.add(wc)

    let timer: ReturnType<typeof setTimeout> | undefined
    const task = Promise.resolve()
      .then(() => wc.capturePage())
      .finally(() => {
        this.pendingCapture.delete(wc)
      })
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('capture timeout')), CAPTURE_TIMEOUT_MS)
      })
      const img = await Promise.race([task, timeout])
      if (this.isDisposed() || !this.options.isEnabled() || img.isEmpty()) return this.cache.get(entry.page)
      const size = img.getSize()
      const scaled = size.width > THUMB_MAX_WIDTH
        ? img.resize({ width: THUMB_MAX_WIDTH, quality: 'good' })
        : img
      const buf = scaled.toJPEG(THUMB_JPEG_QUALITY)
      if (buf.length === 0) return this.cache.get(entry.page)
      // 拷贝为独立 Uint8Array，避免暴露 Node Buffer 共享池切片。
      return this.putCache(entry.page, new Uint8Array(buf))
    } catch {
      return this.cache.get(entry.page)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async runWithConcurrency<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0
    const runners = Array.from({ length: Math.min(MAX_CONCURRENCY, items.length) }, async () => {
      while (cursor < items.length) {
        const current = items[cursor++]
        if (current !== undefined) await worker(current)
      }
    })
    await Promise.all(runners)
  }

  async list(params: Im3PagesListParams = {}): Promise<Im3PagesListResult> {
    if (this.disposed || !this.options.isEnabled()) {
      this.cache.clear()
      return { allowed: false, reason: '已关闭 IM3 业务页操作，请在设置 → 浏览器中开启', items: [] }
    }
    const rows = await this.options.registry.listForPreview()
    if (this.isDisposed() || !this.options.isEnabled()) {
      this.cache.clear()
      return { allowed: false, reason: '已关闭 IM3 业务页操作，请在设置 → 浏览器中开启', items: [] }
    }

    const targets = rows.filter(row => {
      if (params.refresh !== undefined) return row.entry.page === params.refresh
      if (params.refreshAll === true) return true
      return row.visible
    })

    await this.runWithConcurrency(targets, async row => {
      const throttle = params.refresh === undefined && params.refreshAll !== true
      await this.captureOne(row.entry, throttle)
    })

    const livePages = new Set(rows.map(row => row.entry.page))
    for (const cachedPage of [...this.cache.keys()]) {
      if (!livePages.has(cachedPage)) this.cache.delete(cachedPage)
    }

    const items: Im3PagePreviewItem[] = rows.map(row => {
      const sanitizedUrl = stripUrlSensitiveQuery(row.entry.wc.getURL())
      const title = safeLabel(row.entry.wc.getTitle() || sanitizedUrl, 120)
      const cached = this.cache.get(row.entry.page)
      const state = row.visible ? 'visible' : 'background'
      return {
        page: row.entry.page,
        title,
        url: sanitizedUrl.slice(0, 2048),
        container: row.entry.container,
        state,
        busy: row.busy,
        ...(cached && {
          capturedAt: cached.capturedAt,
          stale: state === 'background',
          jpeg: cached.jpeg
        })
      }
    })

    return { allowed: true, items }
  }

  async present(page: string): Promise<Im3PagesPresentResult> {
    if (this.disposed || !this.options.isEnabled()) {
      return { displayed: false, reason: '已关闭 IM3 业务页操作，请在设置 → 浏览器中开启' }
    }
    const entry = await this.options.registry.resolve(page)
    if (!entry) {
      return { displayed: false, reason: '目标页面已关闭或不可用，请刷新列表' }
    }
    return this.options.registry.present(entry)
  }

  cacheSize(): number {
    return this.cache.size
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const cleanup of this.cleanups.splice(0).reverse()) cleanup()
    this.cache.clear()
  }
}
