/**
 * pi 转录回退的纯文件手术（docs/计划/对话回溯与从历史重新开始.md §4.3）。
 *
 * pi 的会话文件是 append-only 树，leaf 指针只在内存（pi session-manager.ts 的
 * branch()/resetLeaf()，落盘只有条目）。只把 leaf 移回父条目而不改文件，重启后
 * open() 会以最后一行作 leaf，被丢弃的分支复活。所以回退必须把「header + 目标
 * 用户条目父链的祖先集合」重写回同一个 JSONL。
 *
 * 本模块只认文件事实（条目、父链、工具调用 id、todo_write 结果），不碰会话状态、
 * 不回填输入区（那两项在 runtime/session/rewind-coordinator.ts）。公开两段式：
 * planRewind 先读并算出保留集（失败时盘上零改动），commitRewind 才做备份与原子替换。
 */
import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SessionEntry, SessionHeader } from '@earendil-works/pi-coding-agent'
import type { TodoItem } from '../../protocol'

export interface RewindPlan {
  file: string
  header: SessionHeader
  /** 保留条目（不含 header），按原文件顺序 = 目标父条目的祖先链 */
  retained: SessionEntry[]
  targetEntryId: string
  /** 目标用户条目的时间戳（毫秒）；调用方用它判断已批准计划是否属于被丢弃的未来 */
  targetTimestamp: number
  /** 被丢弃条目里出现过的工具调用 id（子会话目录清理与运行检查） */
  removedCallIds: ReadonlySet<string>
  /** 保留条目里出现过的工具调用 id（同上） */
  retainedCallIds: ReadonlySet<string>
  /** 被丢弃条目里记录的后台 Shell 作业 id（精确匹配，防止跨回合复用 callId 误删更早作业） */
  removedShellJobIds?: ReadonlySet<string>
  /** 被丢弃条目里出现的回合 id（cogent.file-context.v1） */
  removedTurnIds?: ReadonlySet<string>
  /** 保留链里最后一条成功的 todo_write 清单；没有 = 空 */
  todos: TodoItem[]
}

/** 每个会话最多保留的回退备份数：诊断用途，不随回退次数无限增长 */
const MAX_REWIND_BACKUPS = 20

export class TranscriptRewindError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TranscriptRewindError'
  }
}

function readEntries(file: string): { header: SessionHeader; entries: SessionEntry[] } {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new TranscriptRewindError(`会话转录不可读：${error instanceof Error ? error.message : String(error)}`)
  }
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  if (lines.length === 0) throw new TranscriptRewindError('会话转录为空，无法回退')
  let parsed: Array<SessionEntry | SessionHeader>
  try {
    parsed = lines.map((line) => JSON.parse(line) as SessionEntry | SessionHeader)
  } catch (error) {
    throw new TranscriptRewindError(`会话转录包含损坏的行：${error instanceof Error ? error.message : String(error)}`)
  }
  const first = parsed[0]
  if (first.type !== 'session' || typeof first.id !== 'string') throw new TranscriptRewindError('会话转录头损坏，无法回退')
  const header = first
  const entries: SessionEntry[] = []
  const seen = new Set<string>()
  for (const entry of parsed.slice(1)) {
    if (entry.type === 'session') throw new TranscriptRewindError('会话转录包含重复的 header')
    if (typeof entry.id !== 'string' || entry.id === '') throw new TranscriptRewindError('会话转录条目缺少 id，无法按消息回退')
    if (seen.has(entry.id)) throw new TranscriptRewindError('会话转录条目 id 重复，无法安全回退')
    if (entry.parentId !== null && typeof entry.parentId !== 'string') throw new TranscriptRewindError('会话转录条目父链损坏')
    seen.add(entry.id)
    entries.push(entry)
  }
  return { header, entries }
}

function toolCallIds(entries: readonly SessionEntry[]): Set<string> {
  const ids = new Set<string>()
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
    for (const block of entry.message.content) {
      if (block.type === 'toolCall' && block.id !== '') ids.add(block.id)
    }
  }
  return ids
}

function shellJobIdsIn(entries: readonly SessionEntry[]): Set<string> {
  const ids = new Set<string>()
  for (const entry of entries) {
    // 只认后台 bash 启动回执（details.backgroundJob.jobId）；shell_output/shell_stop 顶层 details.jobId 只是引用，不是创建归属。
    if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.toolName !== 'bash') continue
    const details: unknown = entry.message.details
    if (typeof details !== 'object' || details === null || !('backgroundJob' in details)) continue
    const backgroundJob = (details as { backgroundJob?: unknown }).backgroundJob
    if (typeof backgroundJob !== 'object' || backgroundJob === null || !('jobId' in backgroundJob)) continue
    const jobId = (backgroundJob as { jobId?: unknown }).jobId
    if (typeof jobId === 'string' && jobId !== '') ids.add(jobId)
  }
  return ids
}

function turnIdsIn(entries: readonly SessionEntry[]): Set<string> {
  const ids = new Set<string>()
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== 'cogent.file-context.v1') continue
    const data = entry.data as { turnId?: unknown } | null
    if (typeof data?.turnId === 'string' && data.turnId !== '') ids.add(data.turnId)
  }
  return ids
}

function isTodoItem(value: unknown): value is TodoItem {
  if (typeof value !== 'object' || value === null) return false
  const item = value as { content?: unknown; status?: unknown }
  return typeof item.content === 'string' && item.content !== '' &&
    (item.status === 'pending' || item.status === 'in_progress' || item.status === 'completed')
}

/** 最后一条成功 todo_write 的清单；坏条目跳过并继续往前找，清单是派生呈现，不阻塞回退。 */
function lastTodos(entries: readonly SessionEntry[]): TodoItem[] {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]
    if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.toolName !== 'todo_write') continue
    if (entry.message.isError) continue
    const details: unknown = entry.message.details
    if (typeof details !== 'object' || details === null || !('todos' in details) || !Array.isArray(details.todos)) continue
    if (!details.todos.every(isTodoItem)) continue
    return details.todos.map((item) => ({ content: item.content, status: item.status }))
  }
  return []
}

/** 读文件并固定本次回退的保留集；目标不是当前分支上的用户消息时抛 TranscriptRewindError。 */
export function planRewind(file: string, targetEntryId: string): RewindPlan {
  const { header, entries } = readEntries(file)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const target = byId.get(targetEntryId)
  if (target === undefined) throw new TranscriptRewindError('目标消息已不在当前对话，请重新加载后再试')
  if (target.type !== 'message' || target.message.role !== 'user') {
    throw new TranscriptRewindError('只有用户消息可以作为回退点')
  }
  const retainedReversed: SessionEntry[] = []
  const visited = new Set<string>([target.id])
  let parentId = target.parentId
  while (parentId !== null) {
    const parent = byId.get(parentId)
    if (parent === undefined) throw new TranscriptRewindError('目标消息的父链断裂，无法安全回退')
    if (visited.has(parent.id)) throw new TranscriptRewindError('会话转录存在环，无法安全回退')
    visited.add(parent.id)
    retainedReversed.push(parent)
    parentId = parent.parentId
  }
  const retained = retainedReversed.reverse()
  const retainedSet = new Set<SessionEntry>(retained)
  const removed = entries.filter((entry) => entry !== target && !retainedSet.has(entry))
  const timestamp = Date.parse(target.timestamp)
  if (!Number.isFinite(timestamp)) throw new TranscriptRewindError('目标消息时间戳损坏，无法回退')
  return {
    file,
    header,
    retained,
    targetEntryId: target.id,
    targetTimestamp: timestamp,
    removedCallIds: toolCallIds(removed),
    retainedCallIds: toolCallIds(retained),
    removedShellJobIds: shellJobIdsIn(removed),
    removedTurnIds: turnIdsIn(removed),
    todos: lastTodos(retained)
  }
}

/**
 * 备份原文件（可选）后把保留条目原子写回。
 *
 * - 备份在改原文件之前完成；copy 失败即抛出，不进入替换。
 * - 临时文件与目标同目录、扩展名不是 .jsonl（findById 不扫），写完 fsync 再 rename；
 *   任一步失败原文件保持原字节，只留一个可删的 .tmp。
 * - header 保持原 id/cwd/timestamp —— Cogent 的会话 id 与 pi 会话 id 是同一个，
 *   不能像 pi 的 createBranchedSession 那样换 id 另起一个文件。
 */
/** 备份目录只留最近 N 份（按 mtime）；当前这份永不删，删除失败只留现场，不挡本次回退。 */
function pruneBackups(directory: string, keep: string): void {
  try {
    const files = readdirSync(directory).filter((name) => name.endsWith('.jsonl') && name !== keep)
    if (files.length < MAX_REWIND_BACKUPS) return
    const ordered = files
      .map((name) => ({ name, mtime: statSync(join(directory, name)).mtimeMs }))
      .sort((left, right) => right.mtime - left.mtime)
    for (const stale of ordered.slice(MAX_REWIND_BACKUPS - 1)) rmSync(join(directory, stale.name), { force: true })
  } catch (error) {
    process.stderr.write(`[host] 回退备份清理失败（${directory}）: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

export function commitRewind(plan: RewindPlan, options?: { backupDir?: string }): { backupPath?: string } {
  let backupPath: string | undefined
  if (options?.backupDir !== undefined) {
    mkdirSync(options.backupDir, { recursive: true })
    // 同名原文件在多次回退中会重复：文件名带随机后缀，目录仍只按会话归档。
    backupPath = join(options.backupDir, `${basename(plan.file, '.jsonl')}.${randomUUID().slice(0, 8)}.jsonl`)
    copyFileSync(plan.file, backupPath)
    pruneBackups(options.backupDir, basename(backupPath))
  }
  const stage = `${plan.file}.${randomUUID()}.rewind.tmp`
  const fd = openSync(stage, 'wx')
  try {
    writeSync(fd, `${JSON.stringify(plan.header)}\n`)
    for (const entry of plan.retained) writeSync(fd, `${JSON.stringify(entry)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(stage, plan.file)
  } catch (error) {
    rmSync(stage, { force: true })
    throw error
  }
  return backupPath === undefined ? {} : { backupPath }
}
