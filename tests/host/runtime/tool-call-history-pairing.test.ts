import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent'
import { piSessionDir, PI_AGENT_DIR_NAME, readPiTranscript } from '../../../src/host/kernel/transcript'
import { toChatMessages } from '../../../src/host/runtime/message-projection'

function zeroUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
}

describe('断流工具历史失真修复', () => {
  it('半截断流或停止且无工具结果时绝不显示 ok', () => {
    const projected = toChatMessages([
      { role: 'user', content: '读文件', timestamp: 1 },
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'test',
        model: 'm',
        usage: zeroUsage(),
        stopReason: 'error',
        content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.txt' } }],
        timestamp: 2
      },
      { role: 'user', content: '再试', timestamp: 3 },
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'test',
        model: 'm',
        usage: zeroUsage(),
        stopReason: 'aborted',
        content: [{ type: 'toolCall', id: 'call-2', name: 'read', arguments: { path: 'b.txt' } }],
        timestamp: 4
      }
    ])
    expect(projected[1].toolCalls?.[0]).toMatchObject({ callId: 'call-1', status: 'error', resultSummary: '未执行（回答中断）' })
    expect(projected[3].toolCalls?.[0]).toMatchObject({ callId: 'call-2', status: 'error', resultSummary: '未执行（已停止）' })
  })

  it('跨轮次复用同一 toolCallId 时不把第二次执行结果倒填到第一次未执行调用', () => {
    const projected = toChatMessages([
      { role: 'user', content: '读文件', timestamp: 1 },
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'test',
        model: 'm',
        usage: zeroUsage(),
        stopReason: 'error',
        content: [{ type: 'toolCall', id: 'dup-id', name: 'read', arguments: { path: 'first.txt' } }],
        timestamp: 2
      },
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'test',
        model: 'm',
        usage: zeroUsage(),
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'dup-id', name: 'read', arguments: { path: 'second.txt' } }],
        timestamp: 3
      },
      {
        role: 'toolResult',
        toolCallId: 'dup-id',
        toolName: 'read',
        content: [{ type: 'text', text: 'content-of-second' }],
        isError: false,
        timestamp: 4
      }
    ])
    expect(projected[1].toolCalls?.[0]).toMatchObject({ callId: 'dup-id', status: 'error', resultSummary: '未执行（回答中断）' })
    expect(projected[2].toolCalls?.[0]).toMatchObject({ callId: 'dup-id', status: 'ok', resultSummary: 'content-of-second' })
  })

  it('readPiTranscript 按所属 assistant 局部收集文件引用，跨轮次复用 toolCallId 不串文件', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-history-refs-'))
    try {
      const sessionDir = piSessionDir(root, join(root, PI_AGENT_DIR_NAME))
      const manager = PiSessionManager.create(root, sessionDir, { id: 'sess-dup-refs' })
      manager.appendMessage({ role: 'user', content: '连续读两个文件', timestamp: 1 })
      manager.appendMessage({
        role: 'assistant',
        api: 'openai-completions',
        provider: 'test',
        model: 'm',
        usage: zeroUsage(),
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'same-id', name: 'read', arguments: { path: 'first.txt' } }],
        timestamp: 2
      })
      manager.appendCustomEntry('cogent.file-refs.v1', { callId: 'same-id', refs: [{ path: join(root, 'first.txt') }] })
      manager.appendMessage({
        role: 'toolResult',
        toolCallId: 'same-id',
        toolName: 'read',
        content: [{ type: 'text', text: 'first body' }],
        isError: false,
        timestamp: 3
      })
      manager.appendMessage({
        role: 'assistant',
        api: 'openai-completions',
        provider: 'test',
        model: 'm',
        usage: zeroUsage(),
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'same-id', name: 'read', arguments: { path: 'second.txt' } }],
        timestamp: 4
      })
      manager.appendCustomEntry('cogent.file-refs.v1', { callId: 'same-id', refs: [{ path: join(root, 'second.txt') }] })
      manager.appendMessage({
        role: 'toolResult',
        toolCallId: 'same-id',
        toolName: 'read',
        content: [{ type: 'text', text: 'second body' }],
        isError: false,
        timestamp: 5
      })

      const history = readPiTranscript(root, root, 'sess-dup-refs')!
      const projected = toChatMessages(history)
      expect(projected[1].toolCalls?.[0].fileRefs).toEqual([{ path: join(root, 'first.txt') }])
      expect(projected[1].toolCalls?.[0].resultSummary).toBe('first body')
      expect(projected[2].toolCalls?.[0].fileRefs).toEqual([{ path: join(root, 'second.txt') }])
      expect(projected[2].toolCalls?.[0].resultSummary).toBe('second body')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
