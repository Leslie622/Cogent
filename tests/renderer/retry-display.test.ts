import { describe, expect, it } from 'vitest'
import type { RetryState } from '../../src/shared/renderer-contracts'
import {
  applyRetryUpdate,
  extractNestedErrorMessage,
  formatRetryLine,
  mergeRetryState
} from '../../src/renderer/src/lib/retry-display'

const base: RetryState = {
  sessionId: 's1',
  itemId: 'retry:op1:r1',
  operationId: 'op1',
  requestId: 'r1',
  revision: 2,
  scope: 'dialogue',
  retryIndex: 1,
  maxRetries: 3,
  retryDelayMs: 8000,
  category: 'rate_limit',
  status: 'waiting',
  canRetryNow: false,
  updatedAt: 1000
}

describe('M0a retry-display', () => {
  it('输出静态等待文案（不带每秒跳动倒计时），缺失上限时只写第 N 次', () => {
    expect(formatRetryLine(base)).toBe('正在重试（1/3）· 限流，约 8s 后重试')
    expect(formatRetryLine({ ...base, maxRetries: undefined, retryDelayMs: undefined })).toBe('正在重试（第 1 次）· 限流')
    expect(formatRetryLine({ ...base, retryDelayMs: 500 })).toBe('正在重试（1/3）· 限流，约 500ms 后重试')
    expect(formatRetryLine({ ...base, status: 'retrying', retryDelayMs: undefined })).toBe('正在重试（1/3）· 限流')
    expect(formatRetryLine({ ...base, status: 'recovered' })).toBe('已恢复（1/3 次重试）')
    expect(formatRetryLine({ ...base, status: 'stopped' })).toBe('已停止（1/3）')
  })

  it('按 revision 水位防止旧事件覆盖新状态，终态收敛为 undefined', () => {
    const stale = { ...base, revision: 1, retryDelayMs: 1000 }
    expect(mergeRetryState(base, stale)).toBe(base)
    const newer = { ...base, revision: 3, status: 'retrying' as const, retryDelayMs: undefined }
    expect(mergeRetryState(base, newer)).toBe(newer)
    expect(mergeRetryState(newer, { ...newer, revision: 4, status: 'recovered' })).toBeUndefined()
    expect(mergeRetryState(newer, { ...newer, revision: 4, status: 'stopped' })).toBeUndefined()
  })

  it('提取 JSON 嵌套错误 message', () => {
    expect(extractNestedErrorMessage('HTTP 429: {"error":{"message":"Quota limit"}}')).toBe('Quota limit')
    expect(extractNestedErrorMessage('plain text error')).toBeUndefined()
  })

  it('终态保留版本水位，recovered 后迟到的旧 waiting 不复活', () => {
    const r1 = applyRetryUpdate(undefined, undefined, { ...base, revision: 2, status: 'waiting' })
    expect(r1.state?.status).toBe('waiting')
    const r2 = applyRetryUpdate(r1.state, r1.watermark, { ...base, revision: 4, status: 'recovered', retryDelayMs: undefined })
    expect(r2.state).toBeUndefined()
    expect(r2.watermark).toEqual({ itemId: base.itemId, operationId: base.operationId, revision: 4 })
    const staleAfterDone = applyRetryUpdate(r2.state, r2.watermark, { ...base, revision: 3, status: 'waiting' })
    expect(staleAfterDone.state).toBeUndefined()
    expect(staleAfterDone.watermark?.revision).toBe(4)
    // 新操作可正常进入 waiting
    const nextOp = applyRetryUpdate(staleAfterDone.state, staleAfterDone.watermark, {
      ...base,
      itemId: 'retry:op2:r2',
      operationId: 'op2',
      runId: 'op2',
      revision: 1,
      status: 'waiting'
    }, { activeRunId: 'op2' })
    expect(nextOp.state?.operationId).toBe('op2')

    // 旧运行迟到的 waiting 事件不能覆盖当前新运行
    const staleOldRun = applyRetryUpdate(nextOp.state, nextOp.watermark, {
      ...base,
      itemId: 'retry:op1:late',
      operationId: 'op1',
      runId: 'op1',
      revision: 99,
      status: 'waiting'
    }, { activeRunId: 'op2' })
    expect(staleOldRun.state?.operationId).toBe('op2')
    expect(staleOldRun.watermark?.operationId).toBe('op2')
  })

  it('新压缩 waiting 期间，旧压缩迟到的 failed 或低版本 waiting 均不得清掉或覆盖新状态', () => {
    const cmp2 = applyRetryUpdate(undefined, undefined, {
      ...base,
      scope: 'compaction',
      reason: 'manual',
      itemId: 'retry:cmp-2:r2',
      operationId: 'cmp-2',
      revision: 3,
      status: 'waiting'
    })
    expect(cmp2.state?.operationId).toBe('cmp-2')
    const lateOldFail = applyRetryUpdate(cmp2.state, cmp2.watermark, {
      ...base,
      scope: 'compaction',
      reason: 'manual',
      itemId: 'retry:cmp-1:r1',
      operationId: 'cmp-1',
      revision: 2,
      status: 'failed',
      retryDelayMs: undefined
    })
    expect(lateOldFail.state?.operationId).toBe('cmp-2')
    expect(lateOldFail.state?.status).toBe('waiting')

    const lateOldHighFail = applyRetryUpdate(cmp2.state, cmp2.watermark, {
      ...base,
      scope: 'compaction',
      reason: 'manual',
      itemId: 'retry:cmp-1:r1',
      operationId: 'cmp-1',
      revision: 99,
      status: 'failed',
      retryDelayMs: undefined
    })
    expect(lateOldHighFail.state?.operationId).toBe('cmp-2')

    const lateOldWait = applyRetryUpdate(cmp2.state, cmp2.watermark, {
      ...base,
      scope: 'compaction',
      reason: 'manual',
      itemId: 'retry:cmp-1:r1',
      operationId: 'cmp-1',
      revision: 2,
      status: 'waiting'
    })
    expect(lateOldWait.state?.operationId).toBe('cmp-2')
  })
})
