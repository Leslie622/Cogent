/** 只处理派生索引及其精确伴随文件；损坏隔离保留，重建旧副本在成功后释放。 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export function isSqliteCorruption(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = error as { code?: unknown; errcode?: unknown }
  return code.code === 'ERR_SQLITE_ERROR' && (code.errcode === 11 || code.errcode === 26)
}

export function isolateIndex(path: string, kind: 'previous' | 'corrupt'): void {
  const suffix = `.${kind}-${Date.now()}-${randomUUID()}`, moved: Array<[string, string]> = []
  try {
    for (const source of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(source)) {
      const target = source + suffix
      renameSync(source, target); moved.push([source, target])
    }
  } catch (error) {
    for (const [source, target] of moved.reverse()) renameSync(target, source)
    throw error
  }
}

export function removePreviousIndexes(path: string): void {
  const directory = dirname(path), base = basename(path)
  for (const name of readdirSync(directory)) {
    if (![base, base + '-wal', base + '-shm'].some(prefix => name.startsWith(prefix + '.previous-'))) continue
    // 兼容旧Date.now格式；不用任意前缀或TTL删除其他文件。
    if (!/\.previous-\d+(?:-[a-f0-9-]{36})?$/.test(name)) continue
    try { rmSync(join(directory, name), { force: true }) }
    catch (error) { process.stderr.write(`[host] 搜索旧派生副本清理失败：${error instanceof Error ? error.message : String(error)}\n`) }
  }
}
