import { describe, expect, it } from 'vitest'
import {
  classifyRetryCategory,
  isAssistantOutputDelta,
  resolveRetryOutcome,
  RetryTracker,
  SessionRetryController
} from '../../../src/host/runtime/resilience/retry-state'

describe('M0a retry-state', () => {
  it('重试事件只携带预定义 category，不透传任何原始错误正文（含嵌套数组/多组 Cookie/键值对）', () => {
    const tracker = new RetryTracker('s-redact', { now: () => 1, makeId: () => 'r1' })
    const samples = [
      '503 {"error":{"message":["secret-array-value"]}}',
      '503 Cookie: sid=aaa; access_token=bbb; other=ccc',
      '503 input=my-private-prompt; access_token=super-secret'
    ]
    for (const raw of samples) {
      const scheduled = tracker.schedule({
        slot: 'dialogue',
        scope: 'dialogue',
        operationId: 'op-redact',
        runId: 'op-redact',
        attempt: 1,
        maxAttempts: 3,
        delayMs: 1000,
        errorMessage: raw
      })
      expect(scheduled.category).toBe('server_error')
      expect('errorSummary' in scheduled).toBe(false)
      expect(JSON.stringify(scheduled)).not.toContain('secret')
      expect(JSON.stringify(scheduled)).not.toContain('aaa')
      expect(JSON.stringify(scheduled)).not.toContain('private-prompt')
      const done = tracker.finish('dialogue', { isError: true, errorMessage: raw, operationId: 'op-redact' })
      expect('errorSummary' in done!.state).toBe(false)
      expect(JSON.stringify(done)).not.toContain('secret')
    }
  })

  it('分类优先识别额度耗尽，未知文案归 unknown', () => {
    expect(classifyRetryCategory('429 insufficient_quota: billing limit reached')).toBe('quota')
    expect(classifyRetryCategory('429 too many requests')).toBe('rate_limit')
    expect(classifyRetryCategory('504 Gateway Timeout')).toBe('timeout')
    expect(classifyRetryCategory('503 Service Unavailable')).toBe('server_error')
    expect(classifyRetryCategory('read ECONNRESET')).toBe('network')
    expect(classifyRetryCategory('401 Unauthorized')).toBe('auth')
    expect(classifyRetryCategory('something completely unexpected')).toBe('unknown')
  })

  it('同 itemId 原地流转 waiting → retrying → recovered 且 snapshot 不保留终态', () => {
    let clock = 1000
    let seq = 0
    const tracker = new RetryTracker('s1', { now: () => clock, makeId: () => `req-${++seq}` })

    const s1 = tracker.schedule({
      slot: 'dialogue',
      scope: 'dialogue',
      operationId: 'run-1',
      runId: 'run-1',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: '429 rate limit'
    })
    expect(s1.status).toBe('waiting')
    expect(s1.canRetryNow).toBe(false)
    expect(tracker.snapshot()).toHaveLength(1)

    clock = 3200
    const s2 = tracker.markAttemptStart('dialogue', 'run-1')
    expect(s2?.itemId).toBe(s1.itemId)
    expect(s2?.status).toBe('retrying')
    expect(s2!.revision).toBeGreaterThan(s1.revision)
    expect(s2?.retryDelayMs).toBeUndefined()

    clock = 3800
    const done = tracker.finish('dialogue', { isError: false, operationId: 'run-1' })
    expect(done?.state.itemId).toBe(s1.itemId)
    expect(done?.state.status).toBe('recovered')
    expect(done?.telemetry).toMatchObject({
      scope: 'dialogue',
      category: 'rate_limit',
      retryCount: 1,
      plannedDelayMs: 2000,
      actualWaitMs: 2200,
      partialOutputBeforeRetry: false,
      compactionFallbackCount: 0,
      outcome: 'recovered'
    })
    expect(tracker.snapshot()).toHaveLength(0)
  })

  it('退避中停止与重试已开始后停止均优先落 stopped（不误报 recovered）', () => {
    expect(resolveRetryOutcome({ aborted: true, isError: false })).toBe('stopped')
    expect(resolveRetryOutcome({ stopRequested: true, isError: false })).toBe('stopped')
    expect(resolveRetryOutcome({ isError: true })).toBe('failed')
    expect(resolveRetryOutcome({ isError: false })).toBe('recovered')

    let clock = 0
    const tracker = new RetryTracker('s2', { now: () => clock, makeId: () => 'req-1' })
    tracker.schedule({
      slot: 'dialogue',
      scope: 'dialogue',
      operationId: 'run-a',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5000,
      errorMessage: '429 rate limit'
    })
    clock = 500
    const stoppedInWait = tracker.markStopped('dialogue')
    expect(stoppedInWait).toHaveLength(1)
    expect(stoppedInWait[0].state.status).toBe('stopped')
    expect(stoppedInWait[0].telemetry.actualWaitMs).toBe(500)
    expect(tracker.snapshot()).toHaveLength(0)

    const tracker2 = new RetryTracker('s3', { now: () => clock, makeId: () => 'req-2' })
    tracker2.schedule({
      slot: 'dialogue',
      scope: 'dialogue',
      operationId: 'run-b',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      errorMessage: '429 rate limit',
      partialOutputBeforeRetry: true
    })
    tracker2.markAttemptStart('dialogue', 'run-b')
    // 模拟重试请求已开始输出后用户停止，但 pi 随后错发 success: true
    const stoppedMidAttempt = tracker2.finish('dialogue', { stopRequested: true, isError: false, operationId: 'run-b' })
    expect(stoppedMidAttempt?.state.status).toBe('stopped')
    expect(stoppedMidAttempt?.telemetry.partialOutputBeforeRetry).toBe(true)
    expect(stoppedMidAttempt?.telemetry.outcome).toBe('stopped')
  })

  it('自定义与默认压缩共用 operationId 时累加全部重试次数，不重置计数', () => {
    const tracker = new RetryTracker('s4', { now: () => 100, makeId: () => 'cmp-1' })
    const s1 = tracker.schedule({ slot: 'compaction', scope: 'compaction', operationId: 'op-1', reason: 'threshold', attempt: 1, maxAttempts: 2, delayMs: 500, errorMessage: '503' })
    tracker.schedule({ slot: 'compaction', scope: 'compaction', operationId: 'op-1', reason: 'threshold', attempt: 2, maxAttempts: 2, delayMs: 500, errorMessage: '503' })
    const fallback = tracker.noteCompactionFallback({ operationId: 'op-1', reason: 'threshold', errorMessage: '503' })
    expect(fallback.operationId).toBe(s1.operationId)
    expect(fallback.itemId).toBe(s1.itemId)
    tracker.schedule({ slot: 'compaction', scope: 'compaction', operationId: 'op-1', reason: 'threshold', attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: '503' })
    const s4 = tracker.schedule({ slot: 'compaction', scope: 'compaction', operationId: 'op-1', reason: 'threshold', attempt: 2, maxAttempts: 2, delayMs: 1000, errorMessage: '503' })
    expect(s4.itemId).toBe(s1.itemId)
    const done = tracker.finish('compaction', { isError: false, operationId: 'op-1' })
    expect(done?.telemetry.compactionFallbackCount).toBe(1)
    expect(done?.telemetry.retryCount).toBe(4)
    expect(done?.telemetry.plannedDelayMs).toBe(3000)
    expect(done?.telemetry.outcome).toBe('recovered')
  })

  it('SessionRetryController：toolcall_delta 记为部分输出，且 message_end 提前结束 retrying', () => {
    const emitted: string[] = []
    const telemetry: Array<{ partialOutputBeforeRetry: boolean; outcome: string }> = []
    const controller = new SessionRetryController({
      sessionId: 's5',
      dialogueScope: 'dialogue',
      emit: (state) => emitted.push(state.status),
      recordTelemetry: (snap) => telemetry.push({ partialOutputBeforeRetry: snap.partialOutputBeforeRetry, outcome: snap.outcome })
    })
    expect(isAssistantOutputDelta({ type: 'toolcall_delta', delta: '{"path":' })).toBe(true)
    expect(isAssistantOutputDelta({ type: 'toolcall_start' })).toBe(true)
    controller.onTurnStart('run-1')
    controller.onMessageUpdate({ type: 'toolcall_delta', delta: '{"path":"a' }, 'run-1')
    controller.onAutoRetryStart('run-1', { attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: '503' }, false)
    controller.onTurnStart('run-1')
    controller.onMessageUpdate({ type: 'text_delta', delta: 'ok' }, 'run-1')
    // 模型返回 toolUse 后进入 ask_user，不等 turn_end 即应在 message_end 收口为 recovered
    controller.onMessageEnd({ role: 'assistant', stopReason: 'toolUse' }, 'run-1', false)
    expect(emitted).toEqual(['waiting', 'retrying', 'recovered'])
    expect(telemetry).toEqual([{ partialOutputBeforeRetry: true, outcome: 'recovered' }])
    expect(controller.activeRetries()).toHaveLength(0)
  })
})
