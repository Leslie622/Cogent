/** 原生选择器是唯一文件来源。保留选中的本地版本直到对应文档离开。 */
import { createWriteStream } from 'node:fs'
import { mkdtemp, open, rmdir, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { BrowserWindow, OpenDialogOptions, WebContents } from 'electron'
import { SENSITIVE_FILE_PART } from '../../../../shared/files'
import { localRealpath } from '../../../../node/local-path'
import { showOpenDialog } from '../../application/dialogs'
import { ControlError } from './targets'

const extensionsByMime: Record<string, readonly string[]> = {
  'text/plain': ['txt'], 'text/csv': ['csv'], 'application/pdf': ['pdf'], 'application/json': ['json'],
  'image/png': ['png'], 'image/jpeg': ['jpeg', 'jpg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
  'image/*': ['png', 'jpeg', 'jpg', 'gif', 'webp', 'bmp', 'avif', 'svg', 'tiff']
}

export async function pickUpload(window: BrowserWindow, site: string, accept: string, signal: AbortSignal) {
  const entries = accept.toLowerCase().split(',').map(part => part.trim()).filter(Boolean)
  const mapped = entries.map(part => /^\.[a-z0-9]+$/i.test(part) ? [part.slice(1)] : extensionsByMime[part] ?? [])
  // 若存在未枚举 MIME（如 application/*），降级为允许用户自选文件，不再直接拒开选择器。
  const hasUnknown = mapped.some(list => list.length === 0)
  const extensions = hasUnknown ? [] : [...new Set(mapped.flat())]
  const options: OpenDialogOptions = { title: '选择上传至 ' + site + ' 的文件', properties: ['openFile'],
    ...(extensions.length ? { filters: [{ name: '网页允许的文件', extensions }] } : {}) }
  const choice = await showOpenDialog(window, options)
  signal.throwIfAborted()
  if (choice.canceled) return
  const selected = choice.filePaths.at(0)
  if (!selected || choice.filePaths.length !== 1) throw new ControlError('请选择一个文件')
  if (extensions.length && !extensions.includes(extname(selected).slice(1).toLowerCase()))
    throw new ControlError('文件类型与网页要求不一致')
  const real = await localRealpath(selected, path => {
    if (path.split(/[\\/]+/u).some(part => SENSITIVE_FILE_PART.test(part))) throw new ControlError('请在网页中手动处理敏感文件')
  })
  signal.throwIfAborted()
  const file = await open(real, 'r')
  let cleanup: (() => Promise<void>) | undefined
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile()) throw new ControlError('请选择可读取的普通文件')
    const directory = await mkdtemp(join(tmpdir(), 'cogent-upload-'))
    const path = join(directory, basename(selected))
    cleanup = async () => {
      await unlink(path).catch(() => {})
      await rmdir(directory).catch(() => {})
    }
    await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
    const after = await file.stat({ bigint: true })
    const current = await stat(real, { bigint: true })
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs ||
        current.ino !== after.ino || current.dev !== after.dev || current.mtimeNs !== after.mtimeNs)
      throw new ControlError('选择后文件版本已变化，请重新选择')
    return { path, name: basename(selected), size: Number(after.size), cleanup }
  } catch (error) {
    await cleanup?.()
    throw error
  } finally { await file.close() }
}

export function retainUpload(guest: WebContents, cleanup: () => Promise<void>) {
  const release = () => {
    guest.removeListener('did-start-navigation', navigation)
    guest.removeListener('destroyed', release)
    void cleanup()
  }
  function navigation(_event: Electron.Event, _url: string, inPlace: boolean) {
    if (!inPlace) release()
  }
  guest.on('did-start-navigation', navigation)
  guest.once('destroyed', release)
}
