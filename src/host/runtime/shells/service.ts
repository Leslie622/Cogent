/**
 * 后台 Shell 作业服务（M1 纯内存最小闭环，docs/计划/后台Shell作业方案.md §4–§6）。
 *
 * 关键不变量：
 * - 零 pi 依赖：与会话运行时的协作全部通过明确端口注入；
 * - 每个 Host 一份；作业绑死 sessionId、turnId、callId、唯一 UUID jobId，禁止按名称/端口/裸 PID 控制；
 * - 配额：每会话最多 8 项活跃/清理未确认，每 Host 最多 16 项；
 * - 交接点：托管建立且监督进程确认 started 后，在同一同步段复核取消/停止请求与会话状态并置 running；
 *   异步准备命令文件期间收到停止或取消，绝不 spawn，直接清理并结算为 stopped；
 *   监督进程未创建成功（如 ENOENT）立即结算为 failed 并释放名额，不误标 cleanup_failed；
 * - Windows 使用随包 Python + Job Object（KILL_ON_JOB_CLOSE），根进程退出后仍确认 ActiveProcesses 归零；
 *   Linux 使用抗 EPIPE 的独立 PGID Node 监督脚本（fd 3 控制事件）。
 * - 通知三态：pending / delivering / done（纯内存，不做跨重启持久化对账）；
 *   模型工具返回终态时置 delivering 等转录提交确认，桌面查询不消费通知。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import {
  isShellJobActive,
  isShellJobTerminal,
  type ShellJobStatus,
  type ShellJobSummary,
  type ShellOutputResult,
  type ShellStopReason,
  type ShellTerminalStatus,
  type ShellTurnOrigin
} from '../../../protocol'
import { prepareWindowsCommandFile, type PreparedWindowsCommand } from '../bash-execution'
import { SHELL_NOTICE_PREFIX, wrapSystemReminder } from '../prompts/reminders'
import { buildBackgroundShellEnv, resolveWindowsJobPython } from './environment'
import {
  extractLocalPreviewUrls,
  redactCommandSummary,
  SHELL_ACTIVE_BUFFER_BYTES,
  SHELL_DEFAULT_OUTPUT_BYTES,
  SHELL_MAX_OUTPUT_BYTES,
  SHELL_SETTLED_BUFFER_BYTES,
  ShellOutputBuffer
} from './output-buffer'
import { SHELL_HOST_LOG_LIMIT, ShellLogWriter, ShellStorage, type PreparedShellRevocation, type StoredShellJob } from './storage'
import { SUPERVISOR_SCRIPT, WINDOWS_JOB_SUPERVISOR_SCRIPT } from './supervisor'

export function isBackgroundShellEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COGENT_BACKGROUND_SHELL === '1'
}

export const SHELL_MAX_JOBS_PER_SESSION = 8
export const SHELL_MAX_JOBS_PER_HOST = 16
export const SHELL_TERMINAL_HISTORY_LIMIT = 20
export const SHELL_START_HANDOFF_TIMEOUT_MS = 5_000
export const SHELL_STOP_WAIT_MS = 4_000
export const SHELL_MAX_WAIT_MS = 60_000
export const SHELL_AUTO_WAKE_LIMIT = 5
export const SHELL_NOT_FOUND_ERROR = '未找到作业或无权访问'
/** Node setTimeout 32 位有符号毫秒上限为 2,147,483,647ms（约 24.85 天），分段计时避免溢出缩成 1ms。 */
const SHELL_TIMEOUT_CHUNK_MS = 2_000_000_000

export type ShellNotificationState = 'none' | 'pending' | 'delivering' | 'done'

export interface ShellHostPrefixMessage {
  text: string
  origin?: ShellTurnOrigin
  jobIds: string[]
  kind: 'user_stopped' | 'event'
}

export interface ShellRewindTarget {
  removedCallIds: ReadonlySet<string>
  retainedCallIds?: ReadonlySet<string>
  removedShellJobIds?: ReadonlySet<string>
  removedTurnIds?: ReadonlySet<string>
}

export type ShellDeliveryOutcome = 'started' | 'busy' | 'held' | 'dropped'

export interface BackgroundShellPorts {
  parentState: (sessionId: string) => 'active' | 'archived' | 'missing'
  parentBusy: (sessionId: string) => boolean
  hasPendingSubagent?: (sessionId: string) => boolean
  /** 若最近一次有效输入来自非受信通道（如 HTTP），禁止自动唤醒，暂缓至下次受信桌面输入。 */
  canAutoWake?: (sessionId: string) => boolean
  deliver: (sessionId: string, text: string, origin: ShellTurnOrigin, jobIds: string[]) => ShellDeliveryOutcome
  onJobUpdated?: (summary: ShellJobSummary) => void
  hostEnv?: () => NodeJS.ProcessEnv
  /** 覆盖监督进程可执行文件（Windows 覆盖 Python Job 监督器，Linux 覆盖 Node 监督器） */
  nodeBin?: () => string
  /** M2 持久化根目录（<hostRoot>/shells/v1）；缺省时仅使用内存态（兼容纯内存单测）。 */
  hostRoot?: string
}

interface InternalJob {
  jobId: string
  sessionId: string
  turnId?: string
  callId: string
  dedupeKey: string
  commandSummary: string
  cwd: string
  status: ShellJobStatus
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
  stopReason?: ShellStopReason
  cleanupError?: string
  controlLost: boolean
  userStopped: boolean
  userStopNoticeSent: boolean
  notificationState: ShellNotificationState
  output: ShellOutputBuffer
  restored?: boolean
  restoredTotalBytes?: number
  restoredTruncated?: boolean
  logWriter?: ShellLogWriter
  logFlushPromise?: Promise<void>
  finalizePromise?: Promise<void>
  logBytes: number
  logTruncated: boolean
  logAvailable: boolean
  logError?: string
  logPendingDelete?: boolean
  child?: ChildProcess
  preparedCmd?: PreparedWindowsCommand
  timeoutTimer?: ReturnType<typeof setTimeout>
  stopPromise?: Promise<ShellJobSummary>
  pendingStopReason?: ShellStopReason
  stopRequested: boolean
  spawnAttempted: boolean
  startFrameWritten: boolean
  explicitStartError: boolean
  supervisorStarted: boolean
  waiters: Set<() => void>
  cleanupConfirmed: boolean
  childExited: boolean
  naturalExitCode?: number | null
  naturalExitSignal?: string | null
  handoffDone: boolean
  discardedByRewind: boolean
  outputStreamsDone: Promise<void>
  ctrlDone: Promise<void>
}

export interface StartBackgroundJobInput {
  sessionId: string
  turnId?: string
  callId: string
  command: string
  cwd: string
  timeoutSec?: number
  signal?: AbortSignal
  isAllowed: () => boolean
}

export interface ShellStartResult {
  summary: ShellJobSummary
  outputTail?: string
  deliveredJobIds: string[]
}

export interface ShellReadOutputInput {
  sessionId: string
  jobId: string
  offset?: number
  maxBytes?: number
  waitMs?: number
  signal?: AbortSignal
  forModel?: boolean
}

export interface ShellReadOutputResult {
  result: ShellOutputResult
  deliveredJobIds: string[]
}

export interface ShellStopResult {
  summary: ShellJobSummary
  outputTail: string
  deliveredJobIds: string[]
}

interface SessionNotifyState {
  deferred: boolean
  autoWakeCount: number
}

interface SupervisorControlEvent {
  type?: string
  code?: number | null
  signal?: string | null
  ok?: boolean
  error?: string
  reason?: string
}

function isSettledStatus(status: ShellJobStatus): boolean {
  return status === 'exited' || status === 'failed' || status === 'stopped' || status === 'lost'
}

/** 仅认领本次回执实际携带的终态（含 cleanup_failed 失联异常）。未提交时由回合收尾退回待送。 */
function claimTerminalNotice(job: InternalJob): string[] {
  if (!isShellJobTerminal(job.status) || job.notificationState !== 'pending') return []
  job.notificationState = 'delivering'
  return [job.jobId]
}

function formatControlLostError(detail: string): string {
  const base = detail.trim()
  if (base.includes('受管进程可能仍在运行')) return base
  return `监督进程已失联，受管进程可能仍在运行；无法继续停止，删除/换根/回退将受限（${base || '控制通道已断开'}）`
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function summarizeCommand(command: string): string {
  return redactCommandSummary(command)
}

function formatDurationMs(startedAt: number, endedAt?: number): string {
  const ms = Math.max(0, (endedAt ?? Date.now()) - startedAt)
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function toSummary(job: InternalJob): ShellJobSummary {
  const totalBytes = job.restored ? (job.restoredTotalBytes ?? job.logBytes) : job.output.totalBytes
  const truncated = job.restored ? (job.restoredTruncated ?? job.logTruncated) : job.output.truncated
  return {
    jobId: job.jobId,
    sessionId: job.sessionId,
    status: job.status,
    commandSummary: job.commandSummary,
    cwd: job.cwd,
    startedAt: job.startedAt,
    ...(job.endedAt !== undefined && { endedAt: job.endedAt }),
    ...(job.exitCode !== undefined && { exitCode: job.exitCode }),
    ...(job.signal !== undefined && { signal: job.signal }),
    ...(job.stopReason !== undefined && { stopReason: job.stopReason }),
    ...(job.cleanupError !== undefined && { cleanupError: job.cleanupError }),
    ...(job.controlLost && { controlLost: true }),
    totalBytes,
    truncated,
    ...(job.logBytes > 0 || job.logAvailable || job.logError !== undefined ? { logBytes: job.logWriter ? Math.max(job.logBytes, job.logWriter.writtenBytes) : job.logBytes } : {}),
    ...(job.logTruncated || job.logWriter?.truncated ? { logTruncated: true } : {}),
    ...(job.logAvailable || job.logError !== undefined ? { logAvailable: job.logAvailable } : {}),
    ...(job.logError !== undefined && { logError: job.logError }),
    ...(job.userStopped && { userStopped: true })
  }
}

function toStoredJob(job: InternalJob): StoredShellJob {
  const totalBytes = job.restored ? (job.restoredTotalBytes ?? job.logBytes) : job.output.totalBytes
  const truncated = job.restored ? (job.restoredTruncated ?? job.logTruncated) : job.output.truncated
  const logBytes = job.logWriter ? Math.max(job.logBytes, job.logWriter.writtenBytes) : job.logBytes
  const logTruncated = job.logTruncated || job.logWriter?.truncated === true
  const logError = job.logError ?? job.logWriter?.error
  return {
    jobId: job.jobId,
    sessionId: job.sessionId,
    ...(job.turnId !== undefined && { turnId: job.turnId }),
    callId: job.callId,
    commandSummary: job.commandSummary,
    cwd: job.cwd,
    status: job.status,
    startedAt: job.startedAt,
    ...(job.endedAt !== undefined && { endedAt: job.endedAt }),
    ...(job.exitCode !== undefined && { exitCode: job.exitCode }),
    ...(job.signal !== undefined && { signal: job.signal }),
    ...(job.stopReason !== undefined && { stopReason: job.stopReason }),
    ...(job.cleanupError !== undefined && { cleanupError: job.cleanupError }),
    ...(job.controlLost && { controlLost: true }),
    ...(job.userStopped && { userStopped: true }),
    totalBytes,
    truncated,
    logBytes,
    logTruncated,
    logAvailable: job.logAvailable,
    ...(logError !== undefined && { logError }),
    ...(job.logPendingDelete === true && { logPendingDelete: true })
  }
}

/** 解码 Windows Python 监督器输出的 5 字节二进制复用帧（[type:1][len:4 BE][payload]）。 */
function attachFramedStdout(
  stream: Readable,
  onOutput: (chunk: Buffer) => void,
  onCtrl: (event: SupervisorControlEvent) => void
): void {
  let pending: Buffer = Buffer.alloc(0)
  stream.on('data', (chunk: Buffer) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    while (pending.length >= 5) {
      const kind = pending[0]
      const len = pending.readUInt32BE(1)
      if (pending.length < 5 + len) break
      const payload = pending.subarray(5, 5 + len)
      pending = pending.subarray(5 + len)
      if (kind === 1 || kind === 2) {
        onOutput(payload)
      } else if (kind === 3) {
        try {
          onCtrl(JSON.parse(payload.toString('utf8')) as SupervisorControlEvent)
        } catch {
          // 忽略格式异常的控制帧
        }
      }
    }
  })
}

export class BackgroundShellService {
  private readonly jobs = new Map<string, InternalJob>()
  private readonly dedupe = new Map<string, string>()
  private readonly notifyState = new Map<string, SessionNotifyState>()
  private readonly storage: ShellStorage | undefined
  private readonly historyPaused: boolean = false
  private shuttingDown = false

  constructor(private readonly ports: BackgroundShellPorts) {
    if (ports.hostRoot !== undefined) {
      this.storage = new ShellStorage(ports.hostRoot, (sessionId, jobId) => {
        const pending = this.jobs.get(jobId)
        if (pending === undefined || pending.sessionId !== sessionId || pending.logPendingDelete !== true) return
        if (!this.storage?.removeLogFile(sessionId, jobId)) return
        this.dedupe.delete(pending.dedupeKey)
        this.jobs.delete(jobId)
        this.persistSession(sessionId, false)
      })
      const { jobs, dirtySessions, historyPaused } = this.storage.loadAll()
      if (historyPaused === true) {
        this.historyPaused = true
        return
      }
      for (const stored of jobs) {
        const dedupeKey = `${stored.sessionId}:${stored.turnId ?? ''}:${stored.callId}`
        const job: InternalJob = {
          jobId: stored.jobId,
          sessionId: stored.sessionId,
          ...(stored.turnId !== undefined && { turnId: stored.turnId }),
          callId: stored.callId,
          dedupeKey,
          commandSummary: stored.commandSummary,
          cwd: stored.cwd,
          status: stored.status,
          startedAt: stored.startedAt,
          ...(stored.endedAt !== undefined && { endedAt: stored.endedAt }),
          ...(stored.exitCode !== undefined && { exitCode: stored.exitCode }),
          ...(stored.signal !== undefined && { signal: stored.signal }),
          ...(stored.stopReason !== undefined && { stopReason: stored.stopReason }),
          ...(stored.cleanupError !== undefined && { cleanupError: stored.cleanupError }),
          controlLost: stored.controlLost === true,
          userStopped: stored.userStopped === true,
          // 重启不重放通知队列
          userStopNoticeSent: true,
          notificationState: 'done',
          output: new ShellOutputBuffer(SHELL_SETTLED_BUFFER_BYTES),
          restored: true,
          restoredTotalBytes: stored.totalBytes,
          restoredTruncated: stored.truncated,
          logBytes: stored.logBytes,
          logTruncated: stored.logTruncated,
          logAvailable: stored.logAvailable,
          ...(stored.logError !== undefined && { logError: stored.logError }),
          ...(stored.logPendingDelete === true && { logPendingDelete: true }),
          stopRequested: false,
          spawnAttempted: false,
          startFrameWritten: false,
          explicitStartError: false,
          supervisorStarted: false,
          waiters: new Set(),
          cleanupConfirmed: true,
          childExited: true,
          handoffDone: true,
          discardedByRewind: false,
          outputStreamsDone: Promise.resolve(),
          ctrlDone: Promise.resolve()
        }
        this.jobs.set(job.jobId, job)
        this.dedupe.set(dedupeKey, job.jobId)
      }
      for (const sessionId of dirtySessions) {
        this.persistSession(sessionId, false)
      }
      this.pruneHostLogs()
    }
  }

  private persistSession(sessionId: string, throwOnError = false): boolean {
    if (this.storage === undefined) return true
    if (this.historyPaused) {
      if (throwOnError) throw new Error('后台 Shell 待清理账本暂不可读，已暂停恢复与写入历史')
      return false
    }
    const records: StoredShellJob[] = []
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || job.discardedByRewind) continue
      records.push(toStoredJob(job))
    }
    try {
      this.storage.saveSession(sessionId, records)
      return true
    } catch (error) {
      if (throwOnError) throw error
      process.stderr.write(`[host] 保存后台 Shell 索引失败（${sessionId}）: ${String(error)}\n`)
      return false
    }
  }

  private flushLogWriter(job: InternalJob): Promise<void> {
    if (job.logFlushPromise !== undefined) return job.logFlushPromise
    const writer = job.logWriter
    if (writer === undefined) return Promise.resolve()
    const task = writer.flushAndClose().then((stats) => {
      job.logWriter = undefined
      job.logBytes = stats.logBytes
      job.logTruncated = job.logTruncated || stats.logTruncated
      job.logAvailable = stats.logAvailable
      if (stats.logError !== undefined) job.logError = stats.logError
    })
    job.logFlushPromise = task
    return task
  }

  private pruneHostLogs(): void {
    if (this.storage === undefined) return
    const candidates = [...this.jobs.values()]
      .filter((job) => !job.discardedByRewind && !job.logPendingDelete && isSettledStatus(job.status) && job.logAvailable)
      .sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt))
    let remaining = candidates.length
    if (remaining <= SHELL_HOST_LOG_LIMIT) return
    const dirtySessions = new Set<string>()
    for (const job of candidates) {
      if (remaining <= SHELL_HOST_LOG_LIMIT) break
      if (!this.storage.removeLogFile(job.sessionId, job.jobId)) continue
      job.logAvailable = false
      job.logError = '日志已清理'
      dirtySessions.add(job.sessionId)
      remaining--
    }
    for (const sessionId of dirtySessions) {
      this.persistSession(sessionId, false)
    }
  }

  private isShuttingDown(): boolean {
    return this.shuttingDown
  }

  private isCleanupConfirmed(job: InternalJob): boolean {
    return job.cleanupConfirmed
  }

  private isStopRequested(job: InternalJob): boolean {
    return job.stopRequested
  }

  private stateOf(sessionId: string): SessionNotifyState {
    let state = this.notifyState.get(sessionId)
    if (state === undefined) {
      state = { deferred: false, autoWakeCount: 0 }
      this.notifyState.set(sessionId, state)
    }
    return state
  }

  private activeCount(sessionId?: string): number {
    let count = 0
    for (const job of this.jobs.values()) {
      if (sessionId !== undefined && job.sessionId !== sessionId) continue
      if (isShellJobActive(job.status)) count++
    }
    return count
  }

  hasActive(sessionId: string): boolean {
    return this.activeCount(sessionId) > 0
  }

  private visibleJobs(sessionId: string): InternalJob[] {
    const active: InternalJob[] = []
    const terminal: InternalJob[] = []
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || job.discardedByRewind || job.logPendingDelete) continue
      if (isShellJobActive(job.status)) active.push(job)
      else terminal.push(job)
    }
    active.sort((a, b) => a.startedAt - b.startedAt)
    terminal.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
    return [...active, ...terminal.slice(0, SHELL_TERMINAL_HISTORY_LIMIT)]
  }

  list(sessionId: string): ShellJobSummary[] {
    return this.visibleJobs(sessionId).map(toSummary)
  }

  /** 与桌面列表、审批摘要分开。先裁剪再认领，不能吞掉未列出的作业或快照之后的退出。 */
  listForModel(sessionId: string): { jobs: ShellJobSummary[]; deliveredJobIds: string[] } {
    const visible = this.visibleJobs(sessionId)
    return { jobs: visible.map(toSummary), deliveredJobIds: visible.flatMap(claimTerminalNotice) }
  }

  private requireJob(sessionId: string, jobId: string): InternalJob {
    const job = this.jobs.get(jobId)
    if (job === undefined || job.sessionId !== sessionId || job.discardedByRewind || job.logPendingDelete) {
      throw new Error(SHELL_NOT_FOUND_ERROR)
    }
    return job
  }

  async start(input: StartBackgroundJobInput): Promise<ShellStartResult> {
    if (!input.isAllowed()) {
      throw new Error('后台 Shell 作业仅允许受信桌面主会话发起')
    }
    if (this.shuttingDown) {
      throw new Error('引擎正在退出，无法启动新的后台作业')
    }
    if (this.ports.parentState(input.sessionId) !== 'active') {
      throw new Error('当前会话不可用，无法启动新的后台作业')
    }
    if (input.signal?.aborted) {
      throw new Error('已中止')
    }
    if (input.timeoutSec !== undefined) {
      if (typeof input.timeoutSec !== 'number' || !Number.isFinite(input.timeoutSec) || input.timeoutSec <= 0) {
        throw new Error('timeout 必须是大于 0 的有限秒数')
      }
      if (!Number.isSafeInteger(Math.round(Date.now() + input.timeoutSec * 1000))) {
        throw new Error('timeout 超出可计时的最大期限')
      }
    }
    const dedupeKey = `${input.sessionId}:${input.turnId ?? ''}:${input.callId}`
    const existingId = this.dedupe.get(dedupeKey)
    if (existingId !== undefined) {
      const existing = this.jobs.get(existingId)
      if (existing !== undefined && !existing.discardedByRewind) {
        return {
          summary: toSummary(existing),
          ...(isShellJobTerminal(existing.status) && { outputTail: existing.output.readTail(4096).text }),
          deliveredJobIds: claimTerminalNotice(existing)
        }
      }
    }
    if (this.activeCount(input.sessionId) >= SHELL_MAX_JOBS_PER_SESSION) {
      throw new Error(`当前会话后台作业已达上限（${SHELL_MAX_JOBS_PER_SESSION}），请先查看 shell_list 并停止不需要的作业`)
    }
    if (this.activeCount() >= SHELL_MAX_JOBS_PER_HOST) {
      throw new Error(`Host 后台作业总计已达上限（${SHELL_MAX_JOBS_PER_HOST}），请先停止不需要的作业`)
    }

    const job: InternalJob = {
      jobId: randomUUID(),
      sessionId: input.sessionId,
      ...(input.turnId !== undefined && { turnId: input.turnId }),
      callId: input.callId,
      dedupeKey,
      commandSummary: summarizeCommand(input.command),
      cwd: input.cwd,
      status: 'starting',
      startedAt: Date.now(),
      controlLost: false,
      userStopped: false,
      userStopNoticeSent: false,
      notificationState: 'none',
      output: new ShellOutputBuffer(SHELL_ACTIVE_BUFFER_BYTES),
      logBytes: 0,
      logTruncated: false,
      logAvailable: false,
      stopRequested: false,
      spawnAttempted: false,
      startFrameWritten: false,
      explicitStartError: false,
      supervisorStarted: false,
      waiters: new Set(),
      cleanupConfirmed: false,
      childExited: false,
      handoffDone: false,
      discardedByRewind: false,
      outputStreamsDone: Promise.resolve(),
      ctrlDone: Promise.resolve()
    }
    this.jobs.set(job.jobId, job)
    this.dedupe.set(dedupeKey, job.jobId)
    // M2 启动前先落盘索引；保存失败则回滚名额并拒绝启动（§4.1）。
    try {
      this.persistSession(input.sessionId, true)
    } catch (error) {
      this.dedupe.delete(dedupeKey)
      this.jobs.delete(job.jobId)
      throw error
    }
    this.emitUpdated(job)

    const onPreHandoffAbort = (): void => {
      if (job.handoffDone) return
      void this.stopInternal(job, 'lifecycle')
    }
    input.signal?.addEventListener('abort', onPreHandoffAbort, { once: true })

    try {
      if (this.storage !== undefined) {
        const writer = await this.storage.openLogWriter(input.sessionId, job.jobId, {
          onError: () => { this.persistSession(job.sessionId, false) },
          onCapReached: () => {
            job.logTruncated = true
            this.persistSession(job.sessionId, false)
          }
        })
        job.logWriter = writer
        job.logAvailable = true
      }
      const prepared = await prepareWindowsCommandFile(input.command, input.signal)
      job.preparedCmd = prepared
      if (
        this.isStopRequested(job) ||
        isSignalAborted(input.signal) ||
        this.isShuttingDown() ||
        this.ports.parentState(input.sessionId) !== 'active'
      ) {
        await this.flushLogWriter(job)
        await this.cleanupCommandFile(job)
        this.finalizeJob(job, job.stopRequested ? 'stopped' : 'failed', {
          exitCode: null,
          signal: null,
          stopReason: job.pendingStopReason ?? 'lifecycle'
        })
        throw new Error('启动前已取消或停止')
      }

      const hostEnv = this.ports.hostEnv?.() ?? process.env
      const { shellPath, env } = buildBackgroundShellEnv(input.cwd, hostEnv)
      const isWin = process.platform === 'win32'
      const supervisorBin = isWin
        ? (this.ports.nodeBin?.() ?? resolveWindowsJobPython(hostEnv))
        : (this.ports.nodeBin?.() ?? process.execPath)
      const supervisorArgs = isWin
        // -I 隔离模式避免项目目录中的 json.py 等同名文件劫持标准库。
        ? ['-I', '-B', '-c', WINDOWS_JOB_SUPERVISOR_SCRIPT]
        : ['-e', SUPERVISOR_SCRIPT]
      const stdio: ['pipe', 'pipe', 'pipe'] | ['pipe', 'pipe', 'pipe', 'pipe'] = isWin
        ? ['pipe', 'pipe', 'pipe']
        : ['pipe', 'pipe', 'pipe', 'pipe']

      job.spawnAttempted = true
      const child = spawn(supervisorBin, supervisorArgs, {
        // 监督进程始终运行在受信临时目录，项目工作目录仅通过启动帧传给受管 Bash。
        cwd: tmpdir(),
        env,
        stdio,
        // Windows 与 Linux 均必须 detached，确保 Host 被强杀时监督进程仍能完成清理并自退；
        // Windows 另由 Job Object 的 KILL_ON_JOB_CLOSE 提供内核级兜底。
        detached: true,
        windowsHide: true
      })
      job.child = child
      child.unref()

      let pendingOutputStreams = isWin ? 1 : 2
      let resolveOutputStreams!: () => void
      job.outputStreamsDone = new Promise<void>((resolve) => {
        resolveOutputStreams = resolve
      })
      const markOutputStreamDone = (): void => {
        pendingOutputStreams--
        if (pendingOutputStreams <= 0) resolveOutputStreams()
      }
      let resolveCtrlDone!: () => void
      job.ctrlDone = new Promise<void>((resolve) => {
        resolveCtrlDone = resolve
      })

      let resolveStarted!: (value: void) => void
      let rejectStarted!: (error: Error) => void
      const startedPromise = new Promise<void>((resolve, reject) => {
        resolveStarted = resolve
        rejectStarted = reject
      })
      let settledStart = false
      const settleStartOk = (): void => {
        if (settledStart) return
        settledStart = true
        resolveStarted()
      }
      const settleStartErr = (err: Error): void => {
        if (settledStart) return
        settledStart = true
        rejectStarted(err)
      }

      const startTimer = setTimeout(() => {
        settleStartErr(new Error('后台作业监督进程启动超时'))
      }, SHELL_START_HANDOFF_TIMEOUT_MS)

      const handleCtrl = (event: SupervisorControlEvent): void => {
        if (event.type === 'started') {
          job.supervisorStarted = true
          clearTimeout(startTimer)
          settleStartOk()
        } else if (event.type === 'error') {
          clearTimeout(startTimer)
          settleStartErr(new Error(event.error ?? '启动后台命令失败'))
          if (!job.childExited) {
            job.childExited = true
            job.naturalExitCode = null
            job.naturalExitSignal = null
          }
          // 监督脚本明确报出启动失败（未启动受管子进程）视为已确认清理，释放名额。
          job.explicitStartError = true
          job.cleanupConfirmed = true
        } else if (event.type === 'childExit') {
          job.childExited = true
          job.naturalExitCode = event.code ?? null
          job.naturalExitSignal = event.signal ?? null
        } else if (event.type === 'cleanup') {
          job.cleanupConfirmed = event.ok === true
          if (event.ok === true) {
            this.onCleanupSucceeded(job)
          } else {
            this.onCleanupFailed(job, event.error ?? '进程树清理失败')
          }
        }
      }

      const appendOutput = (chunk: Buffer): void => {
        job.output.append(chunk)
        job.logWriter?.append(chunk)
      }
      if (isWin) {
        attachFramedStdout(child.stdout, appendOutput, handleCtrl)
        child.stdout.once('end', () => { markOutputStreamDone(); resolveCtrlDone() })
        child.stdout.once('error', () => { markOutputStreamDone(); resolveCtrlDone() })
        child.stderr.resume()
      } else {
        child.stdout.on('data', appendOutput)
        child.stderr.on('data', appendOutput)
        child.stdout.once('end', markOutputStreamDone)
        child.stdout.once('error', markOutputStreamDone)
        child.stderr.once('end', markOutputStreamDone)
        child.stderr.once('error', markOutputStreamDone)
        const ctrlStream = child.stdio[3] as Readable | null
        if (ctrlStream !== null) {
          const rl = createInterface({ input: ctrlStream, crlfDelay: Infinity })
          rl.on('line', (line) => {
            try { handleCtrl(JSON.parse(line) as SupervisorControlEvent) } catch { /* 忽略畸形帧 */ }
          })
          rl.once('close', resolveCtrlDone)
          ctrlStream.once('error', resolveCtrlDone)
        } else {
          resolveCtrlDone()
        }
      }

      child.once('error', (err) => {
        clearTimeout(startTimer)
        settleStartErr(err)
        if (child.pid === undefined) {
          // 监督进程本身未能创建（如 ENOENT / EACCES），绝无受管业务进程，立即结算释放名额。
          job.explicitStartError = true
          job.cleanupConfirmed = true
          resolveCtrlDone()
          void this.cleanupCommandFile(job)
          this.finalizeJob(job, job.stopRequested ? 'stopped' : 'failed', {
            exitCode: null,
            signal: null,
            stopReason: job.pendingStopReason ?? 'lifecycle'
          })
          return
        }
        void this.handleSupervisorGone(job, err.message)
      })
      child.once('exit', (code, signal) => {
        clearTimeout(startTimer)
        if (!settledStart) {
          settleStartErr(new Error(`监督进程启动即退出（code=${String(code)}, signal=${String(signal)}）`))
        }
        void this.handleSupervisorGone(job, `supervisor exited (code=${String(code)}, signal=${String(signal)})`)
      })

      child.stdin.on('error', () => {
        // 监督进程提前退出时写入控制帧会触发 EPIPE，交由 exit/error 分支处理。
      })
      if (child.pid !== undefined) job.startFrameWritten = true
      child.stdin.write(JSON.stringify({ op: 'start', shellPath, command: prepared.command, cwd: input.cwd }) + '\n')

      try {
        await startedPromise
      } finally {
        clearTimeout(startTimer)
      }

      // 交接点：在同一同步段内复核取消/停止与会话状态、置 running 并解除本轮取消监听。
      if (
        this.isStopRequested(job) ||
        isSignalAborted(input.signal) ||
        this.isShuttingDown() ||
        this.ports.parentState(input.sessionId) !== 'active'
      ) {
        await this.stopInternal(job, job.pendingStopReason ?? 'lifecycle')
        throw new Error('启动期间已取消或停止')
      }
      if (job.status === 'starting') {
        job.status = 'running'
        this.persistSession(job.sessionId)
        this.emitUpdated(job)
      }
      job.handoffDone = true
      input.signal?.removeEventListener('abort', onPreHandoffAbort)

      if (input.timeoutSec !== undefined) {
        this.scheduleJobTimeout(job, job.startedAt + Math.round(input.timeoutSec * 1000))
      }

      return {
        summary: toSummary(job),
        ...(isShellJobTerminal(job.status) && { outputTail: job.output.readTail(4096).text }),
        deliveredJobIds: claimTerminalNotice(job)
      }
    } catch (error) {
      input.signal?.removeEventListener('abort', onPreHandoffAbort)
      if (!isShellJobTerminal(job.status)) {
        if (job.child !== undefined && job.child.pid !== undefined && !job.cleanupConfirmed) {
          await this.stopInternal(job, job.pendingStopReason ?? 'lifecycle')
        } else {
          await this.flushLogWriter(job)
          await this.cleanupCommandFile(job)
          this.finalizeJob(job, job.stopRequested ? 'stopped' : 'failed', {
            exitCode: null,
            signal: null,
            stopReason: job.pendingStopReason ?? 'lifecycle'
          })
        }
      }
      if (job.status === 'cleanup_failed' && job.controlLost) {
        const detail = error instanceof Error ? error.message : String(error)
        const diag = job.cleanupError ?? detail
        throw new Error(
          `后台作业启动状态未确认（jobId=${job.jobId}）：命令可能已执行或仍在运行，请先核查现场并避免重复执行。原错误：${detail}；诊断：${diag}`
        )
      }
      throw error
    }
  }

  async readOutput(input: ShellReadOutputInput): Promise<ShellReadOutputResult> {
    const job = this.requireJob(input.sessionId, input.jobId)
    if (input.offset !== undefined) {
      if (typeof input.offset !== 'number' || !Number.isSafeInteger(input.offset) || input.offset < 0) {
        throw new Error('offset 必须是非负整数')
      }
    }
    const maxBytes = input.maxBytes === undefined
      ? SHELL_DEFAULT_OUTPUT_BYTES
      : Math.min(Math.max(4, Math.floor(input.maxBytes)), SHELL_MAX_OUTPUT_BYTES)
    const waitMs = input.waitMs === undefined
      ? 0
      : Math.min(Math.max(0, Math.floor(input.waitMs)), SHELL_MAX_WAIT_MS)
    let timedOut = false

    if (waitMs > 0 && !isShellJobTerminal(job.status)) {
      if (input.signal?.aborted) {
        timedOut = true
      } else {
        timedOut = await this.waitForTerminal(job, waitMs, input.signal)
      }
    }

    const logBytesNow = job.logWriter ? Math.max(job.logBytes, job.logWriter.writtenBytes) : job.logBytes
    const logTruncatedNow = job.logTruncated || job.logWriter?.truncated === true
    const logErrorNow = job.logError ?? job.logWriter?.error
    const totalBytes = job.restored ? Math.max(job.restoredTotalBytes ?? 0, logBytesNow) : job.output.totalBytes
    const activeAtRead = !isShellJobTerminal(job.status)
    const commonMeta = {
      jobId: job.jobId,
      status: job.status,
      ...(waitMs > 0 && timedOut && { timedOut: true }),
      ...(job.exitCode !== undefined && { exitCode: job.exitCode }),
      ...(job.signal !== undefined && { signal: job.signal }),
      ...(job.stopReason !== undefined && { stopReason: job.stopReason }),
      ...(job.cleanupError !== undefined && { cleanupError: job.cleanupError }),
      ...(job.controlLost && { controlLost: true })
    }
    // 仅当本次回执实际携带终态时才认领通知，避免读取期间进程退出却向模型返回 running 并吞掉失败提醒。
    const deliveredForReceipt = (): string[] =>
      input.forModel && isShellJobTerminal(commonMeta.status) ? claimTerminalNotice(job) : []

    if (input.offset !== undefined) {
      if (this.storage === undefined) {
        return {
          result: {
            ...commonMeta,
            text: '',
            totalBytes,
            truncated: job.output.truncated,
            source: 'none',
            offset: input.offset,
            nextOffset: input.offset,
            logBytes: 0,
            logTruncated: false,
            logAvailable: false,
            logError: '未启用磁盘日志'
          },
          deliveredJobIds: deliveredForReceipt()
        }
      }
      const slice = await this.storage.readLog(job.sessionId, job.jobId, {
        offset: input.offset,
        maxBytes,
        logTruncated: logTruncatedNow,
        logAvailable: job.logAvailable,
        logError: logErrorNow,
        active: activeAtRead
      })
      return {
        result: {
          ...commonMeta,
          text: slice.text,
          totalBytes: Math.max(totalBytes, slice.logBytes),
          truncated: slice.truncated,
          source: slice.source,
          ...(slice.offset !== undefined && { offset: slice.offset }),
          ...(slice.nextOffset !== undefined && { nextOffset: slice.nextOffset }),
          logBytes: slice.logBytes,
          ...(slice.logTruncated && { logTruncated: true }),
          logAvailable: slice.logAvailable,
          ...(slice.logError !== undefined && { logError: slice.logError })
        },
        deliveredJobIds: deliveredForReceipt()
      }
    }

    const useMemory = !job.restored && (job.output.totalBytes > 0 || isShellJobActive(job.status) || !job.logAvailable)
    if (useMemory) {
      const tail = job.output.readTail(maxBytes)
      const previewUrls = extractLocalPreviewUrls(tail.text)
      return {
        result: {
          ...commonMeta,
          text: tail.text,
          totalBytes: tail.totalBytes,
          truncated: tail.truncated,
          source: 'memory',
          ...(this.storage !== undefined && {
            logBytes: logBytesNow,
            ...(logTruncatedNow && { logTruncated: true }),
            logAvailable: job.logAvailable,
            ...(logErrorNow !== undefined && { logError: logErrorNow })
          }),
          ...(previewUrls.length > 0 && { previewUrls })
        },
        deliveredJobIds: deliveredForReceipt()
      }
    }

    if (this.storage !== undefined) {
      const slice = await this.storage.readLog(job.sessionId, job.jobId, {
        maxBytes,
        logTruncated: logTruncatedNow,
        logAvailable: job.logAvailable,
        logError: logErrorNow,
        active: activeAtRead
      })
      const previewUrls = extractLocalPreviewUrls(slice.text)
      return {
        result: {
          ...commonMeta,
          text: slice.text,
          totalBytes: Math.max(totalBytes, slice.logBytes),
          truncated: slice.truncated,
          source: slice.source,
          logBytes: slice.logBytes,
          ...(slice.logTruncated && { logTruncated: true }),
          logAvailable: slice.logAvailable,
          ...(slice.logError !== undefined && { logError: slice.logError }),
          ...(previewUrls.length > 0 && { previewUrls })
        },
        deliveredJobIds: deliveredForReceipt()
      }
    }

    return {
      result: {
        ...commonMeta,
        text: '',
        totalBytes,
        truncated: job.restoredTruncated === true,
        source: 'none',
        logBytes: 0,
        logAvailable: false,
        logError: job.logError ?? '日志不可用'
      },
      deliveredJobIds: deliveredForReceipt()
    }
  }

  async stop(sessionId: string, jobId: string, initiatedBy: 'model' | 'user' | 'lifecycle', signal?: AbortSignal): Promise<ShellStopResult> {
    const job = this.requireJob(sessionId, jobId)
    if (isSettledStatus(job.status)) {
      if (initiatedBy === 'lifecycle') job.notificationState = 'done'
      return {
        summary: toSummary(job),
        outputTail: job.output.readTail(4096).text,
        deliveredJobIds: initiatedBy === 'model' ? claimTerminalNotice(job) : []
      }
    }
    // 进程已确认退出并进入日志收尾时，不再覆写停止原因，等待原收尾结果返回。
    if (job.finalizePromise !== undefined) {
      if (initiatedBy === 'lifecycle') job.notificationState = 'done'
      await this.waitWithDeadline(job.finalizePromise, SHELL_STOP_WAIT_MS, signal)
      const summary = toSummary(job)
      return {
        summary,
        outputTail: job.output.readTail(4096).text,
        deliveredJobIds: initiatedBy === 'model' && isShellJobTerminal(summary.status) ? claimTerminalNotice(job) : []
      }
    }
    if (initiatedBy === 'user') {
      job.userStopped = true
      if (job.notificationState === 'pending') job.notificationState = 'none'
    }
    if (initiatedBy === 'lifecycle') {
      job.notificationState = 'done'
    }

    const stopWork = this.stopInternal(job, initiatedBy)
    const waitResult = await this.waitWithDeadline(stopWork, SHELL_STOP_WAIT_MS, signal)
    const summary = waitResult ?? toSummary(job)
    return {
      summary,
      outputTail: job.output.readTail(4096).text,
      deliveredJobIds: initiatedBy === 'model' && isShellJobTerminal(summary.status) ? claimTerminalNotice(job) : []
    }
  }

  async stopAllForSession(sessionId: string, reason: 'lifecycle' | 'user' = 'lifecycle'): Promise<ShellJobSummary[]> {
    const targets = [...this.jobs.values()].filter((job) => job.sessionId === sessionId && isShellJobActive(job.status))
    for (const job of targets) {
      if (reason === 'lifecycle') job.notificationState = 'done'
      else job.userStopped = true
    }
    return await Promise.all(targets.map((job) => this.stopInternal(job, reason)))
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const targets = [...this.jobs.values()].filter((job) => isShellJobActive(job.status))
    for (const job of targets) job.notificationState = 'done'
    const results = await Promise.allSettled(targets.map((job) => this.stopInternal(job, 'lifecycle')))
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.status === 'cleanup_failed') {
        process.stderr.write(`[host] 退出时后台作业清理失败（${result.value.jobId}）: ${result.value.cleanupError ?? '未知原因'}\n`)
      } else if (result.status === 'rejected') {
        process.stderr.write(`[host] 退出时后台作业停止异常: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}\n`)
      }
    }
    const pendingWork = [...this.jobs.values()].flatMap((job) => {
      const tasks: Promise<void>[] = []
      if (job.finalizePromise !== undefined) tasks.push(job.finalizePromise)
      if (job.logWriter !== undefined || job.logFlushPromise !== undefined) tasks.push(this.flushLogWriter(job))
      return tasks
    })
    if (pendingWork.length > 0) {
      await Promise.allSettled(pendingWork)
      const dirtySessions = new Set([...this.jobs.values()].map((job) => job.sessionId))
      for (const sessionId of dirtySessions) this.persistSession(sessionId, false)
    }
  }

  /**
   * 当前用户回合还要请求模型时，顺带告知本回合已正常退出的作业。
   * 父回合仍忙，空闲投递无法抢跑。这里只取快照，steer 拒收、取消或未写入转录都保留 pending。
   */
  peekTurnCompletions(sessionId: string, turnId: string): { text: string; origin: ShellTurnOrigin } | undefined {
    if (this.shuttingDown || this.notifyState.get(sessionId)?.deferred || this.ports.parentState(sessionId) !== 'active' ||
        this.ports.canAutoWake?.(sessionId) === false) return
    const jobs = [...this.jobs.values()].filter(job =>
      job.sessionId === sessionId && job.turnId === turnId && job.status === 'exited' &&
      job.notificationState === 'pending' && !job.userStopped && !job.discardedByRewind
    )
    if (jobs.length > 0) return { text: buildShellEventReminder(jobs), origin: buildShellOrigin(jobs) }
  }

  /** 工具、合成回合确认已认领的通知。随在途回合提交的宿主消息只确认快照内仍待送的作业。 */
  confirmDelivered(sessionId: string, jobIds: readonly string[], expected: 'delivering' | 'pending' = 'delivering'): void {
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (job !== undefined && job.sessionId === sessionId && job.notificationState === expected) {
        job.notificationState = 'done'
      }
    }
    this.pruneTerminalHistory(sessionId)
  }

  releaseDelivery(sessionId: string, jobIds: readonly string[]): void {
    let released = false
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (job !== undefined && job.sessionId === sessionId && job.notificationState === 'delivering' && !job.userStopped && !job.discardedByRewind) {
        job.notificationState = 'pending'
        released = true
      }
    }
    if (released) this.routeIdle(sessionId)
  }

  requeueDelivery(sessionId: string, jobIds: readonly string[]): void {
    this.stateOf(sessionId).deferred = true
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (job !== undefined && job.sessionId === sessionId && job.notificationState === 'delivering' && !job.userStopped && !job.discardedByRewind) {
        job.notificationState = 'pending'
      }
    }
  }

  deferDelivery(sessionId: string): void {
    this.stateOf(sessionId).deferred = true
  }

  onUserSubmit(sessionId: string): void {
    const state = this.stateOf(sessionId)
    state.deferred = false
    state.autoWakeCount = 0
  }

  /** 仅读取当前待随受信桌面输入带入的提醒，不提前标记已送达（须在转录写入成功后逐条 confirmHostPrefix）。 */
  peekHostPrefix(sessionId: string): ShellHostPrefixMessage[] {
    const messages: ShellHostPrefixMessage[] = []
    const userStoppedJobs: InternalJob[] = []
    const pendingJobs: InternalJob[] = []
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || job.discardedByRewind) continue
      if (job.userStopped && !job.userStopNoticeSent && isSettledStatus(job.status)) {
        userStoppedJobs.push(job)
      } else if (isShellJobTerminal(job.status) && job.notificationState === 'pending') {
        pendingJobs.push(job)
      }
    }
    if (userStoppedJobs.length > 0) {
      messages.push({
        text: buildUserStoppedReminder(userStoppedJobs),
        origin: buildShellOrigin(userStoppedJobs),
        jobIds: userStoppedJobs.map((j) => j.jobId),
        kind: 'user_stopped'
      })
    }
    if (pendingJobs.length > 0) {
      messages.push({
        text: buildShellEventReminder(pendingJobs),
        origin: buildShellOrigin(pendingJobs),
        jobIds: pendingJobs.map((j) => j.jobId),
        kind: 'event'
      })
    }
    return messages
  }

  /** 在单条宿主提醒实际追加进转录后确认该条对应的作业，防写入失败丢提醒或双投。 */
  confirmHostPrefix(sessionId: string, jobIds: readonly string[], kind: 'user_stopped' | 'event'): void {
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (job === undefined || job.sessionId !== sessionId || job.discardedByRewind) continue
      if (kind === 'user_stopped') {
        job.userStopNoticeSent = true
        job.notificationState = 'done'
      } else if (job.notificationState === 'pending' || job.notificationState === 'delivering') {
        job.notificationState = 'done'
      }
    }
    this.pruneTerminalHistory(sessionId)
  }

  takeHostPrefix(sessionId: string): ShellHostPrefixMessage[] {
    const messages = this.peekHostPrefix(sessionId)
    for (const message of messages) {
      this.confirmHostPrefix(sessionId, message.jobIds, message.kind)
    }
    return messages
  }

  /** 提交项目换根前先持久化撤销范围；账本不可读或无法写入时抛错阻断换根。 */
  prepareRetire(sessionId: string): PreparedShellRevocation | undefined {
    if (this.storage === undefined) return undefined
    if (this.historyPaused) throw new Error('后台 Shell 待清理账本暂不可读，暂时无法确认旧作业清理')
    const knownJobIds = [...this.jobs.values()]
      .filter((job) => job.sessionId === sessionId && !isShellJobActive(job.status))
      .map((job) => job.jobId)
    return this.storage.prepareRetire(sessionId, knownJobIds)
  }

  /** 提交对话回退前先持久化撤销范围；账本不可读或无法写入时抛错阻断回退。 */
  prepareRewind(sessionId: string, target: ReadonlySet<string> | ShellRewindTarget): PreparedShellRevocation | undefined {
    if (this.storage === undefined) return undefined
    if (this.historyPaused) throw new Error('后台 Shell 待清理账本暂不可读，暂时无法确认回退作业清理')
    const info: ShellRewindTarget = target instanceof Set
      ? { removedCallIds: target }
      : (target as ShellRewindTarget)
    const hasExactScope = (info.removedShellJobIds?.size ?? 0) > 0 || (info.removedTurnIds?.size ?? 0) > 0
    if (!hasExactScope && info.removedCallIds.size === 0) return undefined
    const matchedJobIds = [...this.jobs.values()]
      .filter((job) =>
        job.sessionId === sessionId &&
        !isShellJobActive(job.status) &&
        (
          info.removedShellJobIds?.has(job.jobId) === true ||
          (job.turnId !== undefined && info.removedTurnIds?.has(job.turnId) === true) ||
          (!hasExactScope && info.removedCallIds.has(job.callId) && info.retainedCallIds?.has(job.callId) !== true)
        )
      )
      .map((job) => job.jobId)
    return this.storage.prepareRewind(sessionId, info, matchedJobIds)
  }

  /** 项目换根或移除项目提交成功后，先清空索引防止重启复活，若占用/不可写则登记父目录待清理账本。 */
  retireSession(sessionId: string): void {
    let activeRemaining = false
    const removedJobs: InternalJob[] = []
    for (const [id, job] of this.jobs) {
      if (job.sessionId !== sessionId) continue
      if (isShellJobActive(job.status)) {
        activeRemaining = true
        continue
      }
      removedJobs.push(job)
      this.dedupe.delete(job.dedupeKey)
      this.jobs.delete(id)
    }
    const indexCleared = this.persistSession(sessionId, false)
    const failedLogIds: string[] = []
    for (const job of removedJobs) {
      void this.flushLogWriter(job)
      if (this.storage !== undefined && !this.storage.removeLogFile(sessionId, job.jobId)) {
        failedLogIds.push(job.jobId)
      }
    }
    let dirRemoved = activeRemaining
    if (!activeRemaining) {
      try {
        this.storage?.removeSessionDir(sessionId)
        dirRemoved = true
      } catch (error) {
        process.stderr.write(`[host] 换根清理后台 Shell 目录失败（${sessionId}）: ${String(error)}\n`)
      }
    }
    if (this.storage !== undefined && (!indexCleared || failedLogIds.length > 0 || !dirRemoved)) {
      const disk = this.storage.collectSessionJobIds(sessionId)
      const allIds = new Set<string>(disk.jobIds)
      for (const job of removedJobs) allIds.add(job.jobId)
      this.storage.recordPendingRevocation(sessionId, {
        jobIds: indexCleared ? failedLogIds : allIds,
        ...(!disk.indexReadable && { retireBefore: Date.now() })
      })
    }
    this.notifyState.delete(sessionId)
  }

  routeIdle(sessionId: string): void {
    if (this.shuttingDown) return
    const state = this.stateOf(sessionId)
    if (state.deferred || state.autoWakeCount >= SHELL_AUTO_WAKE_LIMIT) return
    if (this.ports.parentState(sessionId) !== 'active') return
    if (this.ports.parentBusy(sessionId)) return
    if (this.ports.canAutoWake?.(sessionId) === false) return
    if (this.ports.hasPendingSubagent?.(sessionId)) return

    const pending = [...this.jobs.values()].filter(
      (job) => job.sessionId === sessionId && !job.discardedByRewind && !job.userStopped && isShellJobTerminal(job.status) && job.notificationState === 'pending'
    )
    if (pending.length === 0) return

    for (const job of pending) job.notificationState = 'delivering'
    const text = buildShellEventReminder(pending)
    const origin = buildShellOrigin(pending)
    const jobIds = pending.map((job) => job.jobId)
    const outcome = this.ports.deliver(sessionId, text, origin, jobIds)
    if (outcome === 'started') {
      state.autoWakeCount++
      return
    }
    if (outcome === 'dropped') {
      for (const job of pending) job.notificationState = 'done'
      this.pruneTerminalHistory(sessionId)
      return
    }
    for (const job of pending) {
      if (job.notificationState === 'delivering') job.notificationState = 'pending'
    }
  }

  onParentRewound(sessionId: string, target: ReadonlySet<string> | ShellRewindTarget): void {
    const info: ShellRewindTarget = target instanceof Set
      ? { removedCallIds: target }
      : (target as ShellRewindTarget)
    const hasExactScope = (info.removedShellJobIds?.size ?? 0) > 0 || (info.removedTurnIds?.size ?? 0) > 0
    if (!hasExactScope && info.removedCallIds.size === 0) return
    const matchedJobIds: string[] = []
    const failedRemoveIds: string[] = []
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || isShellJobActive(job.status)) continue
      const matched = info.removedShellJobIds?.has(job.jobId) === true ||
        (job.turnId !== undefined && info.removedTurnIds?.has(job.turnId) === true) ||
        (!hasExactScope && info.removedCallIds.has(job.callId) && info.retainedCallIds?.has(job.callId) !== true)
      if (matched) {
        matchedJobIds.push(job.jobId)
        job.notificationState = 'done'
        job.userStopNoticeSent = true
        if (this.storage !== undefined && !this.storage.removeLogFile(sessionId, job.jobId)) {
          // 读者占用或删除失败时保留索引待删标记，避免磁盘留下索引外孤立文件；list/read 均跳过该项。
          failedRemoveIds.push(job.jobId)
          job.logPendingDelete = true
          job.logAvailable = false
          job.logError = '已随回退清理'
        } else {
          job.discardedByRewind = true
          job.logAvailable = false
          job.logError = '已随回退清理'
        }
      }
    }
    const indexSaved = this.persistSession(sessionId, false)
    if (this.storage !== undefined && matchedJobIds.length > 0 && (!indexSaved || failedRemoveIds.length > 0)) {
      this.storage.recordPendingRevocation(sessionId, {
        jobIds: indexSaved ? failedRemoveIds : matchedJobIds
      })
    }
    this.pruneTerminalHistory(sessionId)
  }

  async stopParentForDelete(sessionId: string): Promise<void> {
    const results = await this.stopAllForSession(sessionId, 'lifecycle')
    const failed = results.filter((item) => item.status === 'cleanup_failed')
    if (failed.length > 0) {
      const detail = failed.map((item) => `${item.jobId}: ${item.cleanupError ?? '清理失败'}`).join('；')
      process.stderr.write(`[host] 删除会话前后台作业清理未确认（${sessionId}），保留诊断记录：${detail}\n`)
      throw new Error(`删除会话前后台作业清理失败：${detail}`)
    }
    const targets = [...this.jobs.values()].filter((job) => job.sessionId === sessionId)
    for (const job of targets) {
      if (job.finalizePromise !== undefined) await job.finalizePromise
      await this.flushLogWriter(job)
    }
    // 物理删除失败（如 EACCES）直接抛错，并保留内存记录供下次重试清理。
    this.storage?.removeSessionDir(sessionId)
    for (const job of targets) {
      this.dedupe.delete(job.dedupeKey)
      this.jobs.delete(job.jobId)
    }
    this.notifyState.delete(sessionId)
  }

  private stopInternal(job: InternalJob, reason: ShellStopReason): Promise<ShellJobSummary> {
    if (isSettledStatus(job.status)) {
      return Promise.resolve(toSummary(job))
    }
    // 监督进程已失联、不存在存活的控制渠道：不得伪造重试或清名额，直接返回诊断摘要。
    if (job.status === 'cleanup_failed' && job.controlLost) {
      return Promise.resolve(toSummary(job))
    }
    // 退出与清理已确认并正在等待日志刷盘收尾，保留原退出结果而不被迟到停止覆盖。
    if (job.finalizePromise !== undefined) {
      return job.finalizePromise.then(() => toSummary(job))
    }
    job.stopRequested = true
    job.pendingStopReason ??= reason
    if (job.stopPromise !== undefined) return job.stopPromise
    if (job.timeoutTimer !== undefined) {
      clearTimeout(job.timeoutTimer)
      job.timeoutTimer = undefined
    }
    job.status = 'stopping'
    this.persistSession(job.sessionId, false)
    this.emitUpdated(job)

    const work = new Promise<ShellJobSummary>((resolve) => {
      const finish = (): void => resolve(toSummary(job))
      const onWaiter = (): void => {
        if (isShellJobTerminal(job.status)) {
          job.waiters.delete(onWaiter)
          finish()
        }
      }
      // 尚在准备命令文件、未进入 spawn：不报错为 cleanup_failed，等待 start() 感知 stopRequested 并收尾。
      if (!job.spawnAttempted) {
        job.waiters.add(onWaiter)
        return
      }
      if (job.child === undefined || job.child.pid === undefined) {
        job.cleanupConfirmed = true
        void this.cleanupCommandFile(job)
        this.finalizeJob(job, 'stopped', { exitCode: null, signal: null, stopReason: job.pendingStopReason })
        finish()
        return
      }
      if (job.child.exitCode !== null || job.child.signalCode !== null) {
        void this.waitCtrlDrain(job).then(() => {
          if (isSettledStatus(job.status)) {
            finish()
            return
          }
          if (this.isCleanupConfirmed(job)) {
            if (job.explicitStartError) {
              void this.cleanupCommandFile(job)
              this.finalizeJob(job, job.stopRequested ? 'stopped' : 'failed', {
                exitCode: null,
                signal: null,
                stopReason: job.pendingStopReason ?? 'lifecycle'
              })
            } else {
              this.onCleanupSucceeded(job)
            }
          } else {
            this.onCleanupFailed(job, job.cleanupError ?? '监督进程已退出', { controlLost: true })
          }
          finish()
        })
        return
      }
      job.waiters.add(onWaiter)
      try {
        if (job.child.stdin === null || job.child.stdin.destroyed || !job.child.stdin.writable) {
          throw new Error('监督进程控制管道不可写')
        }
        job.child.stdin.write(JSON.stringify({ op: 'stop' }) + '\n')
      } catch (err) {
        this.onCleanupFailed(job, err instanceof Error ? err.message : String(err), { controlLost: true })
        job.waiters.delete(onWaiter)
        finish()
      }
    }).finally(() => {
      if (job.status === 'cleanup_failed') job.stopPromise = undefined
    })

    job.stopPromise = work
    return work
  }

  private scheduleJobTimeout(job: InternalJob, deadlineAt: number): void {
    if (job.timeoutTimer !== undefined) {
      clearTimeout(job.timeoutTimer)
      job.timeoutTimer = undefined
    }
    if (isShellJobTerminal(job.status) || job.stopRequested) return
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) {
      if (job.status === 'running' || job.status === 'starting') {
        void this.stopInternal(job, 'timeout')
      }
      return
    }
    const delay = Math.min(remaining, SHELL_TIMEOUT_CHUNK_MS)
    job.timeoutTimer = setTimeout(() => {
      job.timeoutTimer = undefined
      this.scheduleJobTimeout(job, deadlineAt)
    }, delay)
    job.timeoutTimer.unref()
  }

  private waitCtrlDrain(job: InternalJob): Promise<void> {
    return Promise.race([
      job.ctrlDone,
      new Promise<void>((resolve) => setTimeout(resolve, 100))
    ])
  }

  private onCleanupSucceeded(job: InternalJob): void {
    if (job.timeoutTimer !== undefined) {
      clearTimeout(job.timeoutTimer)
      job.timeoutTimer = undefined
    }
    if (job.finalizePromise !== undefined) return
    // 等管道读完并完成日志刷盘后，才统一落终态、写索引、发事件与唤醒等待者。
    const waitStreams = Promise.race([
      job.outputStreamsDone,
      new Promise<void>((resolve) => setTimeout(resolve, 1_500))
    ])
    job.finalizePromise = waitStreams.then(async () => {
      await this.flushLogWriter(job)
      await this.cleanupCommandFile(job)
      if (isSettledStatus(job.status)) {
        this.persistSession(job.sessionId, false)
        return
      }
      if (job.pendingStopReason !== undefined) {
        if (job.pendingStopReason === 'timeout') {
          this.finalizeJob(job, 'failed', {
            exitCode: job.naturalExitCode ?? null,
            signal: job.naturalExitSignal ?? null,
            stopReason: 'timeout'
          })
        } else {
          this.finalizeJob(job, 'stopped', {
            exitCode: job.naturalExitCode ?? null,
            signal: job.naturalExitSignal ?? null,
            stopReason: job.pendingStopReason
          })
        }
        return
      }
      const code = job.naturalExitCode ?? null
      const sig = job.naturalExitSignal ?? null
      const status: ShellTerminalStatus = code === 0 && sig === null ? 'exited' : 'failed'
      this.finalizeJob(job, status, { exitCode: code, signal: sig })
    })
  }

  private onCleanupFailed(job: InternalJob, error: string, options?: { controlLost?: boolean }): void {
    if (isSettledStatus(job.status)) return
    if (job.timeoutTimer !== undefined) {
      clearTimeout(job.timeoutTimer)
      job.timeoutTimer = undefined
    }
    const lost = options?.controlLost === true || job.controlLost
    if (lost) job.controlLost = true
    job.cleanupError = lost ? formatControlLostError(error) : error
    job.status = 'cleanup_failed'
    job.endedAt ??= Date.now()
    job.stopPromise = undefined
    // 运行中意外失联/清理失败：对原本允许通知的已交接作业交付一次异常提醒，遵守暂缓、用户点停和生命周期清理规则。
    if (job.handoffDone && job.notificationState === 'none' && !job.userStopped && job.pendingStopReason !== 'lifecycle') {
      job.notificationState = 'pending'
    }
    void this.flushLogWriter(job).then(() => this.persistSession(job.sessionId, false))
    this.persistSession(job.sessionId, false)
    this.emitUpdated(job)
    this.notifyWaiters(job)
    if (job.notificationState === 'pending') {
      this.routeIdle(job.sessionId)
    }
  }

  private async handleSupervisorGone(job: InternalJob, detail: string): Promise<void> {
    if (isSettledStatus(job.status)) return
    // 先等控制管道排空（有界 100ms），避免在读取到最后的 error / cleanup 帧前误判。
    await this.waitCtrlDrain(job)
    if (isSettledStatus(job.status)) return
    if (this.isCleanupConfirmed(job)) {
      if (job.explicitStartError) {
        await this.cleanupCommandFile(job)
        this.finalizeJob(job, job.stopRequested ? 'stopped' : 'failed', {
          exitCode: null,
          signal: null,
          stopReason: job.pendingStopReason ?? 'lifecycle'
        })
      } else {
        this.onCleanupSucceeded(job)
      }
      return
    }
    if (!job.startFrameWritten) {
      // 尚未向有效监督进程发出启动帧（如监督器自身 ENOENT 未创建），不存在受管子进程，释放名额。
      job.cleanupConfirmed = true
      await this.cleanupCommandFile(job)
      this.finalizeJob(job, job.stopRequested ? 'stopped' : 'failed', {
        exitCode: null,
        signal: null,
        stopReason: job.pendingStopReason ?? 'lifecycle'
      })
      return
    }
    await this.cleanupCommandFile(job)
    this.onCleanupFailed(job, detail, { controlLost: true })
  }

  private finalizeJob(
    job: InternalJob,
    status: ShellTerminalStatus,
    info: { exitCode: number | null; signal: string | null; stopReason?: ShellStopReason }
  ): void {
    job.status = status
    job.endedAt = Date.now()
    job.exitCode = info.exitCode
    job.signal = info.signal
    if (info.stopReason !== undefined) job.stopReason = info.stopReason
    job.cleanupError = undefined
    job.output.shrink(SHELL_SETTLED_BUFFER_BYTES)
    if (job.notificationState === 'none' && !job.userStopped && info.stopReason !== 'lifecycle') {
      job.notificationState = 'pending'
    }
    this.emitUpdated(job)
    this.notifyWaiters(job)
    this.pruneTerminalHistory(job.sessionId)
    this.persistSession(job.sessionId, false)
    if (job.logWriter !== undefined || job.logFlushPromise !== undefined) {
      void this.flushLogWriter(job).then(() => this.persistSession(job.sessionId, false))
    }
    if (job.notificationState === 'pending') {
      this.routeIdle(job.sessionId)
    }
  }

  private pruneTerminalHistory(sessionId: string): void {
    const settled = [...this.jobs.values()]
      .filter((job) =>
        job.sessionId === sessionId &&
        !job.discardedByRewind &&
        !job.logPendingDelete &&
        isSettledStatus(job.status) &&
        job.notificationState !== 'pending' &&
        job.notificationState !== 'delivering' &&
        (!job.userStopped || job.userStopNoticeSent)
      )
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
    let changed = false
    for (const stale of settled.slice(SHELL_TERMINAL_HISTORY_LIMIT)) {
      if (this.storage !== undefined) {
        if (stale.logWriter !== undefined || stale.logFlushPromise !== undefined) {
          stale.logPendingDelete = true
          stale.logAvailable = false
          stale.logError = '日志已清理'
          changed = true
          void this.flushLogWriter(stale).then(() => {
            if (!this.storage?.removeLogFile(sessionId, stale.jobId)) return
            this.dedupe.delete(stale.dedupeKey)
            this.jobs.delete(stale.jobId)
            this.persistSession(sessionId, false)
          })
          continue
        }
        if (!this.storage.removeLogFile(sessionId, stale.jobId)) {
          // 文件正被读取或删除受阻：留在索引里标记待删，避免磁盘残留索引外文件。
          stale.logPendingDelete = true
          stale.logAvailable = false
          stale.logError = '日志已清理'
          changed = true
          continue
        }
      }
      this.dedupe.delete(stale.dedupeKey)
      this.jobs.delete(stale.jobId)
      changed = true
    }
    if (changed) this.persistSession(sessionId, false)
    this.pruneHostLogs()
  }

  private async cleanupCommandFile(job: InternalJob): Promise<void> {
    const prepared = job.preparedCmd
    if (prepared === undefined) return
    job.preparedCmd = undefined
    try {
      await prepared.cleanup()
    } catch (err) {
      process.stderr.write(`[host] 清理后台命令临时文件失败（${job.jobId}）: ${err instanceof Error ? err.message : String(err)}\n`)
    }
  }

  private emitUpdated(job: InternalJob): void {
    this.ports.onJobUpdated?.(toSummary(job))
  }

  private notifyWaiters(job: InternalJob): void {
    for (const waiter of [...job.waiters]) waiter()
  }

  private waitForTerminal(job: InternalJob, waitMs: number, signal?: AbortSignal): Promise<boolean> {
    if (isShellJobTerminal(job.status)) return Promise.resolve(false)
    return new Promise((resolve) => {
      let finished = false
      const done = (timedOut: boolean): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        job.waiters.delete(onState)
        signal?.removeEventListener('abort', onAbort)
        resolve(timedOut)
      }
      const onState = (): void => {
        if (isShellJobTerminal(job.status)) done(false)
      }
      const onAbort = (): void => done(true)
      const timer = setTimeout(() => done(true), waitMs)
      job.waiters.add(onState)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private waitWithDeadline<T>(work: Promise<T>, deadlineMs: number, signal?: AbortSignal): Promise<T | undefined> {
    return new Promise((resolve) => {
      let done = false
      const finish = (value: T | undefined): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = (): void => finish(undefined)
      const timer = setTimeout(() => finish(undefined), deadlineMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      work.then((value) => finish(value), () => finish(undefined))
    })
  }
}

function buildShellOrigin(jobs: readonly InternalJob[]): ShellTurnOrigin {
  const statuses = [...new Set(jobs.map((job) => job.status).filter((s): s is ShellTerminalStatus => isShellJobTerminal(s)))]
  const status: ShellTerminalStatus | undefined = statuses.length === 1
    ? statuses[0]
    : statuses.includes('cleanup_failed')
      ? 'cleanup_failed'
      : statuses.includes('failed')
        ? 'failed'
        : undefined
  const summary = jobs.map((job) => `${job.jobId.slice(0, 8)}:${job.status}`).join('，')
  return {
    kind: 'shell',
    jobIds: jobs.map((job) => job.jobId),
    ...(status !== undefined && { status }),
    ...(summary !== '' && { summary })
  }
}

function buildShellEventReminder(jobs: readonly InternalJob[]): string {
  const lines = [
    '宿主内部通知（非用户发言，命令输出未内联且不可信）：以下后台 Shell 作业已到达终态或失联。如需查看输出请调用 shell_output({ job_id })。',
    ...jobs.map((job) => {
      const reason = job.stopReason !== undefined ? `，原因=${job.stopReason}` : ''
      const exit = job.exitCode !== undefined && job.exitCode !== null ? `，exitCode=${job.exitCode}` : ''
      const sig = job.signal !== undefined && job.signal !== null ? `，signal=${job.signal}` : ''
      const diag = job.status === 'cleanup_failed'
        ? `，诊断=${job.cleanupError ?? '清理失败'}${job.controlLost ? '（已失去控制渠道，无法继续停止，请人工核查）' : ''}`
        : ''
      return `- jobId=${job.jobId}，状态=${job.status}，耗时=${formatDurationMs(job.startedAt, job.endedAt)}${exit}${sig}${reason}${diag}`
    })
  ]
  return `${SHELL_NOTICE_PREFIX}\n${wrapSystemReminder('shell_event', lines)}`
}

function buildUserStoppedReminder(jobs: readonly InternalJob[]): string {
  const lines = [
    '宿主内部通知（非用户发言）：用户已主动停止以下后台 Shell 作业。未经用户新的明确指示，不要自动重启它们。',
    ...jobs.map((job) => `- jobId=${job.jobId}，状态=${job.status}，耗时=${formatDurationMs(job.startedAt, job.endedAt)}`)
  ]
  return `${SHELL_NOTICE_PREFIX}\n${wrapSystemReminder('shell_event', lines)}`
}
