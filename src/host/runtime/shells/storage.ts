/**
 * 后台 Shell 磁盘日志与会话索引存储（M2，docs/计划/后台Shell作业方案.md §5）。
 *
 * 布局：<hostRoot>/shells/v1/<sessionId>/index.json + <jobId>.log
 * 纪律：
 * - 单作业仅保存最前 16 MiB；批量合并异步落盘，写满或故障停止落盘并标明截断/错误，继续排空管道；
 * - 所有读写/恢复/清理入口从受信 hostRoot 起逐层核验目录与文件（拒绝符号链接、目录联接与非预期类型）；
 * - 日志文件以 `wx` 独占创建（POSIX 目录 0700 / 文件 0600），索引原子替换（writeAtomicFileSync）；
 * - 损坏索引改名旁置（preserveCorruptFile），绝不删除未知 `.log` 文件；
 * - 不持久化通知队列，重启后非终态一律标 `lost` 只读回查，保留已保存字节数与截断提示。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { ShellJobStatus, ShellStopReason } from '../../../protocol'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import { preserveCorruptFile } from '../../../node/corrupt-file'
import { isRecord } from '../../../shared/guards'
import { redactCommandSummary, skipLeadingContinuationBytes, trimIncompleteUtf8End } from './output-buffer'

export const SHELL_LOG_MAX_BYTES = 16 * 1024 * 1024
/** 单作业写盘待刷缓冲上限：与 16 MiB 单作业上限对齐，允许本地高速输出批量落盘而不误触发丢日志。 */
export const SHELL_LOG_MAX_BACKLOG_BYTES = SHELL_LOG_MAX_BYTES
export const SHELL_HOST_LOG_LIMIT = 64
const SHELL_ROOT_SEGMENTS = ['shells', 'v1'] as const
const PENDING_CLEANUP_FILE = 'pending-cleanup.json'
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const VALID_STATUSES: readonly ShellJobStatus[] = [
  'starting', 'running', 'stopping', 'exited', 'failed', 'stopped', 'cleanup_failed', 'lost'
]
const VALID_STOP_REASONS: readonly ShellStopReason[] = ['user', 'model', 'timeout', 'lifecycle']

export interface StoredShellJob {
  jobId: string
  sessionId: string
  turnId?: string
  callId: string
  commandSummary: string
  cwd: string
  status: ShellJobStatus
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
  stopReason?: ShellStopReason
  cleanupError?: string
  controlLost?: boolean
  userStopped?: boolean
  totalBytes: number
  truncated: boolean
  logBytes: number
  logTruncated: boolean
  logAvailable: boolean
  logError?: string
  /** 仅用于淘汰或回退时遇到读者占用/删除失败：保留索引记录以便下次重试清理，不在列表暴露。 */
  logPendingDelete?: boolean
}

interface StoredSessionIndex {
  version: 1
  jobs: StoredShellJob[]
}

export interface ShellLogReadResult {
  text: string
  source: 'file' | 'none'
  offset?: number
  nextOffset?: number
  logBytes: number
  logTruncated: boolean
  logAvailable: boolean
  logError?: string
  truncated: boolean
}

export interface ShellStorageRewindTarget {
  removedCallIds: ReadonlySet<string>
  retainedCallIds?: ReadonlySet<string>
  removedShellJobIds?: ReadonlySet<string>
  removedTurnIds?: ReadonlySet<string>
}

export interface PreparedShellRevocation {
  rollback: () => void
}

type PendingCleanupReadResult =
  | { status: 'missing'; state: PendingCleanupState }
  | { status: 'ok'; state: PendingCleanupState }
  | { status: 'unreadable'; error: unknown }

interface PendingSessionRevocation {
  jobIds: string[]
  retireBefore?: number
  rewindTarget?: {
    removedCallIds: string[]
    retainedCallIds?: string[]
    removedShellJobIds?: string[]
    removedTurnIds?: string[]
  }
}

interface PendingCleanupState {
  version: 1
  sessions: Partial<Record<string, PendingSessionRevocation>>
}

function matchesRewindTarget(
  job: Pick<StoredShellJob, 'jobId' | 'turnId' | 'callId'>,
  target: {
    removedCallIds: ReadonlySet<string> | readonly string[]
    retainedCallIds?: ReadonlySet<string> | readonly string[]
    removedShellJobIds?: ReadonlySet<string> | readonly string[]
    removedTurnIds?: ReadonlySet<string> | readonly string[]
  }
): boolean {
  const has = (col: ReadonlySet<string> | readonly string[] | undefined, value: string): boolean =>
    col === undefined ? false : col instanceof Set ? col.has(value) : (col as readonly string[]).includes(value)
  const size = (col: ReadonlySet<string> | readonly string[] | undefined): number =>
    col === undefined ? 0 : col instanceof Set ? col.size : (col as readonly string[]).length
  const hasExactScope = size(target.removedShellJobIds) > 0 || size(target.removedTurnIds) > 0
  return has(target.removedShellJobIds, job.jobId) ||
    (job.turnId !== undefined && has(target.removedTurnIds, job.turnId)) ||
    (!hasExactScope && has(target.removedCallIds, job.callId) && !has(target.retainedCallIds, job.callId))
}

function matchesPendingRevocation(job: StoredShellJob, pending: PendingSessionRevocation): boolean {
  if (pending.jobIds.includes(job.jobId)) return true
  if (pending.retireBefore !== undefined && job.startedAt <= pending.retireBefore) return true
  if (pending.rewindTarget !== undefined && matchesRewindTarget(job, pending.rewindTarget)) return true
  return false
}

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new Error(`非法的后台 Shell ${label}`)
  }
}

function assertWithinRoot(root: string, target: string): void {
  const absRoot = resolve(root)
  const absTarget = resolve(target)
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) {
    throw new Error('后台 Shell 存储路径越界')
  }
}

function assertValidSegment(segment: string): void {
  if (segment === '' || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
    throw new Error('非法的后台 Shell 路径段')
  }
}

/**
 * 从受信 hostRoot 逐层校验（create=true 时按需 mkdir 0700）。
 * 任一层为符号链接/目录联接或非预期类型立即抛错；缺失且 create=false 时返回 null。
 */
function checkSafeChain(
  hostRoot: string,
  segments: readonly string[],
  options: { create?: boolean; expectLeaf?: 'dir' | 'file' } = {}
): string | null {
  const base = resolve(hostRoot)
  try {
    lstatSync(base)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (options.create) {
        mkdirSync(base, { recursive: true, mode: 0o700 })
      } else {
        return null
      }
    } else {
      throw error
    }
  }
  let current = base
  const expectLeaf = options.expectLeaf ?? 'dir'
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    assertValidSegment(seg)
    current = join(current, seg)
    assertWithinRoot(base, current)
    const isLeaf = i === segments.length - 1
    const needDir = !isLeaf || expectLeaf === 'dir'
    let st
    try {
      st = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (options.create && needDir) {
          mkdirSync(current, { mode: 0o700 })
          st = lstatSync(current)
        } else {
          return null
        }
      } else {
        throw error
      }
    }
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝访问符号链接：${current}`)
    }
    if (needDir && !st.isDirectory()) {
      throw new Error(`路径不是目录：${current}`)
    }
    if (!needDir && !st.isFile()) {
      throw new Error(`路径不是常规文件：${current}`)
    }
  }
  return current
}

function parseStoredJob(raw: unknown, expectedSessionId: string): StoredShellJob | undefined {
  if (!isRecord(raw)) return undefined
  const jobId = raw.jobId
  const sessionId = raw.sessionId
  const callId = raw.callId
  const commandSummary = raw.commandSummary
  const cwd = raw.cwd
  const status = raw.status
  const startedAt = raw.startedAt
  if (
    typeof jobId !== 'string' || !SAFE_ID_PATTERN.test(jobId) ||
    typeof sessionId !== 'string' || sessionId !== expectedSessionId ||
    typeof callId !== 'string' ||
    typeof commandSummary !== 'string' ||
    typeof cwd !== 'string' ||
    typeof status !== 'string' || !VALID_STATUSES.includes(status as ShellJobStatus) ||
    typeof startedAt !== 'number' || !Number.isFinite(startedAt)
  ) {
    return undefined
  }
  const stopReason = typeof raw.stopReason === 'string' && VALID_STOP_REASONS.includes(raw.stopReason as ShellStopReason)
    ? raw.stopReason as ShellStopReason
    : undefined
  return {
    jobId,
    sessionId,
    ...(typeof raw.turnId === 'string' && { turnId: raw.turnId }),
    callId,
    commandSummary: redactCommandSummary(commandSummary),
    cwd,
    status: status as ShellJobStatus,
    startedAt,
    ...(typeof raw.endedAt === 'number' && Number.isFinite(raw.endedAt) && { endedAt: raw.endedAt }),
    ...(raw.exitCode === null || (typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode)) ? { exitCode: raw.exitCode } : {}),
    ...(raw.signal === null || typeof raw.signal === 'string' ? { signal: raw.signal } : {}),
    ...(stopReason !== undefined && { stopReason }),
    ...(typeof raw.cleanupError === 'string' && { cleanupError: raw.cleanupError }),
    ...(raw.controlLost === true && { controlLost: true }),
    ...(raw.userStopped === true && { userStopped: true }),
    totalBytes: typeof raw.totalBytes === 'number' && Number.isFinite(raw.totalBytes) && raw.totalBytes >= 0 ? raw.totalBytes : 0,
    truncated: raw.truncated === true,
    logBytes: typeof raw.logBytes === 'number' && Number.isFinite(raw.logBytes) && raw.logBytes >= 0 ? raw.logBytes : 0,
    logTruncated: raw.logTruncated === true,
    logAvailable: raw.logAvailable === true,
    ...(typeof raw.logError === 'string' && { logError: raw.logError }),
    ...(raw.logPendingDelete === true && { logPendingDelete: true })
  }
}

export class ShellLogWriter {
  private handle: FileHandle | undefined
  private pending: Buffer[] = []
  private draining: Promise<void> | undefined
  private queuedBytes = 0
  private _writtenBytes = 0
  private _truncated = false
  private _error: string | undefined
  private _available = true
  private stopped = false
  private closed = false
  private capReported = false

  constructor(
    handle: FileHandle,
    private readonly onError?: () => void,
    private readonly onCapReached?: () => void
  ) {
    this.handle = handle
  }

  get writtenBytes(): number { return this._writtenBytes }
  get truncated(): boolean { return this._truncated }
  get available(): boolean { return this._available }
  get error(): string | undefined { return this._error }

  append(chunk: Buffer): void {
    if (this.stopped || this.closed || chunk.length === 0) return
    const remaining = SHELL_LOG_MAX_BYTES - (this._writtenBytes + this.queuedBytes)
    if (remaining <= 0) {
      this._truncated = true
      this.stopped = true
      this.reportCap()
      return
    }
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
    const hitsCap = chunk.length > remaining
    if (this.queuedBytes + slice.length > SHELL_LOG_MAX_BACKLOG_BYTES) {
      this._truncated = true
      this._error ??= '日志写入落后，已停止落盘'
      this.stopped = true
      this.onError?.()
      return
    }
    const copy = Buffer.from(slice)
    this.pending.push(copy)
    this.queuedBytes += copy.length
    if (hitsCap) {
      this._truncated = true
      this.stopped = true
      this.reportCap()
    }
    if (this.draining === undefined) {
      this.draining = this.drain().finally(() => { this.draining = undefined })
    }
  }

  private reportCap(): void {
    if (this.capReported) return
    this.capReported = true
    this.onCapReached?.()
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0 && this.handle !== undefined && !this.closed) {
      const batch = this.pending.length === 1 ? this.pending.shift()! : Buffer.concat(this.pending.splice(0), this.queuedBytes)
      try {
        let written = 0
        while (written < batch.length) {
          const { bytesWritten } = await this.handle.write(batch, written, batch.length - written, this._writtenBytes)
          if (bytesWritten <= 0) throw new Error('日志写入未前进')
          written += bytesWritten
          this._writtenBytes += bytesWritten
        }
      } catch (err) {
        this._error ??= err instanceof Error ? err.message : String(err)
        this._truncated = true
        if (this._writtenBytes === 0) this._available = false
        this.stopped = true
        this.pending.length = 0
        this.queuedBytes = 0
        this.onError?.()
        await this.closeHandle()
        return
      } finally {
        this.queuedBytes = Math.max(0, this.queuedBytes - batch.length)
      }
    }
  }

  async flushAndClose(): Promise<{ logBytes: number; logTruncated: boolean; logAvailable: boolean; logError?: string }> {
    this.stopped = true
    try {
      while (this.draining !== undefined) {
        const done = await Promise.race([
          this.draining.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), 5_000))
        ])
        if (!done) {
          this._truncated = true
          this._error ??= '日志收尾刷新超时'
          break
        }
      }
    } finally {
      await this.closeHandle()
    }
    return {
      logBytes: this._writtenBytes,
      logTruncated: this._truncated,
      logAvailable: this._available,
      ...(this._error !== undefined && { logError: this._error })
    }
  }

  private async closeHandle(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const handle = this.handle
    this.handle = undefined
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // 忽略关闭异常，保留原始写入错误诊断
      }
    }
  }
}

export class ShellStorage {
  readonly hostRoot: string
  readonly rootDir: string
  private readonly activeReaders = new Map<string, number>()
  private hasPendingCleanup = false

  constructor(
    hostRoot: string,
    private readonly onReaderIdle?: (sessionId: string, jobId: string) => void
  ) {
    this.hostRoot = resolve(hostRoot)
    this.rootDir = resolve(this.hostRoot, ...SHELL_ROOT_SEGMENTS)
  }

  private readPendingCleanup(): PendingCleanupReadResult {
    let file: string | null
    try {
      file = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, PENDING_CLEANUP_FILE], { expectLeaf: 'file' })
    } catch (error) {
      process.stderr.write(`[host] 后台 Shell 待清理账本异常: ${String(error)}\n`)
      return { status: 'unreadable', error }
    }
    if (file === null) {
      this.hasPendingCleanup = false
      return { status: 'missing', state: { version: 1, sessions: {} } }
    }
    let rawText: string
    try {
      rawText = readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.hasPendingCleanup = false
        return { status: 'missing', state: { version: 1, sessions: {} } }
      }
      process.stderr.write(`[host] 读取后台 Shell 待清理账本失败（${file}）: ${String(error)}\n`)
      return { status: 'unreadable', error }
    }
    try {
      const raw = JSON.parse(rawText) as unknown
      if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.sessions)) {
        throw new Error('待清理账本结构无效')
      }
      const sessions: Partial<Record<string, PendingSessionRevocation>> = {}
      for (const [sid, value] of Object.entries(raw.sessions)) {
        if (!SAFE_ID_PATTERN.test(sid) || !isRecord(value)) continue
        const jobIds = Array.isArray(value.jobIds)
          ? [...new Set(value.jobIds.filter((id): id is string => typeof id === 'string' && SAFE_ID_PATTERN.test(id)))]
          : []
        const retireBefore = typeof value.retireBefore === 'number' && Number.isFinite(value.retireBefore)
          ? value.retireBefore
          : undefined
        const rt = isRecord(value.rewindTarget) ? value.rewindTarget : undefined
        const toStrings = (arr: unknown): string[] =>
          Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
        const rewindTarget = rt !== undefined ? {
          removedCallIds: toStrings(rt.removedCallIds),
          ...(rt.retainedCallIds !== undefined && { retainedCallIds: toStrings(rt.retainedCallIds) }),
          ...(rt.removedShellJobIds !== undefined && { removedShellJobIds: toStrings(rt.removedShellJobIds) }),
          ...(rt.removedTurnIds !== undefined && { removedTurnIds: toStrings(rt.removedTurnIds) })
        } : undefined
        if (jobIds.length > 0 || retireBefore !== undefined || rewindTarget !== undefined) {
          sessions[sid] = {
            jobIds,
            ...(retireBefore !== undefined && { retireBefore }),
            ...(rewindTarget !== undefined && { rewindTarget })
          }
        }
      }
      this.hasPendingCleanup = Object.keys(sessions).length > 0
      return { status: 'ok', state: { version: 1, sessions } }
    } catch (error) {
      try {
        if (!existsSync(`${file}.corrupt`)) {
          const copied = preserveCorruptFile(file, 'copy')
          process.stderr.write(`[host] 后台 Shell 待清理账本损坏，已保留原件并旁置副本（${copied}）: ${String(error)}\n`)
        } else {
          process.stderr.write(`[host] 后台 Shell 待清理账本损坏，已保留原件（${file}）: ${String(error)}\n`)
        }
      } catch (copyErr) {
        process.stderr.write(`[host] 后台 Shell 待清理账本损坏且旁置副本失败（${file}）: ${String(copyErr)}\n`)
      }
      return { status: 'unreadable', error }
    }
  }

  private writePendingCleanup(state: PendingCleanupState): void {
    if (Object.keys(state.sessions).length === 0) {
      const existing = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, PENDING_CLEANUP_FILE], { expectLeaf: 'file' })
      if (existing !== null) rmSync(existing, { force: true })
      this.hasPendingCleanup = false
      return
    }
    const dir = checkSafeChain(this.hostRoot, SHELL_ROOT_SEGMENTS, { create: true, expectLeaf: 'dir' })
    if (dir === null) throw new Error('无法创建后台 Shell 存储根目录')
    const existing = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, PENDING_CLEANUP_FILE], { expectLeaf: 'file' })
    const target = existing === null ? join(dir, PENDING_CLEANUP_FILE) : existing
    writeAtomicFileSync(target, JSON.stringify(state, null, 2), { mode: 0o600 })
    this.hasPendingCleanup = true
  }

  collectSessionJobIds(sessionId: string): { jobIds: string[]; indexReadable: boolean } {
    assertSafeId(sessionId, 'sessionId')
    const ids = new Set<string>()
    let indexReadable = true
    let dir: string | null
    try {
      dir = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId], { expectLeaf: 'dir' })
    } catch {
      return { jobIds: [], indexReadable: false }
    }
    if (dir === null) return { jobIds: [], indexReadable: true }
    try {
      const indexFile = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, 'index.json'], { expectLeaf: 'file' })
      if (indexFile !== null) {
        const raw = JSON.parse(readFileSync(indexFile, 'utf8')) as unknown
        if (isRecord(raw) && raw.version === 1 && Array.isArray(raw.jobs)) {
          for (const item of raw.jobs) {
            const parsed = parseStoredJob(item, sessionId)
            if (parsed !== undefined) ids.add(parsed.jobId)
          }
        } else {
          indexReadable = false
        }
      }
    } catch {
      indexReadable = false
    }
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.log')) continue
        const jobId = name.slice(0, -4)
        if (SAFE_ID_PATTERN.test(jobId)) ids.add(jobId)
      }
    } catch {
      // 忽略列出目录失败，保留已收集的索引 ID
    }
    return { jobIds: [...ids], indexReadable }
  }

  recordPendingRevocation(
    sessionId: string,
    entry: { jobIds?: Iterable<string>; retireBefore?: number; rewindTarget?: ShellStorageRewindTarget }
  ): void {
    this.snapshotAndRecordPending(sessionId, entry)
  }

  private snapshotAndRecordPending(
    sessionId: string,
    entry: { jobIds?: Iterable<string>; retireBefore?: number; rewindTarget?: ShellStorageRewindTarget }
  ): PreparedShellRevocation | undefined {
    assertSafeId(sessionId, 'sessionId')
    const read = this.readPendingCleanup()
    if (read.status === 'unreadable') {
      throw read.error instanceof Error ? read.error : new Error(String(read.error))
    }
    const state = read.state
    const prev = state.sessions[sessionId]
    const prevCopy: PendingSessionRevocation | undefined = prev === undefined ? undefined : {
      jobIds: [...prev.jobIds],
      ...(prev.retireBefore !== undefined && { retireBefore: prev.retireBefore }),
      ...(prev.rewindTarget !== undefined && {
        rewindTarget: {
          removedCallIds: [...prev.rewindTarget.removedCallIds],
          ...(prev.rewindTarget.retainedCallIds !== undefined && { retainedCallIds: [...prev.rewindTarget.retainedCallIds] }),
          ...(prev.rewindTarget.removedShellJobIds !== undefined && { removedShellJobIds: [...prev.rewindTarget.removedShellJobIds] }),
          ...(prev.rewindTarget.removedTurnIds !== undefined && { removedTurnIds: [...prev.rewindTarget.removedTurnIds] })
        }
      })
    }
    const mergedIds = new Set<string>(prev?.jobIds ?? [])
    if (entry.jobIds !== undefined) {
      for (const id of entry.jobIds) {
        if (SAFE_ID_PATTERN.test(id)) mergedIds.add(id)
      }
    }
    const retireBefore = entry.retireBefore !== undefined
      ? Math.max(prev?.retireBefore ?? entry.retireBefore, entry.retireBefore)
      : prev?.retireBefore
    let rewindTarget = prev?.rewindTarget
    if (entry.rewindTarget !== undefined) {
      const rt = entry.rewindTarget
      const union = (a: readonly string[] | undefined, b: ReadonlySet<string> | undefined): string[] =>
        [...new Set([...(a ?? []), ...(b ?? [])])]
      const retained = union(prev?.rewindTarget?.retainedCallIds, rt.retainedCallIds)
      const shellIds = union(prev?.rewindTarget?.removedShellJobIds, rt.removedShellJobIds)
      const turnIds = union(prev?.rewindTarget?.removedTurnIds, rt.removedTurnIds)
      rewindTarget = {
        removedCallIds: union(prev?.rewindTarget?.removedCallIds, rt.removedCallIds),
        ...(retained.length > 0 && { retainedCallIds: retained }),
        ...(shellIds.length > 0 && { removedShellJobIds: shellIds }),
        ...(turnIds.length > 0 && { removedTurnIds: turnIds })
      }
    }
    if (mergedIds.size === 0 && retireBefore === undefined && rewindTarget === undefined) return undefined
    state.sessions[sessionId] = {
      jobIds: [...mergedIds],
      ...(retireBefore !== undefined && { retireBefore }),
      ...(rewindTarget !== undefined && { rewindTarget })
    }
    this.writePendingCleanup(state)
    return {
      rollback: () => {
        try {
          const latest = this.readPendingCleanup()
          if (latest.status === 'unreadable') return
          if (prevCopy === undefined) delete latest.state.sessions[sessionId]
          else latest.state.sessions[sessionId] = prevCopy
          this.writePendingCleanup(latest.state)
        } catch (error) {
          process.stderr.write(`[host] 回滚后台 Shell 待清理账本失败（${sessionId}）: ${String(error)}\n`)
        }
      }
    }
  }

  /** 提交项目换根前先持久化撤销范围；无 Shell 历史直接跳过，无法落盘则抛错阻断父操作提交。 */
  prepareRetire(sessionId: string, knownJobIds?: Iterable<string>): PreparedShellRevocation | undefined {
    assertSafeId(sessionId, 'sessionId')
    const known = new Set<string>()
    if (knownJobIds !== undefined) {
      for (const id of knownJobIds) {
        if (SAFE_ID_PATTERN.test(id)) known.add(id)
      }
    }
    let dir: string | null
    try {
      dir = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId], { expectLeaf: 'dir' })
    } catch {
      return this.snapshotAndRecordPending(sessionId, { jobIds: known, retireBefore: Date.now() })
    }
    if (dir === null && known.size === 0) return undefined
    const disk = dir === null ? { jobIds: [] as string[], indexReadable: true } : this.collectSessionJobIds(sessionId)
    for (const id of disk.jobIds) known.add(id)
    if (known.size === 0 && disk.indexReadable) return undefined
    return this.snapshotAndRecordPending(sessionId, {
      jobIds: known,
      ...(!disk.indexReadable && { retireBefore: Date.now() })
    })
  }

  /** 提交对话回退前先持久化撤销范围；无匹配作业直接跳过，无法核实或落盘则抛错阻断转录提交。 */
  prepareRewind(
    sessionId: string,
    target: ShellStorageRewindTarget,
    knownMatchedJobIds?: Iterable<string>
  ): PreparedShellRevocation | undefined {
    assertSafeId(sessionId, 'sessionId')
    const hasExactScope = (target.removedShellJobIds?.size ?? 0) > 0 || (target.removedTurnIds?.size ?? 0) > 0
    if (!hasExactScope && target.removedCallIds.size === 0) return undefined
    const matched = new Set<string>()
    if (knownMatchedJobIds !== undefined) {
      for (const id of knownMatchedJobIds) {
        if (SAFE_ID_PATTERN.test(id)) matched.add(id)
      }
    }
    let indexFile: string | null
    try {
      indexFile = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, 'index.json'], { expectLeaf: 'file' })
    } catch {
      return this.snapshotAndRecordPending(sessionId, { jobIds: matched, rewindTarget: target })
    }
    if (indexFile === null) {
      return matched.size > 0 ? this.snapshotAndRecordPending(sessionId, { jobIds: matched }) : undefined
    }
    try {
      const raw = JSON.parse(readFileSync(indexFile, 'utf8')) as unknown
      if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.jobs)) {
        return this.snapshotAndRecordPending(sessionId, { jobIds: matched, rewindTarget: target })
      }
      for (const item of raw.jobs) {
        const parsed = parseStoredJob(item, sessionId)
        if (parsed !== undefined && matchesRewindTarget(parsed, target)) {
          matched.add(parsed.jobId)
        }
      }
    } catch {
      return this.snapshotAndRecordPending(sessionId, { jobIds: matched, rewindTarget: target })
    }
    return matched.size > 0 ? this.snapshotAndRecordPending(sessionId, { jobIds: matched }) : undefined
  }

  private clearPendingIfResolved(sessionId: string, persistedJobs: readonly StoredShellJob[]): void {
    if (!this.hasPendingCleanup) return
    const read = this.readPendingCleanup()
    if (read.status !== 'ok') return
    const state = read.state
    const pending = state.sessions[sessionId]
    if (pending === undefined) return
    const remainingIds = pending.jobIds.filter((id) => !this.removeLogFile(sessionId, id))
    const stillInIndex = persistedJobs.some((job) => matchesPendingRevocation(job, pending))
    if (remainingIds.length === 0 && !stillInIndex) {
      delete state.sessions[sessionId]
      try {
        this.writePendingCleanup(state)
      } catch (error) {
        process.stderr.write(`[host] 更新后台 Shell 待清理账本失败（${sessionId}）: ${String(error)}\n`)
      }
    } else if (remainingIds.length !== pending.jobIds.length) {
      state.sessions[sessionId] = { ...pending, jobIds: remainingIds }
      try {
        this.writePendingCleanup(state)
      } catch (error) {
        process.stderr.write(`[host] 更新后台 Shell 待清理账本失败（${sessionId}）: ${String(error)}\n`)
      }
    }
  }

  private ensureSessionDir(sessionId: string): string {
    assertSafeId(sessionId, 'sessionId')
    const checked = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId], { create: true, expectLeaf: 'dir' })
    if (checked === null) throw new Error('无法创建后台 Shell 会话目录')
    return checked
  }

  loadAll(): { jobs: StoredShellJob[]; dirtySessions: Set<string>; historyPaused?: boolean } {
    const jobs: StoredShellJob[] = []
    const dirtySessions = new Set<string>()
    let rootDir: string | null
    try {
      rootDir = checkSafeChain(this.hostRoot, SHELL_ROOT_SEGMENTS, { expectLeaf: 'dir' })
    } catch (error) {
      process.stderr.write(`[host] 后台 Shell 存储目录异常，暂停恢复: ${String(error)}\n`)
      return { jobs, dirtySessions, historyPaused: true }
    }
    if (rootDir === null) return { jobs, dirtySessions }
    const pendingRead = this.readPendingCleanup()
    if (pendingRead.status === 'unreadable') {
      process.stderr.write('[host] 后台 Shell 待清理账本暂不可读，暂停恢复历史以免旧作业复活\n')
      return { jobs, dirtySessions, historyPaused: true }
    }
    const pendingState = pendingRead.state
    const handledPendingSessions = new Set<string>()
    const uncheckedSessions = new Set<string>()
    let entries: string[]
    try {
      entries = readdirSync(rootDir)
    } catch (error) {
      process.stderr.write(`[host] 读取后台 Shell 存储目录失败: ${String(error)}\n`)
      return { jobs, dirtySessions, historyPaused: true }
    }
    for (const sessionId of entries) {
      if (!SAFE_ID_PATTERN.test(sessionId)) continue
      const pending = pendingState.sessions[sessionId]
      let dir: string | null
      try {
        dir = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId], { expectLeaf: 'dir' })
      } catch (error) {
        uncheckedSessions.add(sessionId)
        process.stderr.write(`[host] 跳过异常后台 Shell 会话目录（${sessionId}）: ${String(error)}\n`)
        continue
      }
      if (dir === null) continue
      let indexFile: string | null
      try {
        indexFile = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, 'index.json'], { expectLeaf: 'file' })
      } catch (error) {
        uncheckedSessions.add(sessionId)
        process.stderr.write(`[host] 跳过异常后台 Shell 索引（${sessionId}）: ${String(error)}\n`)
        continue
      }
      if (indexFile === null) continue
      handledPendingSessions.add(sessionId)
      try {
        const raw = JSON.parse(readFileSync(indexFile, 'utf8')) as unknown
        if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.jobs)) {
          throw new Error('索引结构无效')
        }
        let sessionDirty = false
        for (const item of raw.jobs) {
          const parsed = parseStoredJob(item, sessionId)
          if (parsed === undefined) {
            sessionDirty = true
            continue
          }
          // 若上轮换根/回退提交后因文件占用或目录不可写未能写回索引，此处强制拦截复活并重试删盘。
          if (pending !== undefined && matchesPendingRevocation(parsed, pending)) {
            this.removeLogFile(sessionId, parsed.jobId)
            sessionDirty = true
            continue
          }
          // 旧数据中可能含有未脱敏摘要，加载时统一脱敏并写回。
          if (isRecord(item) && item.commandSummary !== parsed.commandSummary) {
            sessionDirty = true
          }
          // 上次待删除（如因读者占用未及时删完）的日志文件，启动时重试物理删除。
          if (parsed.logPendingDelete === true) {
            if (this.removeLogFile(sessionId, parsed.jobId)) {
              sessionDirty = true
              continue
            }
            jobs.push(parsed)
            continue
          }
          const wasNonTerminal =
            parsed.status === 'starting' ||
            parsed.status === 'running' ||
            parsed.status === 'stopping' ||
            parsed.status === 'cleanup_failed'
          if (wasNonTerminal) {
            parsed.status = 'lost'
            parsed.endedAt ??= Date.now()
            sessionDirty = true
          }
          // 核对磁盘日志存在性与实际字节数（逐层校验防符号链接）。
          if (parsed.logAvailable) {
            try {
              const logFile = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, `${parsed.jobId}.log`], { expectLeaf: 'file' })
              if (logFile === null) throw new Error('日志不存在')
              const fileStat = statSync(logFile)
              if (fileStat.size !== parsed.logBytes) {
                parsed.logBytes = fileStat.size
                sessionDirty = true
              }
              if (wasNonTerminal) {
                if (parsed.totalBytes < fileStat.size) {
                  parsed.totalBytes = fileStat.size
                  sessionDirty = true
                }
                if (fileStat.size >= SHELL_LOG_MAX_BYTES) {
                  parsed.logTruncated = true
                  parsed.truncated = true
                  parsed.logError ??= '进程异常退出前已达 16 MiB 上限，已保存部分可能不完整'
                  sessionDirty = true
                }
              }
            } catch {
              parsed.logAvailable = false
              parsed.logError ??= '日志不可用'
              sessionDirty = true
            }
          }
          jobs.push(parsed)
        }
        if (sessionDirty) dirtySessions.add(sessionId)
        else if (pending !== undefined) {
          const remainingIds = pending.jobIds.filter((id) => !this.removeLogFile(sessionId, id))
          if (remainingIds.length === 0) {
            delete pendingState.sessions[sessionId]
            try {
              this.writePendingCleanup(pendingState)
            } catch (error) {
              process.stderr.write(`[host] 清理后台 Shell 待清理账本失败（${sessionId}）: ${String(error)}\n`)
            }
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (error instanceof SyntaxError || (error instanceof Error && error.message === '索引结构无效')) {
          try {
            const moved = preserveCorruptFile(indexFile, 'move')
            process.stderr.write(`[host] 后台 Shell 索引损坏已旁置（${moved}）: ${String(error)}\n`)
          } catch (moveErr) {
            process.stderr.write(`[host] 后台 Shell 索引损坏且旁置失败（${indexFile}）: ${String(moveErr)}\n`)
          }
        } else {
          uncheckedSessions.add(sessionId)
          process.stderr.write(`[host] 暂无法读取后台 Shell 索引（${sessionId}${code !== undefined ? `/${code}` : ''}）: ${String(error)}\n`)
        }
      }
    }
    // 索引已确认不存在的待清理会话：补删残留日志文件并在全部清除后移出账本；无法核实的目录一律保留撤销依据。
    let pendingChanged = false
    for (const [sessionId, pending] of Object.entries(pendingState.sessions)) {
      if (pending === undefined || handledPendingSessions.has(sessionId) || uncheckedSessions.has(sessionId)) continue
      let dir: string | null
      try {
        dir = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId], { expectLeaf: 'dir' })
      } catch {
        continue
      }
      if (dir === null) {
        delete pendingState.sessions[sessionId]
        pendingChanged = true
        continue
      }
      let indexFile: string | null
      try {
        indexFile = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, 'index.json'], { expectLeaf: 'file' })
      } catch {
        continue
      }
      if (indexFile !== null) continue
      const remainingIds = pending.jobIds.filter((id) => !this.removeLogFile(sessionId, id))
      const hasBroadRule = pending.retireBefore !== undefined || pending.rewindTarget !== undefined
      let logsRemain = false
      if (hasBroadRule) {
        try {
          logsRemain = readdirSync(dir).some((name) => name.endsWith('.log'))
        } catch {
          continue
        }
      }
      if (remainingIds.length === 0 && !logsRemain) {
        delete pendingState.sessions[sessionId]
        pendingChanged = true
      } else if (remainingIds.length !== pending.jobIds.length) {
        pendingState.sessions[sessionId] = { ...pending, jobIds: remainingIds }
        pendingChanged = true
      }
    }
    if (pendingChanged) {
      try {
        this.writePendingCleanup(pendingState)
      } catch (error) {
        process.stderr.write(`[host] 更新后台 Shell 待清理账本失败: ${String(error)}\n`)
      }
    }
    return { jobs, dirtySessions }
  }

  saveSession(sessionId: string, jobs: readonly StoredShellJob[]): void {
    const dir = this.ensureSessionDir(sessionId)
    const file = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, 'index.json'], { expectLeaf: 'file' })
    const target = file === null ? join(dir, 'index.json') : file
    const payload: StoredSessionIndex = { version: 1, jobs: [...jobs] }
    writeAtomicFileSync(target, JSON.stringify(payload, null, 2), { mode: 0o600 })
    this.clearPendingIfResolved(sessionId, jobs)
  }

  async openLogWriter(
    sessionId: string,
    jobId: string,
    callbacks?: { onError?: () => void; onCapReached?: () => void }
  ): Promise<ShellLogWriter> {
    assertSafeId(jobId, 'jobId')
    const dir = this.ensureSessionDir(sessionId)
    const checked = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, `${jobId}.log`], { expectLeaf: 'file' })
    if (checked !== null) {
      throw new Error(`后台 Shell 日志已存在：${checked}`)
    }
    const handle = await open(join(dir, `${jobId}.log`), 'wx', 0o600)
    return new ShellLogWriter(handle, callbacks?.onError, callbacks?.onCapReached)
  }

  removeLogFile(sessionId: string, jobId: string): boolean {
    if ((this.activeReaders.get(jobId) ?? 0) > 0) return false
    try {
      assertSafeId(sessionId, 'sessionId')
      assertSafeId(jobId, 'jobId')
      const checked = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, `${jobId}.log`], { expectLeaf: 'file' })
      if (checked === null) return true
      rmSync(checked, { force: true })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      process.stderr.write(`[host] 清理后台 Shell 日志失败（${jobId}）: ${String(error)}\n`)
      return false
    }
  }

  /** 删除整个会话的 Shell 存储目录；目录不存在视为成功，权限/类型/符号链接异常直接抛出供上层保留 cleanupPending。 */
  removeSessionDir(sessionId: string): void {
    assertSafeId(sessionId, 'sessionId')
    const checked = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId], { expectLeaf: 'dir' })
    if (checked === null) return
    rmSync(checked, { recursive: true, force: true })
  }

  /** 独立于试用开关的项目换根清理：先移出索引防止重启复活，若占用/不可写则在父目录账本登记待清理。 */
  retireSession(sessionId: string, knownJobIds?: Iterable<string>): void {
    assertSafeId(sessionId, 'sessionId')
    let dir: string | null
    try {
      dir = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId], { expectLeaf: 'dir' })
    } catch (error) {
      process.stderr.write(`[host] 换根清理后台 Shell 目录异常（${sessionId}）: ${String(error)}\n`)
      this.recordPendingRevocation(sessionId, { jobIds: knownJobIds, retireBefore: Date.now() })
      return
    }
    if (dir === null) return
    const disk = this.collectSessionJobIds(sessionId)
    const allIds = new Set<string>(disk.jobIds)
    if (knownJobIds !== undefined) {
      for (const id of knownJobIds) {
        if (SAFE_ID_PATTERN.test(id)) allIds.add(id)
      }
    }
    const failedLogIds = [...allIds].filter((id) => !this.removeLogFile(sessionId, id))
    let indexCleared = false
    try {
      this.saveSession(sessionId, [])
      indexCleared = true
    } catch (error) {
      process.stderr.write(`[host] 换根清空后台 Shell 索引失败（${sessionId}）: ${String(error)}\n`)
    }
    let dirRemoved = false
    try {
      this.removeSessionDir(sessionId)
      dirRemoved = true
    } catch (error) {
      process.stderr.write(`[host] 换根删除后台 Shell 目录失败（${sessionId}）: ${String(error)}\n`)
    }
    if (!indexCleared || failedLogIds.length > 0 || !dirRemoved) {
      this.recordPendingRevocation(sessionId, {
        jobIds: indexCleared ? failedLogIds : allIds,
        ...(!disk.indexReadable && { retireBefore: Date.now() })
      })
    }
  }

  /** 独立于试用开关的回退清理：先从索引摘除/标待删防止重启复活，若占用/不可写则在父目录账本登记待清理。 */
  rewindSession(sessionId: string, target: ShellStorageRewindTarget): void {
    assertSafeId(sessionId, 'sessionId')
    const hasExactScope = (target.removedShellJobIds?.size ?? 0) > 0 || (target.removedTurnIds?.size ?? 0) > 0
    if (!hasExactScope && target.removedCallIds.size === 0) return
    let indexFile: string | null
    try {
      indexFile = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, 'index.json'], { expectLeaf: 'file' })
    } catch (error) {
      process.stderr.write(`[host] 回退检查后台 Shell 索引异常（${sessionId}）: ${String(error)}\n`)
      this.recordPendingRevocation(sessionId, { rewindTarget: target })
      return
    }
    if (indexFile === null) return
    let parsed: StoredShellJob[]
    try {
      const raw = JSON.parse(readFileSync(indexFile, 'utf8')) as unknown
      if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.jobs)) return
      parsed = raw.jobs.flatMap((item) => parseStoredJob(item, sessionId) ?? [])
    } catch (error) {
      process.stderr.write(`[host] 回退读取后台 Shell 索引失败（${sessionId}）: ${String(error)}\n`)
      this.recordPendingRevocation(sessionId, { rewindTarget: target })
      return
    }
    const next: StoredShellJob[] = []
    const removedJobIds: string[] = []
    const failedRemoveIds: string[] = []
    let changed = false
    for (const job of parsed) {
      if (!matchesRewindTarget(job, target)) {
        next.push(job)
        continue
      }
      changed = true
      removedJobIds.push(job.jobId)
      if (!this.removeLogFile(sessionId, job.jobId)) {
        failedRemoveIds.push(job.jobId)
        next.push({ ...job, logAvailable: false, logPendingDelete: true, logError: '已随回退清理' })
      }
    }
    if (!changed) return
    let indexSaved = false
    try {
      this.saveSession(sessionId, next)
      indexSaved = true
    } catch (error) {
      process.stderr.write(`[host] 回退写回后台 Shell 索引失败（${sessionId}）: ${String(error)}\n`)
    }
    if (!indexSaved || failedRemoveIds.length > 0) {
      this.recordPendingRevocation(sessionId, {
        jobIds: indexSaved ? failedRemoveIds : removedJobIds
      })
    }
  }

  async readLog(
    sessionId: string,
    jobId: string,
    options: {
      offset?: number
      maxBytes: number
      logTruncated: boolean
      logAvailable: boolean
      logError?: string
      active?: boolean
    }
  ): Promise<ShellLogReadResult> {
    assertSafeId(sessionId, 'sessionId')
    assertSafeId(jobId, 'jobId')
    if (!options.logAvailable) {
      return {
        text: '',
        source: 'none',
        ...(options.offset !== undefined && { offset: options.offset, nextOffset: options.offset }),
        logBytes: 0,
        logTruncated: options.logTruncated,
        logAvailable: false,
        logError: options.logError ?? '日志不可用或已清理',
        truncated: options.logTruncated
      }
    }
    let file: string | null
    try {
      file = checkSafeChain(this.hostRoot, [...SHELL_ROOT_SEGMENTS, sessionId, `${jobId}.log`], { expectLeaf: 'file' })
    } catch (error) {
      return {
        text: '',
        source: 'none',
        ...(options.offset !== undefined && { offset: options.offset, nextOffset: options.offset }),
        logBytes: 0,
        logTruncated: options.logTruncated,
        logAvailable: false,
        logError: error instanceof Error ? error.message : String(error),
        truncated: options.logTruncated
      }
    }
    if (file === null) {
      return {
        text: '',
        source: 'none',
        ...(options.offset !== undefined && { offset: options.offset, nextOffset: options.offset }),
        logBytes: 0,
        logTruncated: options.logTruncated,
        logAvailable: false,
        logError: '日志文件不存在或已清理',
        truncated: options.logTruncated
      }
    }
    this.activeReaders.set(jobId, (this.activeReaders.get(jobId) ?? 0) + 1)
    let handle: FileHandle | undefined
    try {
      handle = await open(file, 'r')
      const st = await handle.stat()
      const fileSize = st.size
      if (options.offset !== undefined) {
        const offset = options.offset
        if (offset > fileSize) {
          return {
            text: '',
            source: 'file',
            offset,
            nextOffset: fileSize,
            logBytes: fileSize,
            logTruncated: options.logTruncated,
            logAvailable: true,
            logError: options.logTruncated
              ? (options.logError ?? '日志已截断，请求偏移超出已保存范围')
              : '请求偏移超出当前已写入日志长度',
            truncated: options.logTruncated
          }
        }
        if (offset === fileSize) {
          return {
            text: '',
            source: 'file',
            offset,
            nextOffset: fileSize,
            logBytes: fileSize,
            logTruncated: options.logTruncated,
            logAvailable: true,
            ...(options.logError !== undefined && { logError: options.logError }),
            truncated: options.logTruncated
          }
        }
        const toRead = Math.min(options.maxBytes, fileSize - offset)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buf, 0, toRead, offset)
        let slice: Buffer = buf.subarray(0, bytesRead)
        const leadSkip = offset > 0 ? skipLeadingContinuationBytes(slice) : 0
        slice = slice.subarray(leadSkip)
        const atEnd = offset + bytesRead >= fileSize
        const mayGrow = options.active !== false
        const dropTailAtCap = atEnd && !mayGrow && options.logTruncated
        if (!atEnd || mayGrow || dropTailAtCap) {
          slice = trimIncompleteUtf8End(slice, mayGrow || dropTailAtCap)
        }
        const nextOffset = dropTailAtCap
          ? offset + bytesRead
          : offset + leadSkip + slice.length
        return {
          text: slice.toString('utf8'),
          source: 'file',
          offset,
          nextOffset,
          logBytes: fileSize,
          logTruncated: options.logTruncated,
          logAvailable: true,
          ...(options.logError !== undefined && { logError: options.logError }),
          truncated: options.logTruncated || fileSize > nextOffset
        }
      }
      const start = Math.max(0, fileSize - options.maxBytes)
      const toRead = fileSize - start
      if (toRead === 0) {
        return {
          text: '',
          source: 'file',
          logBytes: 0,
          logTruncated: options.logTruncated,
          logAvailable: true,
          ...(options.logError !== undefined && { logError: options.logError }),
          truncated: options.logTruncated
        }
      }
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, start)
      let slice: Buffer = buf.subarray(0, bytesRead)
      if (start > 0) {
        const skip = skipLeadingContinuationBytes(slice)
        slice = slice.subarray(skip)
      }
      // 16 MiB 截断边界可能切断末尾多字节 UTF-8 字符，尾读与分页共用同一裁剪规则。
      if (options.logTruncated) {
        slice = trimIncompleteUtf8End(slice, true)
      }
      return {
        text: slice.toString('utf8'),
        source: 'file',
        logBytes: fileSize,
        logTruncated: options.logTruncated,
        logAvailable: true,
        ...(options.logError !== undefined && { logError: options.logError }),
        truncated: options.logTruncated || start > 0
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return {
        text: '',
        source: 'none',
        ...(options.offset !== undefined && { offset: options.offset, nextOffset: options.offset }),
        logBytes: 0,
        logTruncated: options.logTruncated,
        logAvailable: false,
        logError: code === 'ENOENT' ? '日志文件不存在或已清理' : (error instanceof Error ? error.message : String(error)),
        truncated: options.logTruncated
      }
    } finally {
      if (handle !== undefined) {
        try { await handle.close() } catch { /* 忽略关闭错误 */ }
      }
      const next = (this.activeReaders.get(jobId) ?? 1) - 1
      if (next <= 0) {
        this.activeReaders.delete(jobId)
        this.onReaderIdle?.(sessionId, jobId)
      } else {
        this.activeReaders.set(jobId, next)
      }
    }
  }
}
