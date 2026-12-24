/** 历史请求快照：叶子落在该请求条目本身，投影含这次回复，已用与回复都取自这一条。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent'
import { piSessionDir } from '../../../src/host/kernel/transcript'
import { loadContextSnapshot } from '../../../src/host/runtime/context/snapshot'
import type { Session } from '../../../src/host/runtime/session/state'

const cwd = 'D:/ctx-snapshot'
const usage = (input: number, output: number) => ({
  input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
})
const user = (text: string): UserMessage => ({ role: 'user', content: text, timestamp: 1 })
const assistant = (text: string, input: number, output: number): AssistantMessage => ({
  role: 'assistant', content: [{ type: 'text', text }], api: 'openai', provider: 'demo', model: 'm',
  usage: usage(input, output), stopReason: 'stop', timestamp: 2
})

/** 只搭快照用到的 pi 面：会话树 + agent.state；没有 model，窗口回落为 null。 */
function sessionOf(tree: PiSessionManager, messages: AgentMessage[] = []): Session {
  return {
    pi: { sessionManager: tree, agent: { state: { messages, tools: [] } } },
    summary: { id: 'ctx-snapshot', title: '快照' }
  } as unknown as Session
}

const load = (session: Session, at?: string) =>
  loadContextSnapshot({ session, cwd, hostRoot: cwd, ...(at !== undefined ? { at } : {}), systemPromptOf: () => '', toolDeclarations: () => [] })

const replyContent = (snapshot: ReturnType<typeof load>) => (snapshot.reply?.role === 'assistant' ? snapshot.reply.content : null)

describe('loadContextSnapshot', () => {
  it('实际模型改变后，旧模型实报不能当成新配置的精确占用', () => {
    const messages = [user('问题'), assistant('原模型回答', 10000, 100)]
    const session = sessionOf(PiSessionManager.inMemory(cwd), messages)
    Object.defineProperty(session.pi!, 'model', { value: { provider: 'other', id: 'next', contextWindow: 1000000 } })
    const snapshot = load(session)
    expect(snapshot.model).toEqual({ provider: 'other', id: 'next' })
    expect(snapshot.counted).toBe(false)
    expect(snapshot.approximate).toBe(true)
    expect(snapshot.tokens).not.toBe(10100)
  })

  it('历史请求仍使用当时模型和窗口，不被活内核当前模型替换', () => {
    const tree = PiSessionManager.inMemory(cwd)
    tree.appendMessage(user('问题'))
    const at = tree.appendMessage(assistant('历史回答', 100, 10))
    const session = sessionOf(tree)
    Object.defineProperty(session.pi!, 'model', { value: { provider: 'other', id: 'next', contextWindow: 1000000 } })
    const snapshot = loadContextSnapshot({ session, cwd, hostRoot: cwd, at, systemPromptOf: () => '', toolDeclarations: () => [],
      windowOf: model => model.id === 'm' ? 200000 : null })
    expect(snapshot.model).toEqual({ provider: 'demo', id: 'm' })
    expect(snapshot.window).toBe(200000)
    expect(snapshot.counted).toBe(true)
  })
  it('重启后的惰性会话按配置模型回查窗口，网关 responseModel 不当作目录身份', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-ctx-snapshot-'))
    try {
      const id = 'lazy-gateway'
      const tree = PiSessionManager.create(root, piSessionDir(root, join(root, 'pi')), { id })
      tree.appendMessage(user('问题'))
      tree.appendMessage({
        ...assistant('回答', 120, 20),
        provider: 'custom/p-96fafd6a',
        model: 'auto/deepseek-v4.1-flash',
        responseModel: 'group/auto-deepseek-v4-1-flash'
      })
      const lazy = { summary: { id, title: '快照' } } as unknown as Session
      const snapshot = loadContextSnapshot({
        session: lazy, cwd: root, hostRoot: root, systemPromptOf: () => '', toolDeclarations: () => [],
        windowOf: model => model.provider === 'custom/p-96fafd6a' && model.id === 'auto/deepseek-v4.1-flash' ? 1000000 : null
      })
      expect(snapshot.model).toEqual({ provider: 'custom/p-96fafd6a', id: 'auto/deepseek-v4.1-flash' })
      expect(snapshot.window).toBe(1000000)
      expect(snapshot.counted).toBe(true)
      expect(snapshot.tokens).toBe(140)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('当前上下文：消息取活投影，已用是末条实报，不带请求回复', () => {
    const tree = PiSessionManager.inMemory(cwd)
    tree.appendMessage(user('问一'))
    tree.appendMessage(assistant('答一', 100, 10))
    const messages: AgentMessage[] = [user('问一'), assistant('答二', 300, 30)]
    const snapshot = load(sessionOf(tree, messages))
    expect(snapshot.detail).toBe('live')
    expect(snapshot.messages).toBe(messages)
    expect(snapshot.tokens).toBe(330)
    expect(snapshot.reply).toBeUndefined()
  })

  it('回放第 2 次请求：投影含这次回复，已用与回复都是这一条的', () => {
    const tree = PiSessionManager.inMemory(cwd)
    tree.appendMessage(user('问一'))
    tree.appendMessage(assistant('答一', 100, 10))
    tree.appendMessage(user('问二'))
    const at = tree.appendMessage(assistant('答二', 200, 20))
    const snapshot = load(sessionOf(tree), at)
    expect(snapshot.detail).toBe('replayed')
    expect(snapshot.at).toBe(at)
    expect(snapshot.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    // 与走势点同值：该次请求 input + output，不是上一次请求的 110
    expect(snapshot.tokens).toBe(220)
    expect(replyContent(snapshot)).toEqual([{ type: 'text', text: '答二' }])
  })

  it('回放第一次请求：前面没有更早的回复时，回复仍是这次自己的', () => {
    const tree = PiSessionManager.inMemory(cwd)
    tree.appendMessage(user('问一'))
    const at = tree.appendMessage(assistant('答一', 100, 10))
    const snapshot = load(sessionOf(tree), at)
    expect(replyContent(snapshot)).toEqual([{ type: 'text', text: '答一' }])
    expect(snapshot.tokens).toBe(110)
  })
})
