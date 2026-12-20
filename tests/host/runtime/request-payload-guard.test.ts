/** 最终载荷只校验一次；可变载荷、模型变化和未知外层变换不得沿用旧结果。 */
import { describe, expect, it } from 'vitest'
import { Agent } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type Model, type SimpleStreamOptions } from '@earendil-works/pi-ai'
import { SessionManager, SettingsManager, type AgentSession } from '@earendil-works/pi-coding-agent'
import type { SubagentOrigin } from '../../../src/protocol'
import type { SessionInspector } from '../../../src/host/runtime/inspector'
import type { Session } from '../../../src/host/runtime/session/state'
import { SessionEventProjector } from '../../../src/host/runtime/session/event-projector'
import { installRequestMediaSeat, type RequestMediaStreamOwner } from '../../../src/host/runtime/attachments/request-media-seat'

type PayloadHook = NonNullable<SimpleStreamOptions['onPayload']>
const model: Model<Api> = { id: 'mock', name: 'mock', api: 'openai-completions', provider: 'mock', baseUrl: 'https://example.invalid',
  reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000,
  inputLimits: { maxRequestBytes: 1024 } }
const origin: SubagentOrigin = { kind: 'subagent', name: 'child', type: 'reviewer', childSessionId: 'child', parentSessionId: 'parent', parentCallId: 'call', activationSeq: 1 }

function attachInspector(agent: Agent, scope: 'main' | 'child', observed: unknown[]): void {
  const inspector = {
    apiRequest: (payload: unknown) => { observed.push(payload) },
    subagentApiRequest: (_origin: SubagentOrigin, payload: unknown) => { observed.push(payload) }
  } as unknown as SessionInspector
  const projector = new SessionEventProjector({ ensureInspector: () => inspector, streaming: new Map() } as unknown as ConstructorParameters<typeof SessionEventProjector>[0])
  if (scope === 'main') projector.attachInspector(agent, { summary: { id: 'parent' } } as Session)
  else projector.attachSubagentInspector(agent, {} as Session, origin)
}

function countedPayload() {
  let serializations = 0
  const payload = { messages: [], body: 'small', toJSON() { serializations++; return { messages: this.messages, body: this.body } } }
  return { payload, serializations: () => serializations }
}

async function request(attach: (agent: Agent) => void, invoke: (callback: PayloadHook, target: Model<Api>) => Promise<void>) {
  const manager = SessionManager.inMemory()
  let sent = 0
  const runtime: RequestMediaStreamOwner = {
    streamSimple: async (target, _context, options) => {
      await invoke(options!.onPayload!, target)
      sent++
      const stream = createAssistantMessageEventStream()
      const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'done' }], api: target.api, provider: target.provider, model: target.id,
        timestamp: Date.now(), stopReason: 'stop' as const,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
      stream.push({ type: 'done', reason: 'stop', message })
      return stream
    }
  }
  const agent = new Agent({ sessionId: manager.getSessionId(), initialState: { model }, streamFn: (target, context, options) => runtime.streamSimple(target, context, options) })
  agent.subscribe(event => {
    if (event.type === 'message_end' && (event.message.role === 'user' || event.message.role === 'assistant')) manager.appendMessage(event.message)
  })
  attach(agent)
  const session = { agent, settingsManager: SettingsManager.inMemory(), dispose: () => {} } as unknown as AgentSession
  installRequestMediaSeat(session, manager, {}, runtime)
  try {
    await agent.prompt('hello')
    return { sent, error: agent.state.errorMessage }
  } finally { session.dispose() }
}

describe('最终请求额度校验接线', () => {
  it.each(['main', 'child'] as const)('%s会话等待异步扩展后只序列化校验一次，再记录有效载荷', async scope => {
    const effective = countedPayload(), observed: unknown[] = []
    const result = await request(agent => {
      agent.onPayload = async () => { await Promise.resolve(); return effective.payload }
      attachInspector(agent, scope, observed)
    }, async (callback, target) => {
      expect(await callback({ original: true }, target)).toBe(effective.payload)
    })
    expect(result.sent).toBe(1)
    expect(effective.serializations()).toBe(1)
    expect(observed).toEqual([effective.payload])
  })

  it.each(['main', 'child'] as const)('%s无媒体座的辅助回调仍校验最终变换，超额/前驱失败不记录请求', async scope => {
    const agent = new Agent({ streamFn: () => { throw new Error('unexpected stream') } }), observed: unknown[] = []
    let failTransform = false
    const effective = countedPayload()
    agent.onPayload = async () => {
      await Promise.resolve()
      if (failTransform) throw new Error('extension failed')
      return effective.payload
    }
    attachInspector(agent, scope, observed)
    await agent.onPayload({}, model)
    expect(observed).toHaveLength(1)
    effective.payload.body = 'x'.repeat(2048)
    await expect(agent.onPayload({}, model)).rejects.toThrow('请求体')
    expect(observed).toHaveLength(1)
    expect(effective.serializations()).toBe(2)
    failTransform = true
    await expect(agent.onPayload({}, model)).rejects.toThrow('extension failed')
    expect(observed).toHaveLength(1)
    expect(effective.serializations()).toBe(2)
  })

  it('独立SDK未挂inspector时由媒体座拒绝超额载荷', async () => {
    const effective = countedPayload()
    effective.payload.body = 'x'.repeat(2048)
    const result = await request(() => {}, async (callback, target) => { await callback(effective.payload, target) })
    expect(result.sent).toBe(0)
    expect(result.error).toContain('请求体')
    expect(effective.serializations()).toBe(1)
  })

  it('未知外层回调在inspector之后再次改写时，媒体座不得继承前驱的校验身份', async () => {
    const observed: unknown[] = []
    const result = await request(agent => {
      attachInspector(agent, 'main', observed)
      const previous = agent.onPayload!
      agent.onPayload = async (payload, target) => {
        await previous(payload, target)
        return { messages: [], body: 'x'.repeat(2048) }
      }
    }, async (callback, target) => { await callback({ messages: [] }, target) })
    expect(result.sent).toBe(0)
    expect(result.error).toContain('请求体')
  })

  it.each(['payload', 'model'] as const)('同一供应商流复用对象，%s变化后仍重新校验并拒发', async change => {
    const effective = countedPayload(), observed: unknown[] = []
    const result = await request(agent => { attachInspector(agent, 'main', observed) }, async (callback, target) => {
      await callback(effective.payload, target)
      if (change === 'payload') effective.payload.body = 'x'.repeat(2048)
      const nextModel = change === 'model' ? { ...target, inputLimits: { maxRequestBytes: 1 } } : target
      await callback(effective.payload, nextModel)
    })
    expect(result.sent).toBe(0)
    expect(result.error).toContain('请求体')
    expect(effective.serializations()).toBe(2)
    expect(observed).toHaveLength(1)
  })
})
