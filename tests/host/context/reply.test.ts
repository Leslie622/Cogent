/** session.contextReply 的范围分派：指定轮 → 该轮；at → 所选请求；否则 → 当前上下文全部回复。 */
import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { buildContextView } from '../../../src/host/runtime/context/view'
import { SessionManager } from '../../../src/host/runtime/session/manager'

const user = (text: string) => ({ role: 'user', content: text, timestamp: 1 }) as unknown as AgentMessage
const assistant = (text: string) =>
  ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai', provider: 'demo', model: 'm', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: 'stop', timestamp: 1 }) as unknown as AgentMessage

const messages: AgentMessage[] = [user('问一'), assistant('答一'), user('问二'), assistant('答二')]

/** contextReply 只用到 this.contextView；不为此装配整棵会话管理器。 */
const contextReply = (at?: string, turn?: number) =>
  SessionManager.prototype.contextReply.call({ contextView: () => ({ view: buildContextView({ messages, targetTokens: 40, replyMessage: messages[3] }) }) } as unknown as SessionManager, 's', at, turn)

describe('SessionManager.contextReply', () => {
  it('缺省取全部回复：每轮一组，组区间首尾相接', () => {
    const result = contextReply()
    expect(result.pieces.map((piece) => piece.text)).toEqual(['答一', '答二'])
    expect(result.groups.map((group) => [group.turn, group.prompt, group.tokens, group.from, group.to])).toEqual([
      [1, '问一', result.pieces[0].tokens, 0, 1],
      [2, '问二', result.pieces[1].tokens, 1, 2]
    ])
    expect(result.tokens).toBe(result.pieces.reduce((sum, piece) => sum + piece.tokens, 0))
  })

  it('指定轮只回这一轮；at 只回所选请求自己的回复', () => {
    expect(contextReply(undefined, 1).pieces.map((piece) => piece.text)).toEqual(['答一'])
    expect(contextReply('req-2').pieces.map((piece) => piece.text)).toEqual(['答二'])
    expect(contextReply('req-2').groups.map((group) => group.turn)).toEqual([2])
    // 轮范围优先于请求范围：回放里展开某一轮时仍是该轮
    expect(contextReply('req-2', 1).pieces.map((piece) => piece.text)).toEqual(['答一'])
  })

  it('这一轮没有正文时回空组，由界面写明原因', () => {
    const onlyCall = [user('问'), { ...assistant(''), content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }] as unknown as AgentMessage[]
    const result = SessionManager.prototype.contextReply.call(
      { contextView: () => ({ view: buildContextView({ messages: onlyCall, targetTokens: 10 }) }) } as unknown as SessionManager, 's', undefined, 1
    )
    expect(result).toEqual({ tokens: 0, pieces: [], groups: [{ turn: 1, name: '第 1 轮', prompt: '问', tokens: 0, from: 0, to: 0 }] })
  })
})
