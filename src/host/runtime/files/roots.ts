/** 工作区预览根的真实位置旁表；旧声明在首次受控使用时固定，重启不会重新授信换过的链接。 */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { statSync } from 'node:fs'
import { assertLocalPath, localRealpathSync } from '../../../node/local-path'
import type { StorageDriver } from '../../storage'
import type { FileSourceRoot } from './sources'

const canonical = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
export class FileRootRegistry {
  constructor(private readonly storage: StorageDriver) {}
  root(path: string): FileSourceRoot {
    return { path, kind: 'directory', target: () => this.target(path) }
  }
  /** 新声明有实际目录时立即固定；暂离线目录可保存，恢复后首次使用再核。 */
  remember(paths: string[]): void {
    for (const path of paths) {
      try { this.target(path) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
  target(path: string): string {
    assertLocalPath(path)
    const key = canonical(path), id = createHash('sha256').update(key).digest('hex')
    const stored = this.storage.get('file-roots', id)
    if (stored !== null && (stored.version !== 1 || stored.path !== key || typeof stored.realPath !== 'string')) throw new Error('工作区文件根记录损坏')
    const actual = localRealpathSync(path)
    if (!statSync(actual).isDirectory()) throw new Error('工作区文件根已不是目录')
    if (stored !== null && canonical(stored.realPath as string) !== canonical(actual)) throw new Error('工作区文件根的真实位置已变化，请重新选择目录')
    if (stored === null) this.storage.put('file-roots', id, { version: 1, path: key, realPath: actual })
    return actual
  }
}
