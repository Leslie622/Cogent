/** 净差结算与唯一哈希重命名配对；存储读取及差异计算经明确依赖注入。 */
import { createHash } from 'node:crypto'
import type { ChangeKind, TurnChangeItem } from '../../../shared/changes'
import { type DiffCalculator } from './diff-client'
import { formatChangePath, type NormalizedRoot } from './scanner'
import { ChangeStorage } from './storage'
import {
  CHANGE_LIMITS,
  canonicalPath,
  type SnapshotSide,
  type StoredChangeEntry
} from './types'
export class ChangeEvaluator {
  constructor(private storage: ChangeStorage, private diffCalc: DiffCalculator) { }

  async evaluateChange(
    sessionId: string,
    display: string,
    absolutePath: string,
    canon: string,
    before: SnapshotSide,
    after: SnapshotSide,
    outsideWorkspace: boolean,
    source: TurnChangeItem['source'],
    signal: AbortSignal
  ): Promise<StoredChangeEntry | undefined> {
    const changeId = makeChangeId(canon)
    const baseItem = {
      changeId,
      path: display,
      absolutePath,
      ...(outsideWorkspace && { outsideWorkspace: true }),
      source
    }

    if (before.kind === 'unknown' || after.kind === 'unknown') {
      const reason = before.kind === 'unknown' ? before.reason : (after as Extract<SnapshotSide, { kind: 'unknown' }>).reason
      const kind: ChangeKind = before.kind === 'absent' ? 'added' : after.kind === 'absent' ? 'deleted' : 'modified'
      return { item: { ...baseItem, kind, added: null, deleted: null, reason }, before, after }
    }

    if (before.kind === 'symlink' || after.kind === 'symlink') {
      const kind: ChangeKind =
        before.kind === 'absent' ? 'added' : after.kind === 'absent' ? 'deleted' : 'type-changed'
      const reason =
        before.kind === 'symlink' && after.kind === 'symlink'
          ? `符号链接目标变更：${before.target} → ${after.target}`
          : '文件与符号链接类型变更'
      return { item: { ...baseItem, kind, added: null, deleted: null, reason }, before, after }
    }

    // 两侧现均已收窄为 absent | file
    const beforeFile = before.kind === 'file' ? before : undefined
    const afterFile = after.kind === 'file' ? after : undefined

    if (beforeFile?.unreadable !== undefined || afterFile?.unreadable !== undefined) {
      const reason = beforeFile?.unreadable ?? afterFile?.unreadable ?? '文件不可读'
      const kind: ChangeKind = beforeFile === undefined ? 'added' : afterFile === undefined ? 'deleted' : 'modified'
      return { item: { ...baseItem, kind, added: null, deleted: null, reason }, before, after }
    }

    if (beforeFile?.oversized === true || afterFile?.oversized === true || beforeFile?.saved === false || afterFile?.saved === false) {
      const kind: ChangeKind = beforeFile === undefined ? 'added' : afterFile === undefined ? 'deleted' : 'modified'
      return {
        item: { ...baseItem, kind, added: null, deleted: null, oversized: true, reason: '超出单文件或容量预算' },
        before,
        after
      }
    }

    if (beforeFile !== undefined && afterFile !== undefined && beforeFile.sha256 === afterFile.sha256 && beforeFile.mode !== afterFile.mode) {
      return {
        item: { ...baseItem, kind: 'mode-changed', added: 0, deleted: 0, reason: '文件权限模式变化' },
        before,
        after
      }
    }

    const beforeBuf = beforeFile?.sha256 === undefined ? null : await this.storage.readBlob(sessionId, beforeFile.sha256, beforeFile.size, signal)
    const afterBuf = afterFile?.sha256 === undefined ? null : await this.storage.readBlob(sessionId, afterFile.sha256, afterFile.size, signal)
    const stat = await this.diffCalc.stat(beforeBuf, afterBuf, CHANGE_LIMITS.diffTimeoutMs, signal)

    if (stat.status === 'binary') {
      const kind: ChangeKind = beforeFile === undefined ? 'added' : afterFile === undefined ? 'deleted' : 'modified'
      return { item: { ...baseItem, kind, added: null, deleted: null, binary: true }, before, after }
    }
    if (stat.status === 'timeout') {
      const kind: ChangeKind = beforeFile === undefined ? 'added' : afterFile === undefined ? 'deleted' : 'modified'
      return { item: { ...baseItem, kind, added: null, deleted: null, reason: '差异计算超时' }, before, after }
    }
    if (stat.status === 'eol-or-encoding') {
      return {
        item: { ...baseItem, kind: 'eol-or-encoding', added: 0, deleted: 0, reason: '换行符或文本编码变化' },
        before,
        after
      }
    }

    const kind: ChangeKind = beforeFile === undefined ? 'added' : afterFile === undefined ? 'deleted' : 'modified'
    return { item: { ...baseItem, kind, added: stat.added, deleted: stat.deleted }, before, after }
  }


  /** 对非空且内容 hash 唯一配对的一删一增折叠为重命名，歧义时保持独立条目。 */
  collapseRenames(entries: StoredChangeEntry[], roots: readonly NormalizedRoot[]): StoredChangeEntry[] {
    const deletedByHash = new Map<string, StoredChangeEntry[]>()
    const addedByHash = new Map<string, StoredChangeEntry[]>()
    for (const entry of entries) {
      if (entry.item.kind === 'deleted' && entry.before.kind === 'file' && entry.before.saved && entry.before.size > 0 && entry.before.sha256 !== undefined) {
        const list = deletedByHash.get(entry.before.sha256) ?? []
        list.push(entry)
        deletedByHash.set(entry.before.sha256, list)
      }
      if (entry.item.kind === 'added' && entry.after.kind === 'file' && entry.after.saved && entry.after.size > 0 && entry.after.sha256 !== undefined) {
        const list = addedByHash.get(entry.after.sha256) ?? []
        list.push(entry)
        addedByHash.set(entry.after.sha256, list)
      }
    }

    const consumed = new Set<StoredChangeEntry>()
    const merged: StoredChangeEntry[] = []
    for (const [hash, deletes] of deletedByHash) {
      const adds = addedByHash.get(hash)
      if (deletes.length !== 1 || adds === undefined || adds.length !== 1) continue
      const del = deletes[0]
      const add = adds[0]
      consumed.add(del)
      consumed.add(add)
      const oldDisplay = formatChangePath(del.item.absolutePath, roots).display
      const newCanon = canonicalPath(add.item.absolutePath)
      const oldCanon = canonicalPath(del.item.absolutePath)
      merged.push({
        item: {
          ...add.item,
          changeId: makeChangeId(newCanon, oldCanon),
          oldPath: oldDisplay,
          oldAbsolutePath: del.item.absolutePath,
          kind: 'renamed',
          added: 0,
          deleted: 0,
          source: del.item.source === add.item.source ? add.item.source : 'merged'
        },
        before: del.before,
        after: add.after
      })
    }

    return [...entries.filter((entry) => !consumed.has(entry)), ...merged]
  }
}
export function sameSide(a: SnapshotSide, b: SnapshotSide): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'absent') return true
  if (a.kind === 'symlink' && b.kind === 'symlink') return a.target === b.target && a.mode === b.mode
  if (a.kind === 'unknown' && b.kind === 'unknown') return a.reason === b.reason
  if (a.kind === 'file' && b.kind === 'file') {
    if (a.unreadable !== undefined || b.unreadable !== undefined) return false
    if (a.sha256 !== undefined && b.sha256 !== undefined) {
      return a.sha256 === b.sha256 && a.size === b.size && a.mode === b.mode
    }
    return false
  }
  return false
}
export function makeChangeId(canonical: string, oldCanonical?: string): string {
  const input = oldCanonical === undefined ? canonical : `${canonical}<-${oldCanonical}`
  return createHash('sha256').update(input).digest('hex').slice(0, 24)
}
