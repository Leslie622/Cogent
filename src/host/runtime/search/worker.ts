/** 搜索 worker 独占索引；同步 SQLite 与全文读取不占 Host 的消息/停止事件循环。 */
import { parentPort, workerData } from 'node:worker_threads'
import { join } from 'node:path'
import { SearchDatabase } from './database'
import { isolateIndex, isSqliteCorruption, removePreviousIndexes } from './index-files'
import { loadSearchSource, locateSearchSource, type SearchDescriptor } from './corpus'
import type { SearchPage, SearchQuery } from '../../../shared/session-search'

export interface SearchWorkerRequest { id: number; query?: SearchQuery; descriptors: SearchDescriptor[]; rebuild?: boolean; allowedSessionIds?: string[] }
export type SearchWorkerResponse = { id: number; result: SearchPage | { ok: true } } | { id: number; error: string }
const root = (workerData as { root: string }).root
const path = join(root, 'search', 'sessions-v1.sqlite')
let database: SearchDatabase | undefined
function handle(request: SearchWorkerRequest, repair = true): void {
  try {
    if (request.rebuild) {
      database?.close(); database = undefined
      isolateIndex(path, 'previous')
      parentPort!.postMessage({ id: request.id, result: { ok: true } } satisfies SearchWorkerResponse)
      return
    }
    database ??= new SearchDatabase(path)
    const issues: SearchPage['issues'] = []
    const active = database
    active.batch(() => {
    const known = new Set(request.descriptors.map((descriptor) => descriptor.summary.id))
    for (const summary of active.summaries()) if (!known.has(summary.id)) active.remove(summary.id)
    for (const descriptor of request.descriptors) {
      try {
        const source = locateSearchSource(root, descriptor)
        const changed = active.revision(descriptor.summary.id) !== source.revision
        const loaded = changed ? loadSearchSource(root, descriptor, source) : undefined
        active.replace(descriptor.summary, source.revision, loaded?.documents)
      } catch (error) {
        // 磁盘是信任边界；坏会话显式报不完整，旧索引不得伪装为当前正文。
        if (isSqliteCorruption(error)) throw error
        active.remove(descriptor.summary.id)
        issues.push({ sessionId: descriptor.summary.id, message: error instanceof Error ? error.message : String(error) })
      }
    }
    })
    const result = database.search(request.query!, request.allowedSessionIds)
    const allowed = request.allowedSessionIds === undefined ? undefined : new Set(request.allowedSessionIds)
    result.issues = allowed === undefined ? issues : issues.filter((issue) => allowed.has(issue.sessionId))
    removePreviousIndexes(path)
    parentPort!.postMessage({ id: request.id, result } satisfies SearchWorkerResponse)
  } catch (error) {
    if (repair && isSqliteCorruption(error)) {
      try {
        try { database?.close() } finally { database = undefined }
        isolateIndex(path, 'corrupt')
        process.stderr.write('[host] 搜索索引损坏，已隔离并从会话原文重建\n')
        handle(request, false)
        return
      } catch (recoveryError) { error = recoveryError }
    }
    parentPort!.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies SearchWorkerResponse)
  }
}
parentPort!.on('message', (request: SearchWorkerRequest) => handle(request))
