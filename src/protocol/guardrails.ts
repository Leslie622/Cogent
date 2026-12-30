/**
 * 运行时重试状态与压缩熔断原因的协议定义，见 docs/模块/会话与对话.md「运行时重试与软提醒」。
 * 只放纯类型与常量，不含运行时状态机或分类逻辑。
 */

export type RetryStatus = 'waiting' | 'retrying' | 'recovered' | 'failed' | 'stopped'

export type RetryScope = 'dialogue' | 'compaction' | 'subagent'

export type RetryCategory =
  | 'rate_limit'
  | 'timeout'
  | 'server_error'
  | 'network'
  | 'quota'
  | 'auth'
  | 'unknown'

export type CompactionReason = 'manual' | 'threshold' | 'overflow'

/** M1b：硬熔断停止原因（无原始错误体、无 Token/USD 预算上限）。 */
export type GuardrailReason = 'compaction_rapid_refill' | 'compaction_failed'

/**
 * 稳定身份原地流转的重试状态（对齐 t3code 同 ID 更新语义）：
 * 同一请求/压缩操作复用 itemId，revision 单调递增防旧事件覆盖新状态。
 * M0a 只投影 pi 现有行为，canRetryNow 固定 false。
 */
export interface RetryState {
  sessionId: string
  /** 稳定键：retry:<operationId>:<requestId> */
  itemId: string
  /** 所属逻辑操作：runId（主/子对话）或压缩操作 id（手动/自动压缩共用同一 id，含失败回落默认路径） */
  operationId: string
  runId?: string
  requestId: string
  /** 会话内单调递增版本水位 */
  revision: number
  scope: RetryScope
  /** 仅压缩作用域携带 */
  reason?: CompactionReason
  /** 1-based 重试序号（首次请求不计） */
  retryIndex: number
  /** 已知上限；缺失时 UI 只展示第 N 次 */
  maxRetries?: number
  /** 本次计划等待毫秒（静态展示，不做每秒跳动倒计时） */
  retryDelayMs?: number
  category: RetryCategory
  status: RetryStatus
  canRetryNow: false
  updatedAt: number
}

/** 脱敏故障分布埋点（供后续评估 M0b 是否立项；不含完整响应头、原始错误体与工具输入） */
export interface RetryTelemetrySnapshot {
  itemId: string
  operationId: string
  scope: RetryScope
  reason?: CompactionReason
  category: RetryCategory
  retryCount: number
  plannedDelayMs: number
  actualWaitMs: number
  partialOutputBeforeRetry: boolean
  compactionFallbackCount: number
  outcome: 'recovered' | 'failed' | 'stopped'
}
