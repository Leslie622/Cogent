import { showOpenDialog, showSaveDialog } from '../application/dialogs'
/** 用户手势触发的文件选择/剪贴板/预览；只允许按附件 id 读取受管原件。 */
import { handleTrusted, checkCurrentCaller } from './trusted'
import { clipboard, nativeImage, shell } from 'electron'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { copyFile, open, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { IPC } from '../../../shared/ipc'
import type { IpcDeps } from './context'
import { nativeWindow } from './context'
import { AttachmentSelections, attachmentDraftId } from './attachment-selections'
import { ATTACHMENT_LIMITS, attachmentMime, isDirectoryOwner, type NativeAttachmentSelection } from '../../../shared/attachments'
import { localRealpath } from '../../../node/local-path'

export function registerAttachmentIpc(deps: IpcDeps): void {
  const { host } = deps
  const selections = new AttachmentSelections(host)
  const selected = async (event: IpcMainInvokeEvent, draftId: string, paths: string[], generation: number): Promise<NativeAttachmentSelection[]> => {
    const result: NativeAttachmentSelection[] = []
    for (const path of paths) {
      checkCurrentCaller()
      if (generation !== host.getGeneration()) throw new Error('Host 已重启，请重新选择附件')
      try { result.push(await selections.issue(event, draftId, path)) }
      catch (error) {
        checkCurrentCaller()
        if (generation !== host.getGeneration()) throw error
        const name = basename(path)
        result.push({ selectionId: crypto.randomUUID(), info: { name, size: 0, mime: attachmentMime(name) }, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return result
  }
  handleTrusted(IPC.attachmentsPick, async (event, raw: unknown) => {
    const draftId = attachmentDraftId(raw), generation = host.getGeneration()
    const parent = nativeWindow(deps)
    const options = { title: '添加图片或文件', properties: ['openFile' as const, 'multiSelections' as const] }
    const result = parent === null ? await showOpenDialog(options) : await showOpenDialog(parent, options)
    return selected(event, draftId, result.canceled ? [] : result.filePaths, generation)
  })
  handleTrusted(IPC.attachmentsPickDirectory, async (event, raw: unknown) => {
    const draftId = attachmentDraftId(raw), generation = host.getGeneration()
    const parent = nativeWindow(deps), options = { title: '引用文件夹', properties: ['openDirectory' as const] }
    const result = parent === null ? await showOpenDialog(options) : await showOpenDialog(parent, options)
    return selected(event, draftId, result.canceled ? [] : result.filePaths, generation)
  })
  handleTrusted(IPC.attachmentsClipboard, async (event, raw: unknown) => {
    const draftId = attachmentDraftId(raw), generation = host.getGeneration()
    if (process.platform === 'win32') {
      // 固定脚本，不把文件名拼进命令；STA 是 Windows Clipboard 的真实要求。
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command',
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); Add-Type -AssemblyName System.Windows.Forms; $files = @([System.Windows.Forms.Clipboard]::GetFileDropList()); ConvertTo-Json -Compress -InputObject $files'],
      { windowsHide: true, timeout: 5000, encoding: 'utf8', maxBuffer: 1024 * 1024 })
      const paths: unknown = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
      if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) throw new Error('系统剪贴板未返回文件列表')
      return selected(event, draftId, paths, generation)
    }
    const formats = clipboard.availableFormats()
    const format = formats.find((f) => f === 'x-special/gnome-copied-files' || f === 'text/uri-list')
    if (format === undefined) return []
    const paths = clipboard.readBuffer(format).toString('utf8').split(/\r?\n/)
      .filter((line) => line.startsWith('file://')).map((line) => fileURLToPath(line))
    return selected(event, draftId, paths, generation)
  })
  const selectionParams = (raw: unknown): { draftId: string; selectionId: string; operationId?: string } => {
    const p = raw as { draftId?: unknown; selectionId?: unknown; operationId?: unknown } | null
    if (!p || typeof p.selectionId !== 'string' || (p.operationId !== undefined && typeof p.operationId !== 'string')) throw new Error('附件选择参数不合法')
    return { draftId: attachmentDraftId(p.draftId), selectionId: p.selectionId, operationId: p.operationId }
  }
  handleTrusted(IPC.attachmentsFromFile, async (event, raw: unknown) => {
    const p = raw as { draftId?: unknown; path?: unknown } | null
    if (!p || typeof p.path !== 'string') throw new Error('原生文件参数不合法')
    return selections.issue(event, attachmentDraftId(p.draftId), p.path)
  })
  handleTrusted(IPC.attachmentsImportSelection, (event, raw: unknown) => {
    const p = selectionParams(raw)
    if (p.operationId === undefined) throw new Error('缺少导入身份')
    return selections.import(event, p.draftId, p.selectionId, p.operationId)
  })
  handleTrusted(IPC.attachmentsReleaseSelection, (event, raw: unknown) => {
    const p = selectionParams(raw); selections.release(event, p.draftId, p.selectionId)
  })
  handleTrusted(IPC.attachmentsOpenDirectory, async (_event, raw: unknown) => {
    const p = raw as { id?: unknown; owner?: unknown } | null
    if (!p || typeof p.id !== 'string' || !isDirectoryOwner(p.owner)) throw new Error('文件夹引用身份不合法')
    const generation = host.getGeneration()
    const { path } = await host.requestAtGeneration('attachments.directoryTarget', { id: p.id, owner: p.owner }, generation)
    const real = await localRealpath(path)
    checkCurrentCaller()
    if (real !== path || host.getGeneration() !== generation) throw new Error('文件夹位置或 Host 已变化，请重试')
    const error = await shell.openPath(real)
    return error === '' ? null : error
  })
  const idFrom = (raw: unknown): { id: string; thumbnail?: boolean; action?: 'reveal' | 'save' } => {
    if (typeof raw !== 'object' || raw === null) throw new Error('附件参数必须是对象')
    const p = raw as { id?: unknown; thumbnail?: unknown; action?: unknown }
    if (typeof p.id !== 'string' || !/^[a-f0-9-]{36}$/.test(p.id) ||
      (p.thumbnail !== undefined && typeof p.thumbnail !== 'boolean') ||
      (p.action !== undefined && p.action !== 'reveal' && p.action !== 'save')) throw new Error('附件参数不合法')
    return p as { id: string; thumbnail?: boolean; action?: 'reveal' | 'save' }
  }
  handleTrusted(IPC.attachmentsPreview, async (_event, raw: unknown) => {
    const p = idFrom(raw)
    const { ref, path } = await host.request('attachments.resolve', { id: p.id })
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref.mime) || ref.size > 20 * 1024 * 1024) throw new Error('该附件不能作为图片预览')
    if (p.thumbnail) {
      const thumbnail = await nativeImage.createThumbnailFromPath(path, { width: 240, height: 240 })
      return thumbnail.toDataURL()
    }
    return `data:${ref.mime};base64,${(await readFile(path)).toString('base64')}`
  })
  /** 附件预览页读取原件：只按受管 id + 块偏移，不接收路径；每块不超过导入分片上限。 */
  handleTrusted(IPC.attachmentsRead, async (_event, raw: unknown) => {
    const p = raw as { id?: unknown; offset?: unknown; length?: unknown } | null
    if (p === null || typeof p !== 'object' || typeof p.id !== 'string' || !/^[a-f0-9-]{36}$/.test(p.id) ||
      typeof p.offset !== 'number' || !Number.isSafeInteger(p.offset) || p.offset < 0 ||
      typeof p.length !== 'number' || !Number.isSafeInteger(p.length) || p.length < 1 || p.length > ATTACHMENT_LIMITS.chunkBytes) throw new Error('附件读取参数不合法')
    const { ref, path } = await host.request('attachments.resolve', { id: p.id })
    const start = Math.min(p.offset, ref.size)
    const length = Math.min(p.length, ref.size - start)
    if (length <= 0) return { base64: '', nextOffset: start, done: true }
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(buffer, 0, length, start)
      const nextOffset = start + bytesRead
      return { base64: buffer.subarray(0, bytesRead).toString('base64'), nextOffset, done: nextOffset >= ref.size }
    } finally { await file.close() }
  })
  handleTrusted(IPC.attachmentsAction, async (_event, raw: unknown) => {
    const p = idFrom(raw)
    if (p.action === undefined) throw new Error('缺少附件操作')
    const { ref, path } = await host.request('attachments.resolve', { id: p.id })
    checkCurrentCaller()
    if (p.action === 'reveal') { shell.showItemInFolder(path); return { canceled: false } }
    const result = await showSaveDialog({ title: '另存附件', defaultPath: ref.name })
    checkCurrentCaller()
    if (!result.canceled) await copyFile(path, result.filePath)
    return { canceled: result.canceled }
  })
}
