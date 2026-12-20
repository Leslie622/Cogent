/** 文档沙箱只响应父窗发起的选区和回跳请求。 */
import { parseFileReferenceTarget, type FileReferenceSource, type RegionReferenceTarget } from '@shared/workspace-context'
import type { Box } from '../region-geometry'

export type OfficeTarget = Extract<FileReferenceSource['target'], { kind: 'cells' }> |
  (Extract<FileReferenceSource['target'], { start: number }> & { kind: 'office-text' | 'slide-text' })
export type OfficeMaterial = { target: OfficeTarget; excerpt: string }
type Command = { method: 'read' } | { method: 'reveal'; target: OfficeTarget; excerpt: string } | { method: 'reveal-word-text'; excerpt: string } |
  { method: 'measure-slide'; target?: RegionReferenceTarget }

export interface SlideMeasurement {
  page: number
  revision: number
  bounds: Box
  visible: Box
  width: number
  height: number
}

export function parseSlideMeasurement(raw: unknown): SlideMeasurement {
  if (raw === null || typeof raw !== 'object') throw new Error('幻灯片画面不可用')
  const value = raw as Partial<SlideMeasurement>
  if (![value.page, value.revision, value.width, value.height].every(part =>
    typeof part === 'number' && Number.isSafeInteger(part) && part > 0 && part <= 1_000_000))
    throw new Error('幻灯片范围无法核实')
  for (const rawBounds of [value.bounds, value.visible] as unknown[]) {
    if (rawBounds === null || typeof rawBounds !== 'object') throw new Error('幻灯片范围无法核实')
    const bounds = rawBounds as Box
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(part => typeof part === 'number' && Number.isFinite(part) && Math.abs(part) <= 1_000_000) ||
      bounds.width <= 0 || bounds.height <= 0) throw new Error('幻灯片范围无法核实')
  }
  return value as SlideMeasurement
}

export function officeTarget(value: unknown): OfficeTarget | undefined {
  const target = parseFileReferenceTarget(value)
  if (target?.kind === 'cells') return target
  if (target?.kind === 'office-text' || target?.kind === 'slide-text') return { ...target, kind: target.kind }
}

export function officeMaterial(value: unknown): OfficeMaterial {
  if (typeof value !== 'object' || value === null) throw new Error('文档选区不可用')
  const record = value as Record<string, unknown>
  const target = officeTarget(record.target)
  if (target === undefined || typeof record.excerpt !== 'string' || record.excerpt.length > 64 * 1024)
    throw new Error('文档选区超出允许范围')
  return { target, excerpt: record.excerpt }
}

export interface OfficeReferenceView {
  read: (signal: AbortSignal) => OfficeMaterial | Promise<OfficeMaterial>
  reveal: (target: OfficeTarget, excerpt: string, signal: AbortSignal) => Promise<void>
  revealWordText?: (excerpt: string, signal: AbortSignal) => Promise<void>
  measureSlide?: (signal: AbortSignal, target?: RegionReferenceTarget) => Promise<SlideMeasurement>
}

export class OfficeReferenceClient {
  private pending = new Map<string, { finish: (ok: boolean, result: unknown) => void; cancel: () => void }>()

  constructor(private getPort: () => MessagePort | null) {}

  request(command: Command, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    const port = this.getPort()
    if (port === null) return Promise.reject(new Error('文档预览尚未就绪'))
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const finish = (ok: boolean, result: unknown) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (this.getPort() !== port) reject(new Error('文档预览已变化'))
        else if (ok) resolve(result)
        else reject(new Error(typeof result === 'string' ? result : '文档预览已变化'))
      }
      const cancel = () => {
        finish(false, '文档选区操作已取消')
        if (this.getPort() === port) {
          try { port.postMessage({ type: 'reference-cancel', id }) }
          catch { /* 端口已关闭，父窗待答已清理。 */ }
        }
      }
      const timer = setTimeout(cancel, 4500)
      this.pending.set(id, { finish, cancel })
      signal?.addEventListener('abort', cancel, { once: true })
      try { port.postMessage({ type: 'reference', id, ...command }) }
      catch (error) { finish(false, error instanceof Error ? error.message : undefined) }
    })
  }

  receive(data: Record<string, unknown>): void {
    if (typeof data.id === 'string' && typeof data.ok === 'boolean')
      this.pending.get(data.id)?.finish(data.ok, data.value)
  }

  close(): void {
    for (const { cancel } of this.pending.values()) cancel()
  }
}

export class OfficeReferenceSurface {
  private view: OfficeReferenceView | undefined
  private active = false
  private work: { id: string; controller: AbortController } | undefined

  constructor(private port: MessagePort) {}

  bind(view: OfficeReferenceView): () => void {
    this.cancel()
    this.view = view
    this.port.postMessage({ type: 'reference-ready' })
    return () => { if (this.view === view) { this.view = undefined; this.cancel() } }
  }

  setActive(active: boolean): void {
    this.active = active
    if (!active) this.cancel()
  }

  private cancel() {
    this.work?.controller.abort()
  }

  receive(data: Record<string, unknown>): void {
    const id = data.id
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return
    if (data.type === 'reference-cancel') { if (this.work?.id === id) this.cancel(); return }
    if (data.type !== 'reference' || this.work?.id === id) return
    const reply = (ok: boolean, value?: unknown) => this.port.postMessage({ type: 'reference-result', id, ok, value })
    const view = this.view
    if (!this.active || view === undefined) { reply(false, '文档选区尚未就绪'); return }
    if (this.work !== undefined) { reply(false, '上一笔文档选区操作仍在进行'); return }
    const controller = new AbortController()
    const job = { id, controller }
    this.work = job
    const run = async () => {
      if (data.method === 'read') return view.read(controller.signal)
      if (data.method === 'measure-slide' && view.measureSlide !== undefined) {
        const target = data.target === undefined ? undefined : parseFileReferenceTarget(data.target)
        if (data.target !== undefined && (target?.kind !== 'region' || target.surface !== 'slide'))
          throw new Error('幻灯片区域参数无效')
        return view.measureSlide(controller.signal, target?.kind === 'region' ? target : undefined)
      }
      if (data.method === 'reveal-word-text' && view.revealWordText !== undefined && typeof data.excerpt === 'string' && data.excerpt.length <= 64 * 1024)
        return view.revealWordText(data.excerpt, controller.signal)
      const target = officeTarget(data.target)
      if (data.method !== 'reveal' || target === undefined || typeof data.excerpt !== 'string' || data.excerpt.length > 64 * 1024)
        throw new Error('文档定位参数无效')
      await view.reveal(target, data.excerpt, controller.signal)
    }
    void run().then(value => {
      if (!controller.signal.aborted) reply(true, value)
    }, (cause: unknown) => {
      if (!controller.signal.aborted) reply(false, cause instanceof Error ? cause.message.slice(0, 180) : '文档选区不可用')
    }).finally(() => { if (this.work === job) this.work = undefined })
  }
}
