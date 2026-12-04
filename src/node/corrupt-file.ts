/** 损坏现场使用不覆盖既有证据的唯一旁置名；业务配置保留原件继续拒启，不静默重建。 */
import { copyFileSync, constants, existsSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
export function preserveCorruptFile(path: string, mode: 'copy' | 'move' = 'copy'): string {
  const target = existsSync(path + '.corrupt') ? `${path}.corrupt.${Date.now()}.${randomUUID()}` : path + '.corrupt'
  if (mode === 'move') renameSync(path, target)
  else copyFileSync(path, target, constants.COPYFILE_EXCL)
  return target
}
