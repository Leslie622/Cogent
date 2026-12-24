/** P5.4 缩略图采集与 LRU 缓存单测：开关门禁、仅自动抓可见页、后台缓存与手动刷新、销毁与关态清空。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { BrowserSettings } from '../../../../../src/electron/main/browser/settings'
import { Im3Thumbnails } from '../../../../../src/electron/main/browser/im3/thumbnails'
import type { Im3PageEntry, Im3PageRegistry } from '../../../../../src/electron/main/browser/im3/discovery'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeEntry(page: string, id: number, url: string, title: string, jpegBytes = [0xff, 0xd8, 0xff, 0xd9]) {
  const capturePage = vi.fn(() => Promise.resolve({
    isEmpty: () => false,
    getSize: () => ({ width: 800, height: 500 }),
    resize: () => ({
      toJPEG: () => Buffer.from(jpegBytes)
    }),
    toJPEG: () => Buffer.from(jpegBytes)
  }))
  const wc = {
    id,
    getURL: () => url,
    getTitle: () => title,
    isDestroyed: () => false,
    capturePage
  } as unknown as WebContents
  const entry: Im3PageEntry = {
    page,
    wc,
    id: `im3-${id}`,
    wcId: id,
    container: 'main',
    document: 1,
    lastActiveAt: 1,
    hasNativeBridge: true
  }
  return { entry, capturePage }
}

function makeFakeRegistry(rows: Array<{ entry: Im3PageEntry; active: boolean; visible: boolean; busy: boolean }>) {
  const destroyed = new Set<(page: string) => void>()
  const frameHints = new Set<(entry: Im3PageEntry) => void>()
  const registry = {
    listForPreview: vi.fn(() => Promise.resolve(rows)),
    presentation: vi.fn((entry: Im3PageEntry) => {
      const hit = rows.find(r => r.entry === entry)
      return Promise.resolve({ state: hit?.visible ? 'visible' as const : 'background' as const })
    }),
    resolve: vi.fn((page: string) => Promise.resolve(rows.find(r => r.entry.page === page)?.entry)),
    present: vi.fn(() => Promise.resolve({ displayed: true })),
    onPageDestroyed: (fn: (page: string) => void) => {
      destroyed.add(fn)
      return () => { destroyed.delete(fn) }
    },
    onFrameHint: (fn: (entry: Im3PageEntry) => void) => {
      frameHints.add(fn)
      return () => { frameHints.delete(fn) }
    },
    emitDestroyed: (page: string) => { for (const fn of destroyed) fn(page) },
    emitFrameHint: (entry: Im3PageEntry) => { for (const fn of frameHints) fn(entry) }
  }
  return registry as unknown as Im3PageRegistry & {
    emitDestroyed: (page: string) => void
    emitFrameHint: (entry: Im3PageEntry) => void
  }
}

describe('P5.4 Im3Thumbnails', () => {
  it('默认关闭时不调用 capturePage，关闭开关时立即清空缓存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogent-thumb-'))
    tempDirs.push(dir)
    const settings = new BrowserSettings(dir)
    const vis = makeEntry('page:a', 1, 'http://127.0.0.1/a?access_token=SECRET', '页面A')
    const rows = [{ entry: vis.entry, active: true, visible: true, busy: false }]
    const registry = makeFakeRegistry(rows)
    const thumbs = new Im3Thumbnails({
      registry,
      settings,
      isEnabled: () => settings.aiControl() && settings.im3Browser()
    })

    const offRes = await thumbs.list()
    expect(offRes.allowed).toBe(false)
    expect(offRes.items).toEqual([])
    expect(vis.capturePage).not.toHaveBeenCalled()

    settings.im3Browser(true)
    const onRes = await thumbs.list()
    expect(onRes.allowed).toBe(true)
    expect(onRes.items).toHaveLength(1)
    expect(onRes.items[0].url).toBe('http://127.0.0.1/a')
    expect(onRes.items[0].jpeg).toBeInstanceOf(Uint8Array)
    expect(onRes.items[0].stale).toBe(false)
    expect(vis.capturePage).toHaveBeenCalledTimes(1)
    expect(thumbs.cacheSize()).toBe(1)

    settings.im3Browser(false)
    expect(thumbs.cacheSize()).toBe(0)
    thumbs.dispose()
  })

  it('仅自动抓可见页，后台页复用上次缓存标 stale；显式 refresh 才抓后台页；销毁时移除缓存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogent-thumb-vis-'))
    tempDirs.push(dir)
    const settings = new BrowserSettings(dir)
    settings.im3Browser(true)
    const vis = makeEntry('page:vis', 1, 'file:///im3/app/main/index.html', '主窗')
    const bg = makeEntry('page:bg', 2, 'http://127.0.0.1/biz', '报销单')
    const rows = [
      { entry: vis.entry, active: true, visible: true, busy: false },
      { entry: bg.entry, active: false, visible: false, busy: false }
    ]
    const registry = makeFakeRegistry(rows)
    let clock = 1000
    const thumbs = new Im3Thumbnails({
      registry,
      settings,
      isEnabled: () => true,
      now: () => clock
    })

    const first = await thumbs.list()
    expect(vis.capturePage).toHaveBeenCalledTimes(1)
    expect(bg.capturePage).not.toHaveBeenCalled()
    expect(first.items.find(i => i.page === 'page:bg')?.jpeg).toBeUndefined()

    // 手动刷新后台页一次
    clock += 1000
    const manual = await thumbs.list({ refresh: 'page:bg' })
    expect(bg.capturePage).toHaveBeenCalledTimes(1)
    const bgItem = manual.items.find(i => i.page === 'page:bg')!
    expect(bgItem.jpeg).toBeInstanceOf(Uint8Array)
    expect(bgItem.stale).toBe(true)

    // 帧提示：后台页忽略，可见页节流后抓取
    registry.emitFrameHint(bg.entry)
    await Promise.resolve()
    expect(bg.capturePage).toHaveBeenCalledTimes(1)

    clock += 1000
    registry.emitFrameHint(vis.entry)
    await new Promise(r => setTimeout(r, 10))
    expect(vis.capturePage).toHaveBeenCalledTimes(2)

    // 页面销毁清理缓存
    registry.emitDestroyed('page:bg')
    expect(thumbs.cacheSize()).toBe(1)
    thumbs.dispose()
  })
})
