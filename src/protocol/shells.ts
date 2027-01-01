/**
 * 后台 Shell 作业协议契约（docs/计划/后台Shell作业方案.md）。
 * 零运行时依赖，供 Host、协议层与渲染层共享。
 */

export type ShellJobStatus =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'exited'
  | 'failed'
  | 'stopped'
  | 'cleanup_failed'
  | 'lost'

export type ShellStopReason = 'user' | 'model' | 'timeout' | 'lifecycle'

export type ShellTerminalStatus = 'exited' | 'failed' | 'stopped' | 'cleanup_failed' | 'lost'

export interface ShellJobSummary {
  jobId: string
  sessionId: string
  status: ShellJobStatus
  commandSummary: string
  cwd: string
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
  stopReason?: ShellStopReason
  cleanupError?: string
  /** 监督进程已失联、失去控制渠道（无法重试停止，受管进程可能仍在运行）。 */
  controlLost?: boolean
  totalBytes: number
  truncated: boolean
  /** M2 持久化日志文件状态（按需只读回查）。 */
  logBytes?: number
  logTruncated?: boolean
  logAvailable?: boolean
  logError?: string
  userStopped?: boolean
}

export interface ShellOutputResult {
  jobId: string
  status: ShellJobStatus
  text: string
  totalBytes: number
  truncated: boolean
  /** 本次输出读取来源：memory = 内存尾缓冲，file = 持久化日志，none = 不可用。 */
  source?: 'memory' | 'file' | 'none'
  offset?: number
  nextOffset?: number
  logBytes?: number
  logTruncated?: boolean
  logAvailable?: boolean
  logError?: string
  /** 从 ANSI 清洗后的尾部快照中提取的安全本地预览地址（不含凭据/路径/查询/片段）。 */
  previewUrls?: string[]
  timedOut?: boolean
  exitCode?: number | null
  signal?: string | null
  stopReason?: ShellStopReason
  cleanupError?: string
  controlLost?: boolean
}

/** 由后台 Shell 终态触发的合成回合来源（与 SubagentTurnOrigin 并列判别）。 */
export interface ShellTurnOrigin {
  kind: 'shell'
  jobIds: string[]
  status?: ShellTerminalStatus
  summary?: string
}

/** 合成回合统一来源判别联合（additive：保持原有 subagent 结构不变）。 */
export type TurnOrigin = import('./agents').SubagentTurnOrigin | ShellTurnOrigin

export interface ShellListParams {
  sessionId: string
}

export interface ShellStopParams {
  sessionId: string
  jobId: string
}

export interface ShellOutputParams {
  sessionId: string
  jobId: string
  offset?: number
  maxBytes?: number
}

export interface ShellMethods {
  'shell.list': { params: ShellListParams; result: { jobs: ShellJobSummary[] } }
  'shell.output': { params: ShellOutputParams; result: { output: ShellOutputResult } }
  'shell.stop': { params: ShellStopParams; result: { job: ShellJobSummary } }
}

export interface ShellEvents {
  'shell.updated': { sessionId: string; job: ShellJobSummary }
}

/** 随后台 Shell 内部提醒正文一同原子落盘的结构化来源（不依赖额外 custom entry 写入成功）。 */
export interface InlineShellOrigin {
  version: 1
  jobIds: string[]
  turn?: true
  status?: ShellTerminalStatus
  summary?: string
}

export function readInlineShellOrigin(message: unknown): InlineShellOrigin | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const hostData = 'cogentHostOrigin' in message ? (message as { cogentHostOrigin?: unknown }).cogentHostOrigin : undefined
  if (typeof hostData === 'object' && hostData !== null) {
    const rec = hostData as Record<string, unknown>
    if (
      rec.version === 1 &&
      rec.kind === 'shell' &&
      (rec.turn === undefined || rec.turn === true) &&
      Array.isArray(rec.jobIds) &&
      rec.jobIds.every((id) => typeof id === 'string') &&
      (rec.status === undefined || typeof rec.status === 'string') &&
      (rec.summary === undefined || typeof rec.summary === 'string')
    ) {
      return {
        version: 1,
        jobIds: rec.jobIds,
        ...(rec.turn === true && { turn: true as const }),
        ...(rec.status !== undefined && { status: rec.status as ShellTerminalStatus }),
        ...(rec.summary !== undefined && { summary: rec.summary })
      }
    }
  }
  if (!('cogentShellOrigin' in message)) return undefined
  const data = (message as { cogentShellOrigin?: unknown }).cogentShellOrigin
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as Record<string, unknown>
  if (
    record.version !== 1 ||
    (record.turn !== undefined && record.turn !== true) ||
    !Array.isArray(record.jobIds) ||
    !record.jobIds.every((id) => typeof id === 'string') ||
    (record.status !== undefined && typeof record.status !== 'string') ||
    (record.summary !== undefined && typeof record.summary !== 'string')
  ) {
    return undefined
  }
  return record as unknown as InlineShellOrigin
}

export function isShellJobTerminal(status: ShellJobStatus): status is ShellTerminalStatus {
  return status === 'exited' || status === 'failed' || status === 'stopped' || status === 'cleanup_failed' || status === 'lost'
}

export function isShellJobActive(status: ShellJobStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'stopping' || status === 'cleanup_failed'
}
