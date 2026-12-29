import { describe, expect, it, vi } from 'vitest'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { RetryState, RetryTelemetrySnapshot } from '../../../src/protocol'
import { SessionEventProjector } from '../../../src/host/runtime/session/event-projector'
import type { Session, StreamingState } from '../../../src/host/runtime/session/state'

function makeHarness() {
  const emitted: RetryState[] = []
  const toolCompleted: Array<{ callId: string; isError: boolean; fileRefs?: unknown[] }> = []
  const telemetry: RetryTelemetrySnapshot[] = []
  const inspector = {
    turnStarted: vi.fn(),
    turnCompleted: vi.fn(),
    toolStarted: vi.fn(),
    toolCompleted: vi.fn(),
    runFailed: vi.fn(),
    runCompleted: vi.fn(),
    retryTelemetry: vi.fn((snapshot: RetryTelemetrySnapshot) => { telemetry.push(snapshot) })
  }
  const session = {
    summary: { id: 'sess-1', updatedAt: 0 },
    inspector
  } as unknown as Session
  const streamingState = {
    runId: 'run-1',
    turnId: 'turn-1',
    messageId: 'msg-1',
    stopRequested: false,
    text: '',
    thinking: '',
    tools: [],
    segments: [],
    baseSegments: [],
    fileReferences: new Map(),
    workspace: { cwd: '/tmp', roots: ['/tmp'] }
  } as unknown as StreamingState
  const sessions = new Map<string, Session>([['sess-1', session]])
  const streaming = new Map<string, StreamingState>([['sess-1', streamingState]])
  const compacting = new Map<string, { operationId: string; stopRequested: boolean }>()

  const projector = new SessionEventProjector({
    ensureInspector: () => inspector as never,
    sessions,
    streaming,
    notify: (method, params) => {
      if (method === 'session.retry.changed') emitted.push(params as RetryState)
      if (method === 'tool.completed') toolCompleted.push(params as { callId: string; isError: boolean; fileRefs?: unknown[] })
    },
    mcpRuntime: {} as never,
    projectIdOf: () => undefined,
    outputs: {} as never,
    compacting,
    finishRun: (_s, _st, _o, complete) => { complete(); return Promise.resolve() },
    lengthContinuable: () => false,
    ensureSystemPrompt: () => ''
  })

  return { projector, session, streamingState, compacting, emitted, toolCompleted, telemetry }
}

describe('SessionEventProjector M0a', () => {
  it('重试请求已开始输出后取消，即使 pi 发 auto_retry_end(success:true) 也必落 stopped', () => {
    const { projector, session, streamingState, emitted, telemetry } = makeHarness()

    projector.translateEvent(session, {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: '429 rate limit'
    })

    projector.translateEvent(session, { type: 'turn_start' })
    projector.translateEvent(session, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'partial', partial: { timestamp: 123 } }
    } as unknown as AgentSessionEvent)

    streamingState.stopRequested = true
    projector.translateEvent(session, {
      type: 'auto_retry_end',
      success: true,
      attempt: 1
    })

    projector.translateEvent(session, {
      type: 'turn_end',
      message: {
        role: 'assistant',
        stopReason: 'aborted',
        content: [{ type: 'text', text: 'partial' }],
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0 } },
        timestamp: 123
      }
    } as unknown as AgentSessionEvent)

    projector.translateEvent(session, { type: 'agent_settled', aborted: true })

    expect(emitted.map((e) => e.status)).toEqual(['waiting', 'retrying', 'stopped'])
    expect(new Set(emitted.map((e) => e.itemId)).size).toBe(1)
    expect(projector.activeRetries('sess-1')).toHaveLength(0)
    expect(telemetry).toHaveLength(1)
    expect(telemetry[0].outcome).toBe('stopped')
  })

  it('退避中用户调用 markRetryStopped 后立即落 stopped，迟到 success:true 不再发出事件', () => {
    const { projector, session, streamingState, emitted, telemetry } = makeHarness()
    projector.translateEvent(session, {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5000,
      errorMessage: '503 overloaded'
    })

    streamingState.stopRequested = true
    projector.markRetryStopped('sess-1')
    projector.translateEvent(session, {
      type: 'auto_retry_end',
      success: true,
      attempt: 1
    })

    expect(emitted.map((e) => e.status)).toEqual(['waiting', 'stopped'])
    expect(telemetry).toHaveLength(1)
    expect(telemetry[0].outcome).toBe('stopped')
  })

  it('自定义压缩失败回落默认压缩共用同一 operationId 与 itemId 并统计回退次数', () => {
    const { projector, session, emitted, telemetry } = makeHarness()

    projector.translateEvent(session, { type: 'compaction_start', reason: 'threshold' })
    projector.handleCompactionRetry(session, {
      phase: 'scheduled',
      reason: 'threshold',
      attempt: 1,
      maxAttempts: 1,
      delayMs: 1000,
      errorMessage: '503 custom fail'
    })
    projector.handleCompactionRetry(session, {
      phase: 'finished',
      reason: 'threshold',
      fallback: true,
      errorMessage: '503 custom fail'
    })
    projector.translateEvent(session, {
      type: 'summarization_retry_scheduled',
      attempt: 1,
      maxAttempts: 1,
      delayMs: 2000,
      errorMessage: '503 default fail'
    })
    projector.translateEvent(session, {
      type: 'summarization_retry_attempt_start',
      source: 'compaction',
      reason: 'threshold'
    })
    projector.translateEvent(session, {
      type: 'compaction_end',
      reason: 'threshold',
      result: { summary: 'ok', firstKeptEntryId: 'e1', tokensBefore: 1000 },
      aborted: false,
      willRetry: false
    })

    expect(new Set(emitted.map((e) => e.operationId)).size).toBe(1)
    expect(new Set(emitted.map((e) => e.itemId)).size).toBe(1)
    expect(emitted.at(-1)?.status).toBe('recovered')
    expect(telemetry).toHaveLength(1)
    expect(telemetry[0]).toMatchObject({
      scope: 'compaction',
      reason: 'threshold',
      compactionFallbackCount: 1,
      plannedDelayMs: 3000,
      outcome: 'recovered'
    })
  })

  it('新会话首次输出后断流重试也必记录 partialOutputBeforeRetry=true', () => {
    const { projector, session, telemetry } = makeHarness()
    projector.translateEvent(session, { type: 'turn_start' })
    projector.translateEvent(session, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'first chunk', partial: { timestamp: 1 } }
    } as unknown as AgentSessionEvent)
    projector.translateEvent(session, {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      errorMessage: '503 overloaded'
    })
    projector.translateEvent(session, { type: 'turn_start' })
    projector.translateEvent(session, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'recovered', partial: { timestamp: 2 } }
    } as unknown as AgentSessionEvent)
    projector.translateEvent(session, {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'recovered' }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
        timestamp: 2
      }
    } as unknown as AgentSessionEvent)

    expect(telemetry).toHaveLength(1)
    expect(telemetry[0].partialOutputBeforeRetry).toBe(true)
    expect(telemetry[0].outcome).toBe('recovered')
  })

  it('stopRequested 后迟到的 auto_retry_start 不再发出等待态', () => {
    const { projector, session, streamingState, emitted } = makeHarness()
    streamingState.stopRequested = true
    projector.translateEvent(session, {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      errorMessage: '429 rate limit'
    })
    expect(emitted).toEqual([])
    expect(projector.activeRetries('sess-1')).toEqual([])
  })

  it('M1a：turn_end 将完整工具结果交给 loopGuard（不受 200 字符摘要截断影响），且不误判用户拒绝/截断/图片结果', () => {
    const { projector, session, streamingState } = makeHarness()
    const runToolTurn = (callId: string, path: string, content: Array<{ type: string; text?: string }>, isError = false, details?: unknown) => {
      projector.translateEvent(session, { type: 'turn_start' })
      projector.translateEvent(session, {
        type: 'tool_execution_start',
        toolCallId: callId,
        toolName: 'read',
        args: { path }
      } as unknown as AgentSessionEvent)
      projector.translateEvent(session, {
        type: 'tool_execution_end',
        toolCallId: callId,
        toolName: 'read',
        result: { content, ...(details !== undefined && { details }) },
        isError
      } as unknown as AgentSessionEvent)
      projector.translateEvent(session, {
        type: 'turn_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: callId, name: 'read', arguments: { path } }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
          timestamp: 100
        }
      } as unknown as AgentSessionEvent)
    }

    const prefix = 'x'.repeat(240)
    // 尾部不同但前 200 字符相同 → 不应误判为重复
    runToolTurn('c1', 'a.ts', [{ type: 'text', text: `${prefix}-1` }])
    runToolTurn('c2', 'a.ts', [{ type: 'text', text: `${prefix}-2` }])
    runToolTurn('c3', 'a.ts', [{ type: 'text', text: `${prefix}-3` }])
    expect(streamingState.loopGuard?.consumePendingReminder()).toBeUndefined()

    // 连续 3 轮完全相同 → 触发软提醒（取出即清空）
    runToolTurn('c4', 'a.ts', [{ type: 'text', text: `${prefix}-same` }])
    runToolTurn('c5', 'a.ts', [{ type: 'text', text: `${prefix}-same` }])
    runToolTurn('c6', 'a.ts', [{ type: 'text', text: `${prefix}-same` }])
    expect(streamingState.loopGuard?.consumePendingReminder()).toContain('连续 3 轮')
    expect(streamingState.loopGuard?.consumePendingReminder()).toBeUndefined()

    // 图片结果标 uncertain → 不推进重复计数
    runToolTurn('c7', 'img.png', [{ type: 'image' }])
    runToolTurn('c8', 'img.png', [{ type: 'image' }])
    runToolTurn('c9', 'img.png', [{ type: 'image' }])
    expect(streamingState.loopGuard?.consumePendingReminder()).toBeUndefined()

    // 用户拒绝 → 不计入连续失败（参数不同避免先命中 repeat）
    runToolTurn('c10', 'bad1.ts', [{ type: 'text', text: 'boom' }], true)
    runToolTurn('c11', 'bad2.ts', [{ type: 'text', text: 'boom' }], true)
    runToolTurn('c12', 'bad3.ts', [{ type: 'text', text: 'boom' }], true)
    runToolTurn('c13', 'bad4.ts', [{ type: 'text', text: '用户拒绝了本次操作' }], true)
    expect(streamingState.loopGuard?.consumePendingReminder()).toBeUndefined()
  })

  it('同回合复用 toolCallId 时隔离工具执行文件引用，不把前一次成功引用串给后一次失败或无引用调用', () => {
    const { projector, session, streamingState, toolCompleted } = makeHarness()
    projector.translateEvent(session, { type: 'turn_start' })
    projector.translateEvent(session, {
      type: 'tool_execution_start',
      toolCallId: 'dup',
      toolName: 'read',
      args: { path: 'ONE.txt' }
    } as unknown as AgentSessionEvent)
    streamingState.fileReferences.set('dup', [{ path: '/ws/ONE.txt' }])
    streamingState.executionFileReferences = new Map([['dup', [{ path: '/ws/ONE.txt' }]]])
    projector.translateEvent(session, {
      type: 'tool_execution_end',
      toolCallId: 'dup',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'one' }] },
      isError: false
    } as unknown as AgentSessionEvent)

    // 同回合复用 dup 且本次失败（无新引用）
    projector.translateEvent(session, {
      type: 'tool_execution_start',
      toolCallId: 'dup',
      toolName: 'read',
      args: { path: 'TWO.txt' }
    } as unknown as AgentSessionEvent)
    projector.translateEvent(session, {
      type: 'tool_execution_end',
      toolCallId: 'dup',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'missing' }] },
      isError: true
    } as unknown as AgentSessionEvent)

    expect(toolCompleted[0].fileRefs).toEqual([{ path: '/ws/ONE.txt' }])
    expect(toolCompleted[1].fileRefs).toBeUndefined()
    expect(streamingState.tools[0].fileRefs).toEqual([{ path: '/ws/ONE.txt' }])
    expect(streamingState.tools[1].fileRefs).toBeUndefined()
    // 整回合授权集合保留 ONE.txt
    expect(streamingState.fileReferences.get('dup')).toEqual([{ path: '/ws/ONE.txt' }])
  })
})
