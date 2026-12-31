/** 验证实时事件 completeTool 与历史回查 flattenSegments 同形透传 webResult。 */
import { afterEach, describe, expect, it } from 'vitest'
import { bindEngineEvents } from '@/stores/chat/events'
import { appendToolStart, completeTool, flattenSegments } from '@/stores/chat/flatten'
import { useEngineStore } from '@/stores/engine'
import type { ChatMessage, EngineEvent } from '@/env.d'
import type { WebToolResult } from '../../../src/protocol'

const originalCogent = window.cogent
afterEach(() => {
  window.cogent = originalCogent
  useEngineStore.setState({ defaultPermissionMode: 'ask', nativeWebEnabled: true })
})

describe('webResult 投影一致性', () => {
  const webResult: WebToolResult = {
    kind: 'fetch',
    provider: 'local-http',
    target: 'http://wiki/guide',
    status: 'partial',
    httpStatus: 200,
    scope: 'private',
    inlineTruncated: true,
    spilled: true,
    sources: [{ url: 'http://wiki/guide', title: '内网指南' }]
  }

  it('实时流式 completeTool 保留 webResult', () => {
    const started = appendToolStart([], {
      callId: 'c1',
      name: 'web_fetch',
      kind: 'read',
      summary: 'web_fetch(http://wiki/guide)'
    })
    const completed = completeTool(started, {
      callId: 'c1',
      isError: false,
      summary: '已读取网页',
      webResult
    })
    expect(completed[0]).toMatchObject({ type: 'tool', id: 'c1', status: 'ok', webResult })
  })

  it('历史回查 flattenSegments 保留 webResult', () => {
    const segments: ChatMessage[] = [{
      id: 'a-0',
      role: 'assistant',
      content: '',
      timestamp: 1,
      toolCalls: [{
        callId: 'c1',
        name: 'web_fetch',
        kind: 'read',
        summary: 'web_fetch(http://wiki/guide)',
        status: 'ok',
        resultSummary: '已读取网页',
        webResult
      }]
    }]
    const flattened = flattenSegments(segments)
    expect(flattened[0]).toMatchObject({ type: 'tool', id: 'c1', status: 'ok', webResult })
  })

  it('session.defaultsChanged 广播同步 nativeWebEnabled 与 defaultPermissionMode', () => {
    let emit: ((event: EngineEvent) => void) | undefined
    window.cogent = {
      ...originalCogent,
      onEngineEvent: (listener: (event: EngineEvent) => void) => {
        emit = listener
        return () => { emit = undefined }
      }
    }
    const unbind = bindEngineEvents()
    try {
      emit?.({ method: 'session.defaultsChanged', params: { defaultPermissionMode: 'auto', nativeWebEnabled: false } })
      expect(useEngineStore.getState().defaultPermissionMode).toBe('auto')
      expect(useEngineStore.getState().nativeWebEnabled).toBe(false)

      emit?.({ method: 'session.defaultsChanged', params: { defaultPermissionMode: 'ask', nativeWebEnabled: true } })
      expect(useEngineStore.getState().defaultPermissionMode).toBe('ask')
      expect(useEngineStore.getState().nativeWebEnabled).toBe(true)

      emit?.({ method: 'session.defaultsChanged', params: { defaultPermissionMode: 'ask' } })
      expect(useEngineStore.getState().nativeWebEnabled).toBe(true)
    } finally {
      unbind()
    }
  })
})
