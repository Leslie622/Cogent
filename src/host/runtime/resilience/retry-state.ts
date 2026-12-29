/**
 * M0a 重试分类、脱敏摘要提取、同 ID 原地状态机与分布埋点。
 * 纯逻辑模块（时钟可注入），不改 pi 重试策略或请求次数。
 */
import { randomUUID } from 'node:crypto'
import type {
  CompactionReason,
  RetryCategory,
  RetryScope,
  RetryState,
  RetryStatus,
  RetryTelemetrySnapshot
} from '../../../protocol'

/** 根据错误文案分类重试原因；未知文案归 unknown。协议事件仅发送本枚举，不透传原始错误文本。 */
export function classifyRetryCategory(errorMessage: string | undefined): RetryCategory {
  if (errorMessage === undefined || errorMessage.trim() === '') return 'unknown'
  const text = errorMessage.toLowerCase()
  if (/insufficient_quota|quota exceeded|out of budget|billing|monthly usage limit|available balance|"code"\s*:\s*"?1308(?![0-9])/.test(text)) {
    return 'quota'
  }
  if (/(?<![a-z0-9])(?:401|403)(?![a-z0-9])|unauthorized|forbidden|invalid api key|authentication/.test(text)) {
    return 'auth'
  }
  if (/(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|throttling|slow_down|rate increased too quickly/.test(text)) {
    return 'rate_limit'
  }
  if (/timed? out|timeout|(?<![a-z0-9_])etimedout(?![a-z0-9_])|(?<![a-z0-9])(?:408|504|524)(?![a-z0-9])/.test(text)) {
    return 'timeout'
  }
  if (/(?<![a-z0-9])(?:500|502|503|520|525|529)(?![a-z0-9])|overloaded|server_busy|servers are currently busy|temporarily unavailable|internal.?error|server.?error|api_error|upstream/.test(text)) {
    return 'server_error'
  }
  if (/econnreset|econnrefused|econnaborted|epipe|enotfound|eai_again|fetch failed|socket hang up|connection.?closed|connection.?lost|connection.?reset|other side closed|terminated|network.?error|stream ended before|stream disconnected|stream was interrupted/.test(text)) {
    return 'network'
  }
  return 'unknown'
}

/**
 * 终态优先级判定（防 pi auto_retry_end(success: true) 在取消后误报已恢复）：
 * aborted / stopRequested 优先落 stopped，其次 error 落 failed，其余落 recovered。
 */
export function resolveRetryOutcome(input: {
  aborted?: boolean
  stopRequested?: boolean
  isError?: boolean
}): 'recovered' | 'failed' | 'stopped' {
  if (input.stopRequested === true || input.aborted === true) return 'stopped'
  if (input.isError === true) return 'failed'
  return 'recovered'
}

export interface CompactionRetryCallbackEvent {
  phase: 'scheduled' | 'attemptStart' | 'finished'
  reason: CompactionReason
  attempt?: number
  maxAttempts?: number
  delayMs?: number
  errorMessage?: string
  success?: boolean
  fallback?: boolean
}

interface ActiveRetryEntry {
  state: RetryState
  waitStartedAt?: number
  retryCount: number
  plannedDelayMs: number
  actualWaitMs: number
  partialOutputBeforeRetry: boolean
  compactionFallbackCount: number
  stopRequested: boolean
}

/** 判断模型流增量是否已吐出部分内容（含工具调用开始与参数流式增量）。 */
export function isAssistantOutputDelta(delta: { type: string; delta?: string }): boolean {
  if (delta.type === 'toolcall_start') return true
  return (
    (delta.type === 'text_delta' || delta.type === 'thinking_delta' || delta.type === 'toolcall_delta') &&
    typeof delta.delta === 'string' &&
    delta.delta !== ''
  )
}

export interface RetryTrackerOptions {
  now?: () => number
  makeId?: () => string
}

/**
 * 单会话重试状态追踪器（对话与压缩分开追踪，互不覆盖；revision 单调递增）。
 * 终态落定后从活跃表移除，snapshot() 只返回 waiting/retrying，保证重载不重播已结束等待。
 */
export class RetryTracker {
  private readonly now: () => number
  private readonly makeId: () => string
  private revision = 0
  private dialogue: ActiveRetryEntry | undefined
  private compaction: ActiveRetryEntry | undefined

  constructor(private readonly sessionId: string, options: RetryTrackerOptions = {}) {
    this.now = options.now ?? Date.now
    this.makeId = options.makeId ?? randomUUID
  }

  private nextRevision(): number {
    this.revision += 1
    return this.revision
  }

  private getSlot(slot: 'dialogue' | 'compaction'): ActiveRetryEntry | undefined {
    return slot === 'dialogue' ? this.dialogue : this.compaction
  }

  private setSlot(slot: 'dialogue' | 'compaction', entry: ActiveRetryEntry | undefined): void {
    if (slot === 'dialogue') this.dialogue = entry
    else this.compaction = entry
  }

  private cloneState(state: RetryState): RetryState {
    return { ...state }
  }

  /** 当前活跃的等待/重试快照（不含已结束项）。 */
  snapshot(): RetryState[] {
    const active: RetryState[] = []
    if (this.dialogue !== undefined && (this.dialogue.state.status === 'waiting' || this.dialogue.state.status === 'retrying')) {
      active.push(this.cloneState(this.dialogue.state))
    }
    if (this.compaction !== undefined && (this.compaction.state.status === 'waiting' || this.compaction.state.status === 'retrying')) {
      active.push(this.cloneState(this.compaction.state))
    }
    return active
  }

  schedule(input: {
    slot: 'dialogue' | 'compaction'
    scope: RetryScope
    operationId: string
    runId?: string
    reason?: CompactionReason
    attempt: number
    maxAttempts?: number
    delayMs?: number
    errorMessage?: string
    partialOutputBeforeRetry?: boolean
  }): RetryState {
    const ts = this.now()
    const current = this.getSlot(input.slot)
    const sameOp = current !== undefined && current.state.operationId === input.operationId
    // 如果旧操作已经被标记停止，但迟到的 schedule 不应覆盖停止态：直接沿用新操作前先核对
    const requestId = sameOp ? current.state.requestId : this.makeId()
    const itemId = `retry:${input.operationId}:${requestId}`
    const plannedDelay = typeof input.delayMs === 'number' && Number.isFinite(input.delayMs) && input.delayMs >= 0
      ? Math.round(input.delayMs)
      : undefined
    const state: RetryState = {
      sessionId: this.sessionId,
      itemId,
      operationId: input.operationId,
      ...(input.runId !== undefined && { runId: input.runId }),
      requestId,
      revision: this.nextRevision(),
      scope: input.scope,
      ...(input.reason !== undefined && { reason: input.reason }),
      retryIndex: Math.max(1, Math.trunc(input.attempt)),
      ...(input.maxAttempts !== undefined && input.maxAttempts > 0 && { maxRetries: Math.trunc(input.maxAttempts) }),
      ...(plannedDelay !== undefined && { retryDelayMs: plannedDelay }),
      category: classifyRetryCategory(input.errorMessage),
      status: 'waiting',
      canRetryNow: false,
      updatedAt: ts
    }
    const entry: ActiveRetryEntry = {
      state,
      waitStartedAt: ts,
      retryCount: (sameOp ? current.retryCount : 0) + 1,
      plannedDelayMs: (sameOp ? current.plannedDelayMs : 0) + (plannedDelay ?? 0),
      actualWaitMs: sameOp ? current.actualWaitMs : 0,
      partialOutputBeforeRetry: (sameOp && current.partialOutputBeforeRetry) || input.partialOutputBeforeRetry === true,
      compactionFallbackCount: sameOp ? current.compactionFallbackCount : 0,
      stopRequested: sameOp ? current.stopRequested : false
    }
    this.setSlot(input.slot, entry)
    return this.cloneState(state)
  }

  /** 退避等待结束、即将发出或正在执行下一次重试请求时切换为 retrying（幂等：已是 retrying 不重发）。 */
  markAttemptStart(slot: 'dialogue' | 'compaction', operationId?: string): RetryState | undefined {
    const entry = this.getSlot(slot)
    if (entry === undefined) return undefined
    if (operationId !== undefined && entry.state.operationId !== operationId) return undefined
    if (entry.stopRequested || entry.state.status !== 'waiting') return undefined
    const ts = this.now()
    if (entry.waitStartedAt !== undefined) {
      entry.actualWaitMs += Math.max(0, ts - entry.waitStartedAt)
      entry.waitStartedAt = undefined
    }
    entry.state = {
      ...entry.state,
      status: 'retrying',
      retryDelayMs: undefined,
      revision: this.nextRevision(),
      updatedAt: ts
    }
    return this.cloneState(entry.state)
  }

  /** 压缩自定义路径失败后即将回落默认压缩：记入同一 operationId 计数，若尚未建条目则以当前操作建条目。 */
  noteCompactionFallback(input: { operationId: string; reason: CompactionReason; errorMessage?: string }): RetryState {
    const ts = this.now()
    const current = this.compaction
    if (current !== undefined && current.state.operationId === input.operationId) {
      current.compactionFallbackCount += 1
      current.state = {
        ...current.state,
        category: input.errorMessage !== undefined ? classifyRetryCategory(input.errorMessage) : current.state.category,
        revision: this.nextRevision(),
        updatedAt: ts
      }
      return this.cloneState(current.state)
    }
    const requestId = this.makeId()
    const state: RetryState = {
      sessionId: this.sessionId,
      itemId: `retry:${input.operationId}:${requestId}`,
      operationId: input.operationId,
      requestId,
      revision: this.nextRevision(),
      scope: 'compaction',
      reason: input.reason,
      retryIndex: 1,
      category: classifyRetryCategory(input.errorMessage),
      status: 'retrying',
      canRetryNow: false,
      updatedAt: ts
    }
    this.compaction = {
      state,
      waitStartedAt: undefined,
      retryCount: 0,
      plannedDelayMs: 0,
      actualWaitMs: 0,
      partialOutputBeforeRetry: false,
      compactionFallbackCount: 1,
      stopRequested: false
    }
    return this.cloneState(state)
  }

  /** 用户主动停止时先置 stopRequested 并立即收口活跃状态为 stopped（防迟到的 success:true 覆盖）。 */
  markStopped(slot: 'dialogue' | 'compaction'): Array<{ state: RetryState; telemetry: RetryTelemetrySnapshot }> {
    const entry = this.getSlot(slot)
    if (entry === undefined) return []
    entry.stopRequested = true
    const finalized = this.finish(slot, { stopRequested: true })
    return finalized === undefined ? [] : [finalized]
  }

  /**
   * 收口并移除活跃状态，同时产出脱敏分布埋点。
   * 仅当存在活跃重试状态时产出；终态严格按 resolveRetryOutcome 优先级计算。
   */
  finish(
    slot: 'dialogue' | 'compaction',
    input: { aborted?: boolean; stopRequested?: boolean; isError?: boolean; errorMessage?: string; operationId?: string }
  ): { state: RetryState; telemetry: RetryTelemetrySnapshot } | undefined {
    const entry = this.getSlot(slot)
    if (entry === undefined) return undefined
    if (input.operationId !== undefined && entry.state.operationId !== input.operationId) return undefined
    const ts = this.now()
    if (entry.waitStartedAt !== undefined) {
      entry.actualWaitMs += Math.max(0, ts - entry.waitStartedAt)
      entry.waitStartedAt = undefined
    }
    const outcome: RetryStatus = resolveRetryOutcome({
      aborted: input.aborted,
      stopRequested: input.stopRequested === true || entry.stopRequested,
      isError: input.isError
    })
    const finalState: RetryState = {
      ...entry.state,
      status: outcome,
      retryDelayMs: undefined,
      revision: this.nextRevision(),
      updatedAt: ts
    }
    const telemetry: RetryTelemetrySnapshot = {
      itemId: finalState.itemId,
      operationId: finalState.operationId,
      scope: finalState.scope,
      ...(finalState.reason !== undefined && { reason: finalState.reason }),
      category: finalState.category,
      retryCount: entry.retryCount,
      plannedDelayMs: entry.plannedDelayMs,
      actualWaitMs: entry.actualWaitMs,
      partialOutputBeforeRetry: entry.partialOutputBeforeRetry,
      compactionFallbackCount: entry.compactionFallbackCount,
      outcome
    }
    this.setSlot(slot, undefined)
    return { state: finalState, telemetry }
  }

  /** 判断当前槽位是否处于活跃等待/重试。 */
  hasActive(slot: 'dialogue' | 'compaction'): boolean {
    return this.getSlot(slot) !== undefined
  }

  /** 记录当前活跃重试槽位是否存在部分输出。 */
  notePartialOutput(slot: 'dialogue' | 'compaction'): void {
    const entry = this.getSlot(slot)
    if (entry !== undefined) entry.partialOutputBeforeRetry = true
  }
}

export interface RetryControllerOptions {
  sessionId: string
  dialogueScope: 'dialogue' | 'subagent'
  emit: (state: RetryState) => void
  recordTelemetry: (snapshot: RetryTelemetrySnapshot) => void
  makeId?: () => string
  now?: () => number
}

/**
 * 主会话与子会话共用的重试生命周期控制器（统一处理压缩回退同操作身份、
 * 终态优先级、toolcall_delta 部分输出统计与 message_end 提前收口）。
 */
export class SessionRetryController {
  private readonly tracker: RetryTracker
  private readonly makeId: () => string
  private compactionOp: { operationId: string; reason: CompactionReason; stopRequested: boolean } | undefined
  private attemptHadOutput = false

  constructor(private readonly options: RetryControllerOptions) {
    this.makeId = options.makeId ?? randomUUID
    this.tracker = new RetryTracker(options.sessionId, { makeId: this.makeId, now: options.now })
  }

  activeRetries(): RetryState[] {
    return this.tracker.snapshot()
  }

  hasActiveCompaction(): boolean {
    return this.compactionOp !== undefined
  }

  private ensureCompactionOp(reason: CompactionReason, manual?: { operationId: string; stopRequested: boolean }) {
    if (this.compactionOp !== undefined) return this.compactionOp
    this.compactionOp = {
      operationId: manual?.operationId ?? this.makeId(),
      reason,
      stopRequested: manual?.stopRequested === true
    }
    return this.compactionOp
  }

  private finalize(
    slot: 'dialogue' | 'compaction',
    input: { aborted?: boolean; stopRequested?: boolean; isError?: boolean; errorMessage?: string; operationId?: string }
  ): void {
    const finalized = this.tracker.finish(slot, input)
    if (finalized === undefined) return
    this.options.emit(finalized.state)
    this.options.recordTelemetry(finalized.telemetry)
  }

  markStopped(): void {
    if (this.compactionOp !== undefined) this.compactionOp.stopRequested = true
    for (const finalized of [...this.tracker.markStopped('dialogue'), ...this.tracker.markStopped('compaction')]) {
      this.options.emit(finalized.state)
      this.options.recordTelemetry(finalized.telemetry)
    }
  }

  onTurnStart(operationId: string | undefined): void {
    this.attemptHadOutput = false
    if (operationId === undefined) return
    const next = this.tracker.markAttemptStart('dialogue', operationId)
    if (next !== undefined) this.options.emit(next)
  }

  onMessageUpdate(delta: { type: string; delta?: string }, operationId: string | undefined): void {
    if (!isAssistantOutputDelta(delta)) return
    this.attemptHadOutput = true
    if (operationId === undefined) return
    const next = this.tracker.markAttemptStart('dialogue', operationId)
    if (next !== undefined) this.options.emit(next)
  }

  /** assistant 消息收尾且非 error/aborted 时立即结束 retrying，避免进入 ask_user 等工具期间仍停留在重试态。 */
  onMessageEnd(message: { role: string; stopReason?: string }, operationId: string | undefined, stopRequested: boolean): void {
    if (message.role !== 'assistant' || operationId === undefined) return
    if (message.stopReason === 'error' || message.stopReason === 'aborted') return
    this.finalize('dialogue', { stopRequested, isError: false, operationId })
  }

  onTurnEnd(message: { role: string; stopReason?: string }, operationId: string | undefined, stopRequested: boolean): void {
    this.onMessageEnd(message, operationId, stopRequested)
  }

  onAutoRetryStart(
    operationId: string | undefined,
    event: { attempt: number; maxAttempts?: number; delayMs?: number; errorMessage?: string },
    stopRequested: boolean
  ): void {
    if (operationId === undefined || stopRequested) return
    const partial = this.attemptHadOutput
    this.attemptHadOutput = false
    this.options.emit(this.tracker.schedule({
      slot: 'dialogue',
      scope: this.options.dialogueScope,
      operationId,
      runId: operationId,
      attempt: event.attempt,
      maxAttempts: event.maxAttempts,
      delayMs: event.delayMs,
      errorMessage: event.errorMessage,
      partialOutputBeforeRetry: partial
    }))
  }

  onAutoRetryEnd(
    operationId: string | undefined,
    event: { success: boolean; finalError?: string },
    stopRequested: boolean
  ): void {
    // pi 在 stopReason !== 'error'（含 aborted）时也会发 success: true；成功态留待 message_end/turn_end/agent_settled 判定。
    if (!event.success || stopRequested) {
      this.finalize('dialogue', {
        stopRequested,
        isError: !stopRequested,
        errorMessage: event.finalError,
        operationId
      })
    }
  }

  onCompactionStart(reason: CompactionReason, manual?: { operationId: string; stopRequested: boolean }, stopRequested = false): { operationId: string; reason: CompactionReason; stopRequested: boolean } {
    this.compactionOp = {
      operationId: manual?.operationId ?? this.makeId(),
      reason,
      stopRequested: stopRequested || manual?.stopRequested === true
    }
    return this.compactionOp
  }

  onCompactionEnd(event: { aborted: boolean; errorMessage?: string; result?: unknown }, manualStop = false): void {
    const op = this.compactionOp
    const aborted = event.aborted || op?.stopRequested === true || manualStop
    const isError = event.errorMessage !== undefined || event.result === undefined
    this.finalize('compaction', {
      aborted,
      isError: !aborted && isError,
      errorMessage: event.errorMessage,
      operationId: op?.operationId
    })
    this.compactionOp = undefined
  }

  onCompactionRetry(event: CompactionRetryCallbackEvent, manual?: { operationId: string; stopRequested: boolean }, stopRequested = false): void {
    const op = this.ensureCompactionOp(event.reason, manual)
    if (event.phase === 'scheduled') {
      if (stopRequested || op.stopRequested) return
      this.options.emit(this.tracker.schedule({
        slot: 'compaction',
        scope: 'compaction',
        operationId: op.operationId,
        reason: op.reason,
        attempt: event.attempt ?? 1,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        errorMessage: event.errorMessage
      }))
      return
    }
    if (event.phase === 'attemptStart') {
      const next = this.tracker.markAttemptStart('compaction', op.operationId)
      if (next !== undefined) this.options.emit(next)
      return
    }
    if (event.fallback === true) {
      this.options.emit(this.tracker.noteCompactionFallback({
        operationId: op.operationId,
        reason: op.reason,
        errorMessage: event.errorMessage
      }))
    }
  }

  onSummarizationScheduled(
    event: { attempt: number; maxAttempts?: number; delayMs?: number; errorMessage?: string },
    manual?: { operationId: string; stopRequested: boolean },
    stopRequested = false
  ): void {
    const op = this.ensureCompactionOp('threshold', manual)
    if (stopRequested || op.stopRequested) return
    this.options.emit(this.tracker.schedule({
      slot: 'compaction',
      scope: 'compaction',
      operationId: op.operationId,
      reason: op.reason,
      attempt: event.attempt,
      maxAttempts: event.maxAttempts,
      delayMs: event.delayMs,
      errorMessage: event.errorMessage
    }))
  }

  onSummarizationAttemptStart(reason: CompactionReason, manual?: { operationId: string; stopRequested: boolean }): void {
    const op = this.ensureCompactionOp(reason, manual)
    const next = this.tracker.markAttemptStart('compaction', op.operationId)
    if (next !== undefined) this.options.emit(next)
  }

  onSettled(operationId: string | undefined, input: { aborted: boolean; stopRequested: boolean; errorMessage?: string }): void {
    this.finalize('dialogue', {
      aborted: input.aborted,
      stopRequested: input.stopRequested,
      isError: !input.aborted && input.errorMessage !== undefined,
      errorMessage: input.errorMessage,
      operationId
    })
    this.attemptHadOutput = false
  }
}
