import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineEvent, RetryState } from '@/env.d'
import { bindEngineEvents } from '@/stores/chat/events'
import { emptyBucket, useChatStore } from '@/stores/chat/store'

let listener: ((event: EngineEvent) => void) | undefined
const engineRequest = vi.fn()

vi.mock('@/lib/engine-events', () => ({
  onEngineEvent: (cb: (event: EngineEvent) => void) => {
    listener = cb
    return () => { listener = undefined }
  }
}))

describe('M0a 与工具配对 store 回归', () => {
  beforeEach(() => {
    engineRequest.mockReset()
    ;(window as unknown as { cogent: { engineRequest: typeof engineRequest } }).cogent = { engineRequest }
    useChatStore.setState({ sessions: [], activeSessionId: null, bySession: {}, loadError: null, creationError: null })
  })

  it('重载时恢复手动压缩状态与重试信息，且 abort 可发出 agent.abort；completed 清停止态', async () => {
    const compactionRetry: RetryState = {
      sessionId: 's1',
      itemId: 'retry:cmp-1:r1',
      operationId: 'cmp-1',
      requestId: 'r1',
      revision: 1,
      scope: 'compaction',
      reason: 'manual',
      retryIndex: 1,
      maxRetries: 2,
      retryDelayMs: 2000,
      category: 'server_error',
      status: 'waiting',
      canRetryNow: false,
      updatedAt: 100
    }
    engineRequest.mockImplementation((method: string) => {
      if (method === 'session.messages') {
        return Promise.resolve({
          messages: [],
          runtime: { running: false, compacting: true, retries: [compactionRetry] }
        })
      }
      if (method === 'agent.abort') return Promise.resolve({ aborted: true })
      return Promise.resolve([])
    })

    const unbind = bindEngineEvents()
    try {
      useChatStore.setState({ activeSessionId: 's1', bySession: { s1: emptyBucket() } })
      await useChatStore.getState().hydrateSession('s1', 0, true)

      const hydrated = useChatStore.getState().bySession.s1!.runtime
      expect(hydrated.compacting).toBe(true)
      expect(hydrated.compactionRetry?.operationId).toBe('cmp-1')

      await useChatStore.getState().abort()
      expect(engineRequest).toHaveBeenCalledWith('agent.abort', { sessionId: 's1' })
      expect(useChatStore.getState().bySession.s1!.runtime.stopping).toBe(true)

      listener?.({ method: 'compaction.completed', params: { sessionId: 's1', reason: 'manual', error: '压缩已中止' } })
      const settled = useChatStore.getState().bySession.s1!.runtime
      expect(settled.compacting).toBe(false)
      expect(settled.compactionRetry).toBeUndefined()
      expect(settled.stopping).toBe(false)
    } finally {
      unbind()
    }
  })

  it('两个完整回合复用同一 toolCallId 时保留各自文件引用，且 recovered 后旧 waiting 不复活', () => {
    const unbind = bindEngineEvents()
    try {
      listener?.({ method: 'run.started', params: { sessionId: 's2', runId: 'r1', turnId: 't1', input: { text: 'read 1', timestamp: 1 } } })
      listener?.({ method: 'tool.started', params: { sessionId: 's2', callId: 'dup', name: 'read', kind: 'read', summary: 'read("first.txt")' } })
      listener?.({ method: 'tool.completed', params: { sessionId: 's2', callId: 'dup', isError: false, summary: 'first', fileRefs: [{ path: '/ws/first.txt' }] } })
      listener?.({ method: 'run.completed', params: { sessionId: 's2', runId: 'r1', turnId: 't1', messages: [{ id: 'a1', role: 'assistant', content: 'done 1', timestamp: 2, toolCalls: [{ callId: 'dup', name: 'read', kind: 'read', summary: 'read("first.txt")', status: 'ok', resultSummary: 'first', fileRefs: [{ path: '/ws/first.txt' }] }] }] } })

      listener?.({ method: 'run.started', params: { sessionId: 's2', runId: 'r2', turnId: 't2', input: { text: 'read 2', timestamp: 3 } } })
      listener?.({ method: 'tool.started', params: { sessionId: 's2', callId: 'dup', name: 'read', kind: 'read', summary: 'read("second.txt")' } })
      listener?.({ method: 'tool.completed', params: { sessionId: 's2', callId: 'dup', isError: false, summary: 'second', fileRefs: [{ path: '/ws/second.txt' }] } })
      listener?.({ method: 'run.completed', params: { sessionId: 's2', runId: 'r2', turnId: 't2', messages: [{ id: 'a2', role: 'assistant', content: 'done 2', timestamp: 4, toolCalls: [{ callId: 'dup', name: 'read', kind: 'read', summary: 'read("second.txt")', status: 'ok', resultSummary: 'second', fileRefs: [{ path: '/ws/second.txt' }] }] }] } })

      const tools = useChatStore.getState().bySession.s2!.messages.filter((item) => item.type === 'tool')
      expect(tools).toHaveLength(2)
      expect(tools[0].fileRefs).toEqual([{ path: '/ws/first.txt' }])
      expect(tools[1].fileRefs).toEqual([{ path: '/ws/second.txt' }])

      // r2 已结束，迟到旧运行 waiting 即使未曾出现过也不得复活
      const staleR2: RetryState = {
        sessionId: 's2',
        itemId: 'retry:r2:late',
        operationId: 'r2',
        runId: 'r2',
        requestId: 'late',
        revision: 1,
        scope: 'dialogue',
        retryIndex: 1,
        maxRetries: 3,
        retryDelayMs: 1000,
        category: 'rate_limit',
        status: 'waiting',
        canRetryNow: false,
        updatedAt: 5
      }
      listener?.({ method: 'session.retry.changed', params: staleR2 })
      expect(useChatStore.getState().bySession.s2!.runtime.retry).toBeUndefined()

      // 新运行 r3 开始：先收到 r3 的 waiting → recovered，再收到 r3 旧 revision 和 r2 迟到事件，均不得覆盖
      listener?.({ method: 'run.started', params: { sessionId: 's2', runId: 'r3', turnId: 't3', input: { text: 'run 3', timestamp: 6 } } })
      const retryBase: RetryState = {
        sessionId: 's2',
        itemId: 'retry:r3:x',
        operationId: 'r3',
        runId: 'r3',
        requestId: 'x',
        revision: 2,
        scope: 'dialogue',
        retryIndex: 1,
        maxRetries: 3,
        retryDelayMs: 1000,
        category: 'rate_limit',
        status: 'waiting',
        canRetryNow: false,
        updatedAt: 7
      }
      listener?.({ method: 'session.retry.changed', params: retryBase })
      expect(useChatStore.getState().bySession.s2!.runtime.retry?.status).toBe('waiting')
      listener?.({ method: 'session.retry.changed', params: { ...staleR2, revision: 99 } })
      expect(useChatStore.getState().bySession.s2!.runtime.retry?.runId).toBe('r3')
      listener?.({ method: 'session.retry.changed', params: { ...retryBase, revision: 4, status: 'recovered', retryDelayMs: undefined } })
      expect(useChatStore.getState().bySession.s2!.runtime.retry).toBeUndefined()
      listener?.({ method: 'session.retry.changed', params: { ...retryBase, revision: 3, status: 'waiting' } })
      expect(useChatStore.getState().bySession.s2!.runtime.retry).toBeUndefined()
    } finally {
      unbind()
    }
  })
})
