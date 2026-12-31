import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { describe, expect, it, vi } from 'vitest'
import type { ProtocolEvents, RetryState, SubagentTurnOrigin, SubagentUsageSummary } from '../../../src/protocol'
import { createPiSession } from '../../../src/host/kernel/pi-session-factory'
import { shutdownPiSession } from '../../../src/host/kernel/pi-lifecycle'
import { CustomProviderRegistry } from '../../../src/host/runtime/models/custom-providers'
import { McpConfigStore } from '../../../src/host/runtime/mcp/config'
import { McpRuntimeManager } from '../../../src/host/runtime/mcp/runtime'
import { SessionEventProjector } from '../../../src/host/runtime/session/event-projector'
import { SessionChildBridge } from '../../../src/host/runtime/session/child-bridge'
import { CompactionCircuitBreaker } from '../../../src/host/runtime/session/guardrails'
import { RunCoordinator } from '../../../src/host/runtime/session/run-coordinator'
import type { Session, StreamingState } from '../../../src/host/runtime/session/state'
import { Activation } from '../../../src/host/runtime/subagents/activation'
import { SubagentPersistence } from '../../../src/host/runtime/subagents/persistence'
import { SettlementQueue } from '../../../src/host/runtime/subagents/settlement'
import { SubagentService } from '../../../src/host/runtime/subagents/service'
import type { ChildEvent, ChildRun, ChildRunSpec, Delivery, HostMessageOrigin, SubagentServicePorts, SubagentUsageSource } from '../../../src/host/runtime/subagents/types'

function makeProjectorHarness(options: { abort?: () => Promise<void> } = {}) {
  const retries: RetryState[] = []
  const compactions: Array<ProtocolEvents['compaction.completed']> = []
  const failures: Array<ProtocolEvents['run.failed']> = []
  const abortMock = vi.fn(options.abort ?? (() => Promise.resolve()))
  const inspector = {
    turnStarted: vi.fn(),
    turnCompleted: vi.fn(),
    toolStarted: vi.fn(),
    toolCompleted: vi.fn(),
    runFailed: vi.fn(),
    runCompleted: vi.fn(),
    retryTelemetry: vi.fn()
  }
  const session = {
    summary: { id: 'sess-m1b', updatedAt: 0 },
    inspector,
    pi: {
      abort: abortMock,
      abortCompaction: vi.fn(),
      agent: { state: { errorMessage: undefined } },
      sessionManager: { getEntry: () => ({ timestamp: '2026-12-29T00:00:00.000Z' }) }
    }
  } as unknown as Session
  const streamingState = {
    runId: 'run-m1b',
    turnId: 'turn-m1b',
    messageId: 'msg-m1b',
    stopRequested: false,
    text: '',
    thinking: '',
    tools: [],
    segments: [],
    baseSegments: [],
    fileReferences: new Map(),
    workspace: { cwd: '/tmp', roots: ['/tmp'] }
  } as unknown as StreamingState
  const sessions = new Map<string, Session>([['sess-m1b', session]])
  const streaming = new Map<string, StreamingState>([['sess-m1b', streamingState]])
  const compacting = new Map<string, { operationId: string; stopRequested: boolean }>()

  const projector = new SessionEventProjector({
    ensureInspector: () => inspector as never,
    sessions,
    streaming,
    notify: (method, params) => {
      if (method === 'session.retry.changed') retries.push(params as RetryState)
      if (method === 'compaction.completed') compactions.push(params as ProtocolEvents['compaction.completed'])
      if (method === 'run.failed') failures.push(params as ProtocolEvents['run.failed'])
    },
    mcpRuntime: {} as never,
    projectIdOf: () => undefined,
    outputs: {} as never,
    compacting,
    finishRun: (_s, _st, _o, complete) => { complete(); return Promise.resolve() },
    lengthContinuable: () => true,
    ensureSystemPrompt: () => ''
  })

  return { projector, session, streamingState, compacting, retries, compactions, failures, abortMock }
}

function emitToolTurn(projector: SessionEventProjector, session: Session, callId: string): void {
  projector.translateEvent(session, { type: 'turn_start' })
  projector.translateEvent(session, {
    type: 'tool_execution_start',
    toolCallId: callId,
    toolName: 'read',
    args: { path: `${callId}.ts` }
  } as unknown as AgentSessionEvent)
  projector.translateEvent(session, {
    type: 'tool_execution_end',
    toolCallId: callId,
    toolName: 'read',
    result: { content: [{ type: 'text', text: `body-${callId}` }] },
    isError: false,
    durationMs: 10
  } as unknown as AgentSessionEvent)
  projector.translateEvent(session, {
    type: 'turn_end',
    message: {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: callId, name: 'read', arguments: { path: `${callId}.ts` } }],
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0 } },
      timestamp: Date.now()
    },
    toolResults: []
  } as unknown as AgentSessionEvent)
}

function makeQueueHarness() {
  const state = { parent: 'active' as 'active' | 'archived' | 'missing', busy: false, delivery: 'started' as Delivery }
  const calls = {
    deliver: vi.fn<(sessionId: string, text: string, origin: SubagentTurnOrigin, usage: SubagentUsageSummary | undefined) => Delivery>(() => state.delivery),
    steer: vi.fn<(sessionId: string, text: string, origin: HostMessageOrigin) => Promise<boolean>>(() => Promise.resolve(true)),
    noteUsage: vi.fn<(sessionId: string, usage: SubagentUsageSummary, source: SubagentUsageSource) => void>()
  }
  const ports = {
    parentState: () => state.parent,
    parentBusy: () => state.busy,
    deliver: calls.deliver,
    steerParent: calls.steer,
    noteUsage: calls.noteUsage
  } as unknown as SubagentServicePorts
  return { queue: new SettlementQueue('parent-1', ports), state, ...calls }
}

describe('M1b CompactionCircuitBreaker (纯状态机)', () => {
  it('首次自动压缩成功只建基线；连续第 3 次不足 3 轮快速回填在摘要前熔断', () => {
    const breaker = new CompactionCircuitBreaker()
    expect(breaker.checkBeforeAutoCompaction()).toBeUndefined()
    // 第 1 次成功：建基线
    expect(breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)).toBeUndefined()

    // 1 轮后第 2 次（rapidRefillStreak -> 1）
    breaker.recordToolTurn()
    expect(breaker.checkBeforeAutoCompaction()).toBeUndefined()
    expect(breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)).toBeUndefined()

    // 2 轮后第 3 次（rapidRefillStreak -> 2）
    breaker.recordToolTurn()
    breaker.recordToolTurn()
    expect(breaker.checkBeforeAutoCompaction()).toBeUndefined()
    expect(breaker.recordCompactionEnd({ reason: 'overflow', succeeded: true, aborted: false }, false)).toBeUndefined()

    // 1 轮后第 4 次：连续第 3 次快速回填，在摘要前直接拦截
    breaker.recordToolTurn()
    const tripped = breaker.checkBeforeAutoCompaction()
    expect(tripped).toEqual({
      reason: 'compaction_rapid_refill',
      message: '自动压缩后连续 3 次迅速填满，已停止。可能是某个文件或输出太大，建议分段读取或新开会话。'
    })
    // 随后的取消收尾不得改写或计入失败
    expect(breaker.recordCompactionEnd({ reason: 'overflow', succeeded: false, aborted: true }, false)).toEqual(tripped)
  })

  it('正常长任务（>= 3 个工具轮次）重置快速回填计数，不误杀', () => {
    const breaker = new CompactionCircuitBreaker()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    breaker.recordToolTurn()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    breaker.recordToolTurn()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    // 隔了 3 轮工具后才再次压缩 -> 健康任务，重置计数
    breaker.recordToolTurn()
    breaker.recordToolTurn()
    breaker.recordToolTurn()
    expect(breaker.checkBeforeAutoCompaction()).toBeUndefined()
    expect(breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)).toBeUndefined()
    // 之后再来 1 次快速回填也不触发熔断
    breaker.recordToolTurn()
    expect(breaker.checkBeforeAutoCompaction()).toBeUndefined()
  })

  it('完整自动压缩操作连败 3 次熔断；失败不计入快速回填；成功重置连败', () => {
    const breaker = new CompactionCircuitBreaker()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    // 快速回填 2 次（距熔断只差 1 次）
    breaker.recordToolTurn()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    breaker.recordToolTurn()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)

    // 失败不计入快速回填，只计连败 1/2
    expect(breaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'boom 1' }, false)).toBeUndefined()
    expect(breaker.recordCompactionEnd({ reason: 'overflow', succeeded: false, aborted: false, errorMessage: 'boom 2' }, false)).toBeUndefined()

    // 用户中止不计入失败
    expect(breaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: true }, true)).toBeUndefined()

    // 第 3 次完整操作失败 -> 熔断
    const tripped = breaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'boom 3' }, false)
    expect(tripped?.reason).toBe('compaction_failed')
    expect(tripped?.message).toBe('自动压缩连续 3 次失败，已停止。可能是模型服务异常或上下文过长，建议稍后重试或新开会话。')

    // 成功会清零连败计数
    const resetBreaker = new CompactionCircuitBreaker()
    resetBreaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'f1' }, false)
    resetBreaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'f2' }, false)
    resetBreaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    expect(resetBreaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'f3' }, false)).toBeUndefined()
  })

  it('手动压缩不计入快速回填或连败，成功手动压缩重置基线', () => {
    const breaker = new CompactionCircuitBreaker()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    breaker.recordToolTurn()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    breaker.recordToolTurn()
    breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)

    // 失败手动压缩不影响计数，成功手动压缩重置基线
    expect(breaker.recordCompactionEnd({ reason: 'manual', succeeded: false, aborted: false, errorMessage: 'manual fail' }, false)).toBeUndefined()
    expect(breaker.recordCompactionEnd({ reason: 'manual', succeeded: true, aborted: false }, false)).toBeUndefined()
    expect(breaker.checkBeforeAutoCompaction()).toBeUndefined()
  })
})

describe('SessionEventProjector M1b 压缩硬熔断', () => {
  it('快速回填第 3 次取消后覆盖「压缩已中止」，以 error + guardrailReason 收尾且抑制续写', () => {
    const { projector, session, streamingState, compactions, failures, abortMock } = makeProjectorHarness()
    streamingState.compactionGuard = new CompactionCircuitBreaker()
    streamingState.compactionGuard.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    emitToolTurn(projector, session, 'c1')
    streamingState.compactionGuard.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    emitToolTurn(projector, session, 'c2')
    streamingState.compactionGuard.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
    emitToolTurn(projector, session, 'c3')

    const tripped = streamingState.compactionGuard.checkBeforeAutoCompaction()
    expect(tripped?.reason).toBe('compaction_rapid_refill')
    // pi 将扩展取消投影为 aborted + result: undefined + errorMessage: undefined
    projector.translateEvent(session, { type: 'compaction_end', reason: 'threshold', result: undefined, aborted: true, willRetry: false })
    projector.translateEvent(session, { type: 'agent_settled', aborted: true })

    expect(abortMock).toHaveBeenCalled()
    expect(compactions.at(-1)?.error).toBe(tripped?.message)
    expect(compactions.at(-1)?.error).not.toBe('压缩已中止')
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      runId: 'run-m1b',
      reason: 'error',
      guardrailReason: 'compaction_rapid_refill',
      message: tripped?.message
    })
  })

  it('自定义回落默认失败的完整自动压缩操作只计 1 次失败，第 3 次触发熔断', () => {
    const { projector, session, streamingState, failures, abortMock } = makeProjectorHarness()
    for (let i = 1; i <= 3; i++) {
      // 模拟自定义压缩失败回落默认压缩并重试一次，但整个操作仅发一次 compaction_end
      projector.handleCompactionRetry(session, { phase: 'finished', reason: 'threshold', fallback: true, errorMessage: 'custom boom' })
      projector.handleCompactionRetry(session, { phase: 'scheduled', reason: 'threshold', attempt: 1, maxAttempts: 2, delayMs: 100, errorMessage: '503' })
      projector.translateEvent(session, { type: 'compaction_end', reason: 'threshold', result: undefined, aborted: false, willRetry: false, errorMessage: `op-fail-${i}` })
      if (i < 3) {
        expect(streamingState.compactionGuard?.tripped).toBeUndefined()
        expect(abortMock).not.toHaveBeenCalled()
      }
    }
    expect(abortMock).toHaveBeenCalledTimes(1)
    projector.translateEvent(session, { type: 'agent_settled', aborted: true })
    expect(failures).toHaveLength(1)
    expect(failures[0].reason).toBe('error')
    expect(failures[0].guardrailReason).toBe('compaction_failed')
  })

  it('用户主动停止自动压缩时不误触发 M1b 熔断', () => {
    const { projector, session, streamingState, failures } = makeProjectorHarness()
    streamingState.stopRequested = true
    for (let i = 0; i < 4; i++) {
      projector.translateEvent(session, { type: 'compaction_end', reason: 'threshold', result: undefined, aborted: true, willRetry: false })
    }
    expect(streamingState.compactionGuard?.tripped).toBeUndefined()
    projector.translateEvent(session, { type: 'agent_settled', aborted: true })
    expect(failures[0].reason).toBe('aborted')
    expect(failures[0].guardrailReason).toBeUndefined()
  })
})

describe('SettlementQueue 与 SubagentService M1b 暂缓唤醒', () => {
  it('暂缓态下入队不丢失且不唤醒父会话，flush 与工具批次排空均跳过，解除后 takePrefix 按序交出', async () => {
    const { queue, deliver, steer } = makeQueueHarness()
    queue.setDeferred(true)
    queue.requeue({ kind: 'notice', text: '已归还通知', names: ['a'], usage: undefined })
    expect(queue.enqueue({ kind: 'settlement', text: '新到达结算', names: ['b'], usage: undefined })).toBe('held')
    queue.flush()
    await queue.drainForActiveToolBatch()
    expect(deliver).not.toHaveBeenCalled()
    expect(steer).not.toHaveBeenCalled()
    expect(queue.pending).toBe(2)

    queue.setDeferred(false)
    const taken = queue.takePrefix()
    expect(taken.map((item) => item.text)).toEqual(['已归还通知', '新到达结算'])
    expect(queue.pending).toBe(0)
  })

  it('SubagentService 在目录懒建前即可标记暂缓；删除清理标记；用户恢复后才重新路由', () => {
    const deliver = vi.fn<SubagentServicePorts['deliver']>(() => 'started')
    const service = new SubagentService({
      persistence: { parents: () => [], exists: () => false, read: () => undefined, write: vi.fn(), remove: vi.fn() } as never,
      registry: {} as never,
      ports: {
        notify: vi.fn(),
        notifyActivity: vi.fn(),
        notifyStream: vi.fn(),
        parentState: () => 'active',
        parentBusy: () => false,
        parentRun: () => undefined,
        steerParent: vi.fn(() => Promise.resolve(true)),
        pendingInput: () => false,
        deliver,
        noteUsage: vi.fn(),
        startChild: vi.fn(),
        changes: { begin: vi.fn(), finishEmpty: () => true, finalize: vi.fn(() => Promise.resolve()) },
        workspaceOf: () => undefined,
        readChildMessages: () => [],
        noteStarted: vi.fn(),
        noteSettled: vi.fn()
      }
    })
    service.deferParentDelivery('parent-lazy')
    service.requeueHostMessage('parent-lazy', 'unused', ['a'], undefined)
    service.onParentRunEnded('parent-lazy')
    service.onParentArchived('parent-lazy', false)
    expect(deliver).not.toHaveBeenCalled()
    service.resumeParentDelivery('parent-lazy')
    service.onParentDeleted('parent-lazy')
  })

  it('RunCoordinator：熔断收尾同步置暂缓并归还队列通知；准备期失败不解除暂缓；下次用户提交才解除并带走', async () => {
    const events: string[] = []
    const requeued: string[] = []
    const onGuardrailTripped = vi.fn(() => { events.push('defer') })
    const onUserSubmit = vi.fn(() => { events.push('resume') })
    const takeHostPrefix = vi.fn(() => {
      events.push('takePrefix')
      return [{ text: '[cogent:subagent_notice] held-1', origin: { names: ['worker'] } }]
    })
    const clearQueue = vi.fn(() => ({ steering: ['[cogent:subagent_notice] steered-1'], followUp: [] }))
    const session = {
      summary: { id: 'p-1', title: 't', createdAt: 0, updatedAt: 0, cwd: process.cwd(), permissionMode: 'ask' as const },
      todos: [],
      pi: {
        pendingMessageCount: 1,
        agent: { peekQueuedMessages: () => ['[cogent:subagent_notice] steered-1'] },
        clearQueue,
        sessionManager: { appendMessage: vi.fn() },
        refreshContext: vi.fn()
      }
    } as unknown as Session
    const streaming: StreamingState = {
      workspace: { cwd: process.cwd(), roots: [process.cwd()] },
      runId: 'run-1',
      turnId: 'turn-1',
      fileReferences: new Map(),
      messageId: 'm-1',
      stopRequested: false,
      baseSegments: [],
      input: { text: 'go', timestamp: 0 },
      inputDelivered: true,
      disposition: undefined,
      segments: [],
      text: '',
      thinking: '',
      tools: [],
      compactionGuard: new CompactionCircuitBreaker()
    }
    // 手动触发熔断态
    streaming.compactionGuard!.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'e1' }, false)
    streaming.compactionGuard!.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'e2' }, false)
    streaming.compactionGuard!.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'e3' }, false)
    // 登记一条待消费 steer 宿主消息
    streaming.hostOrigins = new Map([['[cogent:subagent_notice] steered-1', [{ names: ['worker'] }]]])

    const coordinator = new RunCoordinator({
      selections: { assertRevision: vi.fn(), resolve: vi.fn(), accept: vi.fn(), validate: vi.fn(() => ({ input: ['text'] })), apply: vi.fn(() => Promise.resolve()) } as never,
      requireSession: () => session,
      assertWorkspaceAvailable: vi.fn(),
      captureWorkspace: () => ({ cwd: process.cwd(), roots: [process.cwd()] }),
      workspaceRoots: () => [process.cwd()],
      skillStore: { assertSkillsAvailable: vi.fn(), parseSkillCommand: () => undefined } as never,
      directoryGrants: {} as never,
      attachments: { claim: () => [] } as never,
      transcriptCwd: () => process.cwd(),
      hostRoot: process.cwd(),
      writeSession: vi.fn(),
      persist: vi.fn(),
      notify: vi.fn(),
      ensureInspector: () => ({ runStarted: vi.fn(), runConfigured: vi.fn(), runCompleted: vi.fn(), runFailed: vi.fn() }) as never,
      ensureSystemPrompt: () => '',
      titleSettings: { get: () => ({ enabled: false }) } as never,
      artifacts: { invalidate: vi.fn(), beforeWrite: () => Promise.resolve(), collect: () => Promise.resolve() } as never,
      outputs: { begin: vi.fn(), finishEmpty: () => true } as never,
      changes: { begin: vi.fn(), finishEmpty: () => true } as never,
      ensurePiSession: () => Promise.resolve(session.pi!),
      activateExplicitOfficeSkills: vi.fn(),
      mcpRuntime: {} as never,
      projectIdOf: () => undefined,
      sessions: new Map([['p-1', session]]),
      titleTasks: new Map(),
      cancelTitle: vi.fn(),
      messages: () => [],
      rewinding: new Set(),
      projectBusy: () => false,
      requeueHostMessage: (_id, text) => { requeued.push(text) },
      takeHostPrefix,
      resolveNamedAgent: () => ({ ok: false, error: 'no' }),
      onGuardrailTripped,
      onUserSubmit
    })
    coordinator.streaming.set('p-1', streaming)
    await coordinator.finishRun(session, streaming, 'error', () => { events.push('complete') })
    expect(events).toEqual(['defer', 'complete'])
    expect(requeued).toEqual(['[cogent:subagent_notice] steered-1'])

    // 下次用户主动输入先准备失败（stopRequested = true）：不得提前解除暂缓
    const abortedRun: StreamingState = { ...streaming, runId: 'run-2', turnId: 'turn-2', stopRequested: true, finalization: undefined, compactionGuard: undefined }
    coordinator.streaming.set('p-1', abortedRun)
    await coordinator.driveRun(session, 'hi', { model: { provider: 'a', id: 'b' }, thinkingLevel: 'off' }, abortedRun)
    expect(onUserSubmit).not.toHaveBeenCalled()

    // 正常用户主动输入：先经 takeHostPrefix 一并带走前缀，写入成功后再解除暂缓（防前缀写入抛错时误解除）
    const fakePi = {
      ...session.pi!,
      agent: { subscribe: () => () => {}, peekQueuedMessages: () => [] },
      prompt: vi.fn(() => Promise.resolve())
    }
    const nextRun: StreamingState = { ...streaming, runId: 'run-3', turnId: 'turn-3', stopRequested: false, finalization: undefined, compactionGuard: undefined, origin: undefined }
    coordinator.streaming.set('p-1', nextRun)
    session.pi = fakePi as never
    await coordinator.driveRun(session, 'continue', { model: { provider: 'a', id: 'b' }, thinkingLevel: 'off' }, nextRun)
    expect(events.slice(-2)).toEqual(['takePrefix', 'resume'])
  })
})

describe('真实 pi 工厂 + loopback SSE 压缩硬熔断', () => {
  it('快速回填第 3 次在 getAuth 与摘要请求前拦截；熔断后外层 prepareNextTurnWithContext 阻止新增模型请求', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-m1b-'))
    const ws = join(root, 'ws')
    const hostRoot = join(root, 'home')
    mkdirSync(ws)
    mkdirSync(hostRoot)
    writeFileSync(join(ws, 'big.txt'), 'a'.repeat(500), 'utf8')

    let chatRequests = 0
    let summaryRequests = 0
    const server: Server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        const isSummary = body.includes('summarize') || body.includes('摘要') || body.includes('summary')
        if (isSummary) {
          summaryRequests++
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ id: 'sum', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: { role: 'assistant', content: '摘要完成' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'sum', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        chatRequests++
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3900, completion_tokens: 10, total_tokens: 3910 } })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`

    let piSession: Awaited<ReturnType<typeof createPiSession>>['session'] | undefined
    try {
      const modelRuntime = await ModelRuntime.create({
        modelsPath: null,
        modelsStorePath: join(root, 'models-cache.json'),
        refreshOnCreate: false,
        credentials: { read: () => Promise.resolve(undefined), list: () => Promise.resolve([]), modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined) }
      })
      await modelRuntime.setRuntimeApiKey('custom/m1b', 'test-key')
      const catalog = builtinModels()
      new CustomProviderRegistry(catalog, modelRuntime).sync([
        {
          id: 'custom/m1b',
          name: 'M1b 测试',
          baseUrl,
          models: [],
          modelDefs: [{ id: 'tiny', reasoning: false, input: ['text'], contextWindow: 4000, maxTokens: 512 }]
        }
      ], [])
      const authSpy = vi.spyOn(modelRuntime, 'getAuth')
      const breaker = new CompactionCircuitBreaker()
      // 模拟已建立基线 + 2 次快速回填；下一次自动压缩必在第 3 次拦截
      breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
      breaker.recordToolTurn()
      breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
      breaker.recordToolTurn()
      breaker.recordCompactionEnd({ reason: 'threshold', succeeded: true, aborted: false }, false)
      breaker.recordToolTurn()

      const mcpRuntime = new McpRuntimeManager({ config: new McpConfigStore(hostRoot), hostRoot })
      const created = await createPiSession({
        cwd: ws,
        hostRoot,
        sessionId: randomUUID(),
        mcpRuntime,
        modelRuntime,
        selection: { model: { provider: 'custom/m1b', id: 'tiny' }, thinkingLevel: 'off' },
        systemPrompt: 'test',
        approval: { decide: () => Promise.resolve({ block: false }) },
        onEvent: () => {},
        observe: () => {},
        compactionGuardrail: {
          beforeAutoCompaction: () => breaker.checkBeforeAutoCompaction(),
          tripped: () => breaker.tripped
        }
      })
      piSession = created.session

      // 构造足够长的分支使 prepareCompaction 能产出 preparation
      for (let i = 0; i < 6; i++) {
        piSession.sessionManager.appendMessage({ role: 'user', content: `u-${i} ` + 'x'.repeat(800), timestamp: Date.now() })
        piSession.sessionManager.appendMessage({
          role: 'assistant',
          content: [{ type: 'text', text: `a-${i} ` + 'y'.repeat(800) }],
          api: 'openai-completions',
          provider: 'custom/m1b',
          model: 'tiny',
          usage: { input: 3900, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 3910, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: Date.now()
        })
      }
      piSession.refreshContext()

      const authBefore = authSpy.mock.calls.length
      // 触发真实 pi prompt -> _prepareRun -> _checkCompaction -> session_before_compact -> 拦截
      await piSession.prompt('next')
      expect(breaker.tripped?.reason).toBe('compaction_rapid_refill')
      expect(authSpy.mock.calls.length).toBe(authBefore)
      expect(summaryRequests).toBe(0)
      expect(chatRequests).toBe(0)

      // 已熔断态直接调用 prepareNextTurnWithContext 也必须立刻拦截抛错
      await expect(
        piSession.agent.prepareNextTurnWithContext?.({ context: { messages: [], tools: [] }, newMessages: [], message: { role: 'assistant', content: [], api: 'openai-completions', provider: 'custom/m1b', model: 'tiny', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() }, toolResults: [] })
      ).rejects.toThrow('自动压缩后连续 3 次迅速填满')
      expect(chatRequests).toBe(0)
      expect(summaryRequests).toBe(0)
    } finally {
      if (piSession !== undefined) await shutdownPiSession(piSession)
      await new Promise<void>((done) => { server.close(() => done()) })
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('连败第 3 次（含自定义回落默认失败 400）在工具轮之间拦截，不发后续模型请求；Activation 透传 guardrailReason', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-m1b-fail-'))
    const ws = join(root, 'ws')
    const hostRoot = join(root, 'home')
    mkdirSync(ws)
    mkdirSync(hostRoot)

    let chatRequests = 0
    let summaryRequests = 0
    let shouldCallTool = true
    const server: Server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        const isSummary = body.includes('summarize') || body.includes('摘要') || body.includes('summary')
        if (isSummary) {
          summaryRequests++
          // 非可重试 400：让 pi 快速结束本次默认回落压缩
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'bad summary request' } }))
          return
        }
        chatRequests++
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (shouldCallTool) {
          shouldCallTool = false
          res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'ls', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3900, completion_tokens: 10, total_tokens: 3910 } })}\n\n`)
        } else {
          res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: { role: 'assistant', content: 'should not happen' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3900, completion_tokens: 10, total_tokens: 3910 } })}\n\n`)
        }
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`

    let piSession: Awaited<ReturnType<typeof createPiSession>>['session'] | undefined
    try {
      const modelRuntime = await ModelRuntime.create({
        modelsPath: null,
        modelsStorePath: join(root, 'models-cache.json'),
        refreshOnCreate: false,
        credentials: { read: () => Promise.resolve(undefined), list: () => Promise.resolve([]), modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined) }
      })
      await modelRuntime.setRuntimeApiKey('custom/m1b-fail', 'test-key')
      const catalog = builtinModels()
      new CustomProviderRegistry(catalog, modelRuntime).sync([
        {
          id: 'custom/m1b-fail',
          name: 'M1b 失败测试',
          baseUrl,
          models: [],
          modelDefs: [{ id: 'tiny', reasoning: false, input: ['text'], contextWindow: 4000, maxTokens: 512 }]
        }
      ], [])
      const breaker = new CompactionCircuitBreaker()
      // 模拟此前已完整失败 2 次；下面工具轮后的自动压缩将是第 3 次失败
      breaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'f1' }, false)
      breaker.recordCompactionEnd({ reason: 'threshold', succeeded: false, aborted: false, errorMessage: 'f2' }, false)
      const mcpRuntime = new McpRuntimeManager({ config: new McpConfigStore(hostRoot), hostRoot })
      const created = await createPiSession({
        cwd: ws,
        hostRoot,
        sessionId: randomUUID(),
        mcpRuntime,
        modelRuntime,
        selection: { model: { provider: 'custom/m1b-fail', id: 'tiny' }, thinkingLevel: 'off' },
        systemPrompt: 'test',
        approval: { decide: () => Promise.resolve({ block: false }) },
        onEvent: (event) => {
          if (event.type === 'compaction_end') {
            breaker.recordCompactionEnd({
              reason: event.reason,
              succeeded: event.result !== undefined && event.errorMessage === undefined && !event.aborted,
              aborted: event.aborted,
              errorMessage: event.errorMessage
            }, false)
          }
        },
        observe: () => {},
        compactionGuardrail: {
          beforeAutoCompaction: () => breaker.checkBeforeAutoCompaction(),
          tripped: () => breaker.tripped
        }
      })
      piSession = created.session
      for (let i = 0; i < 6; i++) {
        piSession.sessionManager.appendMessage({ role: 'user', content: `u-${i} ` + 'x'.repeat(800), timestamp: Date.now() })
        piSession.sessionManager.appendMessage({
          role: 'assistant',
          content: [{ type: 'text', text: `a-${i} ` + 'y'.repeat(800) }],
          api: 'openai-completions',
          provider: 'custom/m1b-fail',
          model: 'tiny',
          // 前置历史保持在阈值以下，让首轮工具调用真实发出并在工具返回后触发 _compactBeforeNextAssistantResponse
          usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: Date.now()
        })
      }
      piSession.refreshContext()

      await piSession.prompt('go')
      expect(breaker.tripped?.reason).toBe('compaction_failed')
      // 仅发送了初始工具调用请求，没有发后续应答请求
      expect(chatRequests).toBe(1)
      expect(summaryRequests).toBeGreaterThanOrEqual(1)

      const activation = new Activation({ foreground: true }, vi.fn())
      activation.handle({
        type: 'settled',
        aborted: false,
        error: breaker.tripped!.message,
        guardrailReason: breaker.tripped!.reason
      })
      expect(activation.finish()).toMatchObject({
        stopReason: 'error',
        guardrailReason: 'compaction_failed',
        error: breaker.tripped!.message
      })
    } finally {
      if (piSession !== undefined) await shutdownPiSession(piSession)
      await new Promise<void>((done) => { server.close(() => done()) })
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('M1b 复审回归：P1-1 / P1-2 / P2-2', () => {
  it('P1-1：子会话熔断时底层队列已 drain 但尚未送达模型的 steer 消息经 clearQueue() 完整回收', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-m1b-p11-'))
    const ws = join(root, 'ws')
    const hostRoot = join(root, 'home')
    mkdirSync(ws)
    mkdirSync(hostRoot)

    let releaseFirst!: () => void
    let markRequestArrived!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const requestArrived = new Promise<void>((resolve) => { markRequestArrived = resolve })
    const server: Server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        markRequestArrived()
        void (async () => {
          await firstGate
          if (res.destroyed) return
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'tiny', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`)
          res.end('data: [DONE]\n\n')
        })()
      })
    })
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`

    try {
      const modelRuntime = await ModelRuntime.create({
        modelsPath: null,
        modelsStorePath: join(root, 'models-cache.json'),
        refreshOnCreate: false,
        credentials: { read: () => Promise.resolve(undefined), list: () => Promise.resolve([]), modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined) }
      })
      await modelRuntime.setRuntimeApiKey('custom/p11', 'test-key')
      const catalog = builtinModels()
      new CustomProviderRegistry(catalog, modelRuntime).sync([
        {
          id: 'custom/p11',
          name: 'P1-1',
          baseUrl,
          models: [],
          modelDefs: [{ id: 'tiny', reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 512 }]
        }
      ], [])
      const mcpRuntime = new McpRuntimeManager({ config: new McpConfigStore(hostRoot), hostRoot })
      const parent: Session = {
        summary: { id: randomUUID(), title: 'parent', createdAt: 0, updatedAt: 0, cwd: ws, permissionMode: 'ask' },
        todos: [],
        workspace: { cwd: ws, roots: [ws] }
      }
      const { session: parentPi } = await createPiSession({
        cwd: ws,
        hostRoot,
        sessionId: parent.summary.id,
        mcpRuntime,
        modelRuntime,
        selection: { model: { provider: 'custom/p11', id: 'tiny' }, thinkingLevel: 'off' },
        systemPrompt: 'parent',
        approval: { decide: () => Promise.resolve({ block: false }) },
        onEvent: () => {},
        observe: () => {}
      })
      parent.pi = parentPi

      const childBridge = new SessionChildBridge({
        sessions: new Map([[parent.summary.id, parent]]),
        ensurePiSession: () => Promise.resolve(parentPi),
        captureWorkspace: () => ({ cwd: ws, roots: [ws] }),
        workspaceRoots: () => [ws],
        projectIdOf: () => undefined,
        modelRuntime,
        models: catalog,
        mcpRuntime,
        hostRoot,
        runtimeSection: null,
        skillStore: { snapshotMany: () => ({ skills: [], errors: [] }) } as never,
        decideApproval: () => Promise.resolve({ block: false }),
        askUser: () => Promise.resolve({ answers: [] }),
        requestSecret: () => Promise.resolve({ status: 'cancelled', note: '' }),
        observeChild: () => {},
        noteChildTurn: () => {}
      })

      const childId = randomUUID()
      const events: ChildEvent[] = []
      const run = await childBridge.start({
        childId,
        parentSessionId: parent.summary.id,
        origin: { kind: 'subagent', name: 'worker', type: 'general', childSessionId: childId, parentSessionId: parent.summary.id, parentCallId: 'c1', activationSeq: 1 },
        definition: { name: 'general', description: 'd', source: 'builtin', origin: 'cogent', systemPrompt: 's', planOnly: false, injectAgentsMd: false, unsupportedFields: [], diagnostics: [], readonly: true },
        transcriptCwd: ws,
        depth: 1,
        maxDepth: 2,
        tools: [],
        definitions: [],
        agentsSection: null,
        launchedBy: 'main',
        prompt: 'start',
        fork: false,
        changeTurn: { turnId: 'sub-t1', owner: {} },
        limits: { foreground: false }
      }, (event) => {
        events.push(event)
      })

      // 等首轮模型请求真正到达端点后，steer 已进入 AgentSession._steeringMessages 但尚未送达 message_start
      await requestArrived
      expect(await run.steer('补充指令-绝不能丢')).toBe(true)
      await run.abort()
      releaseFirst()
      const result = await run.done
      expect(events.some((e) => e.type === 'inputDelivered' && e.text === '补充指令-绝不能丢')).toBe(false)
      expect(result.undelivered).toEqual(['补充指令-绝不能丢'])
      await shutdownPiSession(parentPi)
    } finally {
      releaseFirst()
      await new Promise<void>((done) => { server.close(() => done()) })
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('P1-2：子会话熔断后孙任务结算与消息均不得自动唤醒，仅主会话显式投递可恢复并清空旧熔断态', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-m1b-p12-'))
    const persistence = new SubagentPersistence(root)
    const parentId = 'parent-p12'
    const started: Array<{ spec: ChildRunSpec; sink: (event: ChildEvent) => void; resolve: (value: Awaited<ChildRun['done']>) => void }> = []
    const service = new SubagentService({
      persistence,
      registry: {
        getConfig: () => ({ disabled: [], defaultBackground: true, limits: { maxDepth: 2, maxRunningPerSession: 4, maxTurns: 10, maxDurationMinutes: 30 } }),
        snapshot: () => ({ agents: [{ name: 'general', description: 'd', source: 'builtin', origin: 'cogent', systemPrompt: 's', planOnly: false, injectAgentsMd: false, unsupportedFields: [], diagnostics: [], readonly: true }], errors: [] })
      } as never,
      ports: {
        notify: vi.fn(),
        notifyActivity: vi.fn(),
        notifyStream: vi.fn(),
        parentState: () => 'active',
        parentBusy: () => true,
        parentRun: () => ({}),
        steerParent: vi.fn(() => Promise.resolve(true)),
        pendingInput: () => false,
        deliver: vi.fn<SubagentServicePorts['deliver']>(() => 'busy'),
        noteUsage: vi.fn(),
        startChild: (spec, sink) => new Promise<ChildRun>((resolveRun) => {
          let resolveDone!: (value: Awaited<ChildRun['done']>) => void
          const done = new Promise<Awaited<ChildRun['done']>>((r) => { resolveDone = r })
          started.push({ spec, sink, resolve: resolveDone })
          resolveRun({ childId: spec.childId, transcriptFile: undefined, steer: () => Promise.resolve(false), abort: () => Promise.resolve(), done })
        }),
        changes: { begin: vi.fn(), finishEmpty: () => true, finalize: vi.fn(() => Promise.resolve()) },
        workspaceOf: () => ({ cwd: root, roots: [root] }),
        readChildMessages: () => [],
        noteStarted: vi.fn(),
        noteSettled: vi.fn()
      }
    })
    const mainCaller = {
      parentSessionId: parentId,
      selfName: 'main',
      depth: 0,
      definitions: [{ name: 'general', description: 'd', source: 'builtin' as const, origin: 'cogent' as const, systemPrompt: 's', planOnly: false, injectAgentsMd: false, unsupportedFields: [], diagnostics: [], readonly: true }]
    }
    // 启动子会话 A
    await service.launch(mainCaller, { name: 'child-a', subagent_type: 'general', description: 'A', prompt: 'run A', background: true }, undefined, 'call-a')
    await vi.waitFor(() => expect(started).toHaveLength(1))
    const aSpec = started[0].spec
    // A 启动后台孙任务 B
    const childACaller = { parentSessionId: parentId, selfName: 'child-a', depth: 1, childId: aSpec.childId, definitions: mainCaller.definitions }
    await service.launch(childACaller, { name: 'grand-b', subagent_type: 'general', description: 'B', prompt: 'run B', background: true }, undefined, 'call-b')
    await vi.waitFor(() => expect(started).toHaveLength(2))

    // A 触发压缩硬熔断
    const fuseMsg = '自动压缩后连续 3 次迅速填满，已停止。可能是某个文件或输出太大，建议分段读取或新开会话。'
    started[0].sink({ type: 'settled', aborted: false, error: fuseMsg, guardrailReason: 'compaction_rapid_refill' })
    started[0].resolve({ aborted: false, error: fuseMsg, guardrailReason: 'compaction_rapid_refill', delivered: true, undelivered: [] })
    await vi.waitFor(() => expect(service.states(parentId).find((s) => s.name === 'child-a')?.status).toBe('failed'))
    expect(service.states(parentId).find((s) => s.name === 'child-a')).toMatchObject({
      guardrailReason: 'compaction_rapid_refill',
      lastError: fuseMsg
    })

    // B 先上报 187 tokens 用量，再向已熔断的 A 发消息并完成结算：A 绝不能被自动唤醒
    const bCaller = { parentSessionId: parentId, selfName: 'grand-b', depth: 2, childId: started[1].spec.childId, definitions: mainCaller.definitions }
    const msgReceipt = service.send(bCaller, { to: 'child-a', message: '孙任务进度' }, 'call-msg')
    expect(msgReceipt.isError).not.toBe(true)
    started[1].sink({
      type: 'turnEnd',
      text: 'grand-b done',
      toolCalls: 0,
      stopReason: 'stop',
      usage: { input: 150, output: 37, cacheRead: 0, cacheWrite: 0, totalTokens: 187 }
    })
    started[1].sink({ type: 'settled', aborted: false })
    started[1].resolve({ aborted: false, delivered: true, undelivered: [] })
    await vi.waitFor(() => expect(service.states(parentId).find((s) => s.name === 'grand-b')?.status).toBe('completed'))
    expect(started).toHaveLength(2)
    expect(service.states(parentId).find((s) => s.name === 'child-a')?.activations).toBe(1)

    // 持久化索引确认 B 的消息、结算与 187 tokens 用量均落在 A 的收件箱，且 guardrailDeferred 为 true
    const storedA = persistence.read(parentId)!.subagents.find((s) => s.name === 'child-a')!
    expect(storedA.guardrailDeferred).toBe(true)
    expect(storedA.inbox?.some((text) => text.includes('孙任务进度'))).toBe(true)
    expect(storedA.inbox?.some((text) => text.includes('grand-b'))).toBe(true)
    expect(storedA.inboxUsage?.totalTokens).toBe(187)

    // 主会话显式 send_message 才恢复 A、清空旧熔断标记并消费 inboxUsage（不丢不重）
    service.send(mainCaller, { to: 'child-a', message: '继续' }, 'call-resume')
    await vi.waitFor(() => expect(started).toHaveLength(3))
    expect(started[2].spec.prompt).toContain('孙任务进度')
    expect(started[2].spec.prompt).toContain('继续')
    const afterResume = service.states(parentId).find((s) => s.name === 'child-a')!
    expect(afterResume.guardrailReason).toBeUndefined()
    expect(afterResume.lastError).toBeUndefined()
    expect(persistence.read(parentId)!.subagents.find((s) => s.name === 'child-a')?.inboxUsage).toBeUndefined()
    started[2].sink({
      type: 'turnEnd',
      text: 'child-a done',
      toolCalls: 0,
      stopReason: 'stop',
      usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 100 }
    })
    started[2].sink({ type: 'settled', aborted: false })
    started[2].resolve({ aborted: false, delivered: true, undelivered: [] })
    await vi.waitFor(() => expect(service.states(parentId).find((s) => s.name === 'child-a')?.status).toBe('completed'))
    const parentQueue = persistence.read(parentId)?.pendingQueue ?? []
    const resumedSettlement = parentQueue.findLast((item) => item.names.includes('child-a'))
    expect(resumedSettlement?.usage?.totalTokens).toBe(287)
    rmSync(root, { recursive: true, force: true })
  })

  it('P2-2：熔断暂缓态与待送达队列在 Host 重启后不丢失、不提前唤醒，下次用户主动输入按序送达并清理磁盘', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-m1b-p22-'))
    const parentId = 'parent-p22'
    const makeService = (deliverMock: ReturnType<typeof vi.fn<SubagentServicePorts['deliver']>>) => {
      const started: Array<{ spec: ChildRunSpec; sink: (event: ChildEvent) => void; resolve: (value: Awaited<ChildRun['done']>) => void }> = []
      const service = new SubagentService({
        persistence: new SubagentPersistence(root),
        registry: {
          getConfig: () => ({ disabled: [], defaultBackground: true, limits: { maxDepth: 1, maxRunningPerSession: 4, maxTurns: 10, maxDurationMinutes: 30 } }),
          snapshot: () => ({ agents: [{ name: 'general', description: 'd', source: 'builtin', origin: 'cogent', systemPrompt: 's', planOnly: false, injectAgentsMd: false, unsupportedFields: [], diagnostics: [], readonly: true }], errors: [] })
        } as never,
        ports: {
          notify: vi.fn(),
          notifyActivity: vi.fn(),
          notifyStream: vi.fn(),
          parentState: () => 'active',
          parentBusy: () => false,
          parentRun: () => ({}),
          steerParent: vi.fn(() => Promise.resolve(true)),
          pendingInput: () => false,
          deliver: deliverMock,
          noteUsage: vi.fn(),
          startChild: (spec, sink) => new Promise<ChildRun>((resolveRun) => {
            let resolveDone!: (value: Awaited<ChildRun['done']>) => void
            const done = new Promise<Awaited<ChildRun['done']>>((r) => { resolveDone = r })
            started.push({ spec, sink, resolve: resolveDone })
            resolveRun({ childId: spec.childId, transcriptFile: undefined, steer: () => Promise.resolve(false), abort: () => Promise.resolve(), done })
          }),
          changes: { begin: vi.fn(), finishEmpty: () => true, finalize: vi.fn(() => Promise.resolve()) },
          workspaceOf: () => ({ cwd: root, roots: [root] }),
          readChildMessages: () => [],
          noteStarted: vi.fn(),
          noteSettled: vi.fn()
        }
      })
      return { service, started }
    }

    const deliver1 = vi.fn<SubagentServicePorts['deliver']>(() => 'started')
    const first = makeService(deliver1)
    const caller = {
      parentSessionId: parentId,
      selfName: 'main',
      depth: 0,
      definitions: [{ name: 'general', description: 'd', source: 'builtin' as const, origin: 'cogent' as const, systemPrompt: 's', planOnly: false, injectAgentsMd: false, unsupportedFields: [], diagnostics: [], readonly: true }]
    }
    await first.service.launch(caller, { name: 'bg-1', subagent_type: 'general', description: 'bg', prompt: 'run bg', background: true }, undefined, 'call-bg')
    await vi.waitFor(() => expect(first.started).toHaveLength(1))
    // 父会话熔断 -> 暂缓并落盘
    first.service.deferParentDelivery(parentId)
    // 后台子任务完成 -> 进持久化队列，不得唤醒父会话
    first.started[0].sink({ type: 'settled', aborted: false })
    first.started[0].resolve({ aborted: false, delivered: true, undelivered: [] })
    await vi.waitFor(() => expect(first.service.states(parentId).find((s) => s.name === 'bg-1')?.status).toBe('completed'))
    expect(deliver1).not.toHaveBeenCalled()
    first.service.requeueHostMessage(parentId, '进度消息-先于结算', ['bg-1'], undefined)
    // P1 回归：暂缓期间继续新建子任务，不得覆盖已持久化的 deferred 与 pendingQueue
    await first.service.launch(caller, { name: 'bg-2', subagent_type: 'general', description: 'bg2', prompt: 'run bg2', background: true }, undefined, 'call-bg-2')
    await vi.waitFor(() => expect(first.started).toHaveLength(2))
    const onDisk = new SubagentPersistence(root).read(parentId)!
    expect(onDisk.deferred).toBe(true)
    expect(onDisk.pendingQueue?.map((item) => item.text)).toHaveLength(2)

    // 模拟 Host 重启：全新 SubagentService 实例从盘恢复
    const deliver2 = vi.fn<SubagentServicePorts['deliver']>(() => 'started')
    const second = makeService(deliver2)
    second.service.reconcile()
    // 未收到用户主动输入前，即使再触发 onParentRunEnded 也绝不唤醒
    second.service.onParentRunEnded(parentId)
    expect(deliver2).not.toHaveBeenCalled()

    // 用户主动输入：先解除暂缓，再 takeHostPrefix 带走 bg-2 失联说明与按原始顺序保留的两条通知并清理磁盘
    second.service.resumeParentDelivery(parentId)
    const prefix = second.service.takeHostPrefix(parentId)
    expect(prefix).toHaveLength(3)
    expect(prefix[0].text).toContain('bg-2')
    expect(prefix[1].text).toBe('进度消息-先于结算')
    expect(prefix[2].text).toContain('bg-1')
    const afterTake = new SubagentPersistence(root).read(parentId)!
    expect(afterTake.deferred).toBeUndefined()
    expect(afterTake.pendingQueue).toBeUndefined()
    rmSync(root, { recursive: true, force: true })
  })
})
