/** 历史请求快照：叶子落在该请求条目本身，投影含这次回复，已用与回复都取自这一条。 */
import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent'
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
