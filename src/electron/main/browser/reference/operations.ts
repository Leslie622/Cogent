/** 每个 guest 同时只有一个点选或回跳占用。窗口、租约与文档撤销都在 Main 释放资源。 */
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserReferenceEvent, ReferencePoint, WebReferenceSource, WebSelection } from '../../../../shared/browser/reference'
import type { Tab } from '../state'
import { FrameLayout } from '../inspection/frames'
import { ReferenceIdentity } from '../inspection/identity'
import { GuestInspector } from '../inspection/inspector'
import { ReferenceLocator } from '../inspection/locator'
import { SelectionReader } from './selection'

type End = (tab: Tab, event: BrowserReferenceEvent) => void
interface Operation {
  key: string
  mode: 'pick' | 'reveal'
  ready: Promise<FrameLayout>
  assert: () => void
  cleanup: () => void
  busy: boolean
  locator?: ReferenceLocator
  source?: string
}
const pickLifetime = 5 * 60_000
const candidateLifetime = 90_000

export class BrowserReferenceOperations {
  private readonly operations = new Map<Tab, Operation>()
  constructor(private readonly send: End) {}

  private open(tab: Tab, guest: WebContents, window: BrowserWindow, key: string, mode: Operation['mode'], check: () => void): Operation {
    check()
    tab.control?.cancel('正在点选引用')
    this.cancel(tab, '网页引用已由新操作替换')
    const cancel = (reason: string) => { if (this.operations.get(tab) === op) this.cancel(tab, reason) }
    const inspector = new GuestInspector(guest, cancel)
    const blur = () => cancel('窗口已失去焦点')
    const hidden = () => cancel('窗口已隐藏')
    const block = (event: Electron.Event) => event.preventDefault()
    const protectFocus = () => { if (!tab.owner.isDestroyed()) tab.owner.focus() }
    const release = () => {
      clearTimeout(timer)
      window.removeListener('blur', blur)
      window.removeListener('hide', hidden)
      window.removeListener('minimize', hidden)
      if (!guest.isDestroyed() && mode === 'pick') {
        guest.removeListener('before-mouse-event', block)
        guest.removeListener('before-input-event', block)
        guest.removeListener('focus', protectFocus)
      }
      inspector.close()
    }
    const timer = setTimeout(() => cancel('网页引用已超时，请重新选取'), mode === 'pick' ? pickLifetime : candidateLifetime)
    const assert = () => {
      if (this.operations.get(tab) !== op) throw new Error('网页引用已结束')
      check()
    }
    const ready = Promise.resolve().then(async () => {
      assert()
      const world = await inspector.start()
      assert()
      const layout = new FrameLayout(inspector, world)
      await layout.root()
      assert()
      return layout
    })
    const op: Operation = { key, mode, ready, assert, cleanup: release, busy: false }
    this.operations.set(tab, op)
    window.on('blur', blur)
    window.on('hide', hidden)
    window.on('minimize', hidden)
    if (mode === 'pick') {
      guest.prependListener('before-mouse-event', block)
      guest.prependListener('before-input-event', block)
      guest.on('focus', protectFocus)
      if (guest.isFocused()) protectFocus()
    }
    return op
  }

  async start(tab: Tab, guest: WebContents, window: BrowserWindow, key: string, check: () => void) {
    const op = this.open(tab, guest, window, key, 'pick', check)
    try { await op.ready }
    catch (error) { if (this.operations.get(tab) === op) this.cancel(tab); throw error }
  }

  private async run<T>(tab: Tab, guest: WebContents, key: string, use: (reader: SelectionReader) => Promise<T>): Promise<T> {
    const op = this.operations.get(tab)
    if (!op || op.key !== key || op.mode !== 'pick') throw new Error('网页选择已结束，请重新开启')
    if (op.busy) throw new Error('正在读取网页，请稍候')
    op.assert()
    op.busy = true
    try {
      const layout = await op.ready
      op.assert()
      const generation = layout.inspector.generation
      const view = tab.state.referenceView!
      const reader = new SelectionReader(guest, tab.state.tabId, view, layout, new ReferenceIdentity(view), op.assert)
      const result = await use(reader)
      op.assert()
      if (generation !== layout.inspector.generation) throw new Error('网页框架已变化，请重新选取')
      return result
    } finally { op.busy = false }
  }

  hit(tab: Tab, guest: WebContents, key: string, point: ReferencePoint, level: number, press?: true) {
    return this.run(tab, guest, key, reader => reader.hit(point, level, press))
  }
  range(tab: Tab, guest: WebContents, key: string, from: ReferencePoint, to: ReferencePoint) {
    return this.run(tab, guest, key, reader => reader.textRange(from, to))
  }
  next(tab: Tab, guest: WebContents, key: string, point: ReferencePoint | undefined, direction: -1 | 1, level: number) {
    return this.run(tab, guest, key, reader => reader.next(point, direction, level))
  }
  scroll(tab: Tab, guest: WebContents, key: string, point: ReferencePoint, x: number, y: number) {
    return this.run(tab, guest, key, reader => reader.scroll(point, x, y))
  }
  capture(tab: Tab, guest: WebContents, key: string, selection: WebSelection) {
    return this.run(tab, guest, key, reader => reader.capture(selection))
  }
  async reveal(tab: Tab, guest: WebContents, window: BrowserWindow, key: string, source: WebReferenceSource, candidate: string | undefined, check: () => void) {
    const fingerprint = JSON.stringify(source)
    const prev = this.operations.get(tab)
    const existing = prev?.mode === 'reveal' && prev.key === key && prev.source === fingerprint ? prev : undefined
    if (candidate !== undefined && existing === undefined) throw new Error('定位候选已失效，请重新查找')
    const op = existing ?? this.open(tab, guest, window, key, 'reveal', check)
    if (op.busy) throw new Error('正在查找原处，请稍候')
    op.source = fingerprint
    op.busy = true
    let keep = false
    try {
      const layout = await op.ready
      op.assert()
      op.locator ??= new ReferenceLocator(layout, new ReferenceIdentity(source.viewId), op.assert)
      const result = await op.locator.locate(source, candidate)
      op.assert()
      keep = result.status === 'candidates' || result.status === 'changed'
      return result
    } finally {
      op.busy = false
      if (!keep && this.operations.get(tab) === op) this.cancel(tab)
    }
  }
  ownsInput(tab: Tab) { return this.operations.get(tab)?.mode === 'pick' }
  end(tab: Tab, key: string) { if (this.operations.get(tab)?.key === key) this.cancel(tab) }
  cancel(tab: Tab, reason?: string) {
    const op = this.operations.get(tab)
    if (!op) return
    this.operations.delete(tab)
    op.cleanup()
    if (reason) this.send(tab, { type: 'reference-ended', lease: tab.state.lease, scopeId: tab.state.scopeId,
      tabId: tab.state.tabId, operation: op.key, reason })
  }
}
