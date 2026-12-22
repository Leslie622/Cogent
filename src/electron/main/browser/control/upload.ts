/** 原生选择与已授权显式路径上传并存，复用同一版本复核与私密临时副本隔离，直到对应文档离开。 */
import { createWriteStream } from 'node:fs'
import { mkdtemp, open, mkdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { BrowserWindow, OpenDialogOptions, WebContents } from 'electron'
import { localRealpath } from '../../../../node/local-path'
import { showOpenDialog } from '../../application/dialogs'
import { ControlError } from './targets'

const extensionsByMime: Record<string, readonly string[]> = {
  'text/plain': ['txt'], 'text/csv': ['csv'], 'application/pdf': ['pdf'], 'application/json': ['json'],
  'image/png': ['png'], 'image/jpeg': ['jpeg', 'jpg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
  'image/*': ['png', 'jpeg', 'jpg', 'gif', 'webp', 'bmp', 'avif', 'svg', 'tiff']
}

export interface StagedUploadFile { path: string; name: string; size: number }
export interface StagedUploadBatch { files: StagedUploadFile[]; totalBytes: number; cleanup: () => Promise<void> }

function acceptExtensions(accept: string): string[] {
  const entries = accept.toLowerCase().split(',').map(part => part.trim()).filter(Boolean)
  const mapped = entries.map(part => /^\.[a-z0-9]+$/i.test(part) ? [part.slice(1)] : extensionsByMime[part] ?? [])
  // 若存在未枚举 MIME（如 application/*），降级为允许用户自选文件，不再直接拒开选择器。
  return mapped.some(list => list.length === 0) ? [] : [...new Set(mapped.flat())]
}

export async function stageUploadFiles(
  selectedPaths: readonly string[],
  accept: string,
  multiple: boolean,
  signal: AbortSignal
): Promise<StagedUploadBatch> {
  if (selectedPaths.length === 0 || selectedPaths.length > 10) {
    throw new ControlError('请选择 1 到 10 个文件')
  }
  if (!multiple && selectedPaths.length !== 1) {
    throw new ControlError('当前文件控件仅支持上传单个文件')
  }
  const extensions = acceptExtensions(accept)
  for (const selected of selectedPaths) {
    if (extensions.length && !extensions.includes(extname(selected).slice(1).toLowerCase())) {
      throw new ControlError(`文件 ${basename(selected)} 类型与网页要求不一致`)
    }
  }
  const directory = await mkdtemp(join(tmpdir(), 'cogent-upload-'))
  const cleanup = () => rm(directory, { recursive: true, force: true }).catch(() => {})
  const files: StagedUploadFile[] = []
  let totalBytes = 0
  try {
    for (let i = 0; i < selectedPaths.length; i++) {
      const selected = selectedPaths[i]
      const real = await localRealpath(selected)
      signal.throwIfAborted()
      const file = await open(real, 'r')
      try {
        const before = await file.stat({ bigint: true })
        if (!before.isFile()) throw new ControlError('请选择可读取的普通文件')
        const slot = join(directory, String(i))
        await mkdir(slot, { mode: 0o700 })
        const name = basename(selected)
        const targetPath = join(slot, name)
        await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(targetPath, { flags: 'wx', mode: 0o600 }), { signal })
        const after = await file.stat({ bigint: true })
        const current = await stat(real, { bigint: true })
        if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs ||
            current.ino !== after.ino || current.dev !== after.dev || current.mtimeNs !== after.mtimeNs) {
          throw new ControlError(`文件 ${name} 在读取期间已变化，请重试`)
        }
        const size = Number(after.size)
        files.push({ path: targetPath, name, size })
        totalBytes += size
      } finally {
        await file.close()
      }
    }
    return { files, totalBytes, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function pickUpload(window: BrowserWindow, site: string, accept: string, multiple: boolean, signal: AbortSignal): Promise<StagedUploadBatch | undefined> {
  const extensions = acceptExtensions(accept)
  const options: OpenDialogOptions = {
    title: '选择上传至 ' + site + ' 的文件',
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
    ...(extensions.length ? { filters: [{ name: '网页允许的文件', extensions }] } : {})
  }
  const choice = await showOpenDialog(window, options)
  signal.throwIfAborted()
  if (choice.canceled) return undefined
  return stageUploadFiles(choice.filePaths, accept, multiple, signal)
}

export async function stageDirectUpload(
  paths: readonly string[],
  accept: string,
  multiple: boolean,
  authorize: (paths: readonly string[]) => Promise<void>,
  signal: AbortSignal
): Promise<StagedUploadBatch> {
  await authorize(paths)
  signal.throwIfAborted()
  return stageUploadFiles(paths, accept, multiple, signal)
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
