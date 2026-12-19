/** 原生选择的短期能力：绑定主窗文档、草稿和 Host 代次；不接受 renderer 自报任意文件路径。 */
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { localRealpath } from '../../../node/local-path'
import { attachmentMime, type AttachmentRef, type NativeAttachmentSelection } from '../../../shared/attachments'
import type { HostManager } from '../host/manager'
import { captureCaller } from './trusted'

interface Selection {
  draftId: string
  contents: WebContents
  generation: number
  check: () => void
  path: string
  realPath: string
  size: number
  mtimeMs: number
  dev: number
  ino: number
  expires: number
  operationId?: string
}
export function attachmentDraftId(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(raw)) throw new Error('附件草稿 id 不合法')
  return raw
}
export class AttachmentSelections {
  private readonly selections = new Map<string, Selection>()
  private readonly observed = new WeakSet<WebContents>()
  constructor(private readonly host: HostManager) {}

  private observe(contents: WebContents): void {
    if (this.observed.has(contents)) return
    this.observed.add(contents)
    const revoke = (): void => {
      for (const [id, entry] of this.selections) if (entry.contents === contents) this.revoke(id, entry)
    }
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) revoke() })
    contents.on('render-process-gone', revoke)
    contents.once('destroyed', revoke)
  }
  private revoke(id: string, entry: Selection): void {
    this.selections.delete(id)
    if (entry.operationId !== undefined) void this.host.cleanupAttachmentImport(entry.generation, { operationId: entry.operationId })
      .catch(error => console.error('[main] 附件导入撤销失败:', error))
  }
  async issue(event: IpcMainInvokeEvent, draftId: string, path: string): Promise<NativeAttachmentSelection> {
    attachmentDraftId(draftId)
    const check = captureCaller(event, ['main']), generation = this.host.getGeneration()
    this.observe(event.sender)
    for (const [id, entry] of this.selections) {
      if (entry.expires < Date.now() || entry.generation !== generation) this.revoke(id, entry)
    }
    const realPath = await localRealpath(path), info = await stat(realPath)
    check()
    if (generation !== this.host.getGeneration()) throw new Error('Host 已重启，请重新选择附件')
    if (info.isDirectory()) {
      const ref = await this.host.requestAtGeneration('attachments.registerDirectory', { draftId, path, expectedRealPath: realPath }, generation)
      try {
        check()
        if (generation !== this.host.getGeneration()) throw new Error('Host 已重启，请重新选择文件夹')
      } catch (error) {
        await this.host.cleanupAttachmentImport(generation, { directory: { id: ref.id!, draftId } })
        throw error
      }
      return { selectionId: randomUUID(), info: ref }
    }
    if (!info.isFile()) throw new Error('只允许选择普通文件或目录')
    const selectionId = randomUUID()
    this.selections.set(selectionId, { draftId, contents: event.sender, generation, check, path, realPath,
      size: info.size, mtimeMs: info.mtimeMs, dev: info.dev, ino: info.ino, expires: Date.now() + 30 * 60_000 })
    return { selectionId, info: { name: basename(path), size: info.size, mime: attachmentMime(basename(path)) } }
  }
  private require(event: IpcMainInvokeEvent, draftId: string, id: string): Selection {
    const entry = this.selections.get(id)
    if (!entry || entry.contents !== event.sender || entry.draftId !== draftId || entry.expires < Date.now() ||
        entry.generation !== this.host.getGeneration()) throw new Error('附件选择已失效或不属于当前草稿，请重新选择')
    entry.check()
    return entry
  }
  async import(event: IpcMainInvokeEvent, draftId: string, id: string, operationId: string): Promise<AttachmentRef> {
    if (!/^[a-f0-9-]{36}$/.test(operationId)) throw new Error('附件导入身份不合法')
    const entry = this.require(event, draftId, id)
    if (entry.operationId !== undefined) throw new Error('该附件正在导入')
    // 首个 await 前预留，避免同一选择凭证同时开启两个副本。
    entry.operationId = operationId
    try {
      const realPath = await localRealpath(entry.path), current = await stat(realPath)
      entry.check()
      this.require(event, draftId, id)
      if (realPath !== entry.realPath || !current.isFile() || current.size !== entry.size || current.mtimeMs !== entry.mtimeMs ||
          current.dev !== entry.dev || current.ino !== entry.ino) throw new Error('文件在选择后已变化，请重新选择')
      const ref = await this.host.requestAtGeneration('attachments.importPath', { path: entry.realPath, operationId, draftId }, entry.generation)
      try { this.require(event, draftId, id) }
      catch (error) { await this.host.cleanupAttachmentImport(entry.generation, { attachmentId: ref.id }); throw error }
      this.selections.delete(id)
      return ref
    } finally { entry.operationId = undefined }
  }
  release(event: IpcMainInvokeEvent, draftId: string, id: string): void {
    const entry = this.selections.get(id)
    if (!entry) return
    this.require(event, draftId, id)
    this.revoke(id, entry)
  }
}
