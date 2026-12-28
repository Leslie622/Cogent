/** 同目录随机候选、文件fsync后原子替换；Windows短暂占用有限重试，失败保留原件并清候选。 */
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

export interface AtomicFileOptions { mode?: number }
const retryable = (error: unknown): boolean => process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')

export function writeAtomicFileSync(path: string, content: string | Uint8Array, { mode = 0o600 }: AtomicFileOptions = {}): void {
  const candidate = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const fd = openSync(candidate, 'wx', mode)
    try { writeFileSync(fd, content); fsyncSync(fd) } finally { closeSync(fd) }
    if (process.platform !== 'win32') chmodSync(candidate, mode)
    for (let attempt = 0; ; attempt++) {
      try { renameSync(candidate, path); break }
      catch (error) {
        if (attempt >= 3 || !retryable(error)) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8 * 2 ** attempt)
      }
    }
  } catch (error) { try { rmSync(candidate, { force: true }) } catch { /* 保留发布失败的原始错误 */ } throw error }
}

export async function writeAtomicFile(path: string, content: string | Uint8Array, { mode = 0o600 }: AtomicFileOptions = {}): Promise<void> {
  const candidate = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const file = await open(candidate, 'wx', mode)
    try { await file.writeFile(content); await file.sync(); if (process.platform !== 'win32') await file.chmod(mode) }
    finally { await file.close() }
    for (let attempt = 0; ; attempt++) {
      try { await rename(candidate, path); break }
      catch (error) { if (attempt >= 3 || !retryable(error)) throw error; await delay(8 * 2 ** attempt) }
    }
  } catch (error) { try { await rm(candidate, { force: true }) } catch { /* 不覆盖发布失败 */ } throw error }
}
