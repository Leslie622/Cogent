/** 真实 Pi Agent 事件顺序：最终载荷证据与异步即时终审、失败及辅助回调隔离。 */
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Agent } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, normalizeContext, type Api, type Model, type SimpleStreamOptions } from '@earendil-works/pi-ai'
import { obj } from '@earendil-works/pi-schema'
import { SessionManager, SettingsManager, type AgentSession } from '@earendil-works/pi-coding-agent'
import { installRequestMediaSeat, type RequestMediaObservation, type RequestMediaStreamOwner } from '../../../src/host/runtime/attachments/request-media-seat'
import { guardAttachmentPayload } from '../../../src/host/runtime/attachments/request-limits'
import type { RequestMediaReceipt } from '../../../src/host/runtime/attachments/request-media-projection'

const data = Buffer.from('same rendered page').toString('base64')
const sha256 = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex')
const image = { type: 'image' as const, data, mimeType: 'image/png' }
const model: Model<Api> = { id: 'mock', name: 'mock', api: 'openai-completions', provider: 'mock', baseUrl: 'https://example.invalid',
  reasoning: false, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }
const receipt: RequestMediaReceipt = { receiptId: 'receipt', candidateId: 'candidate', callId: 'render', fileSha256: sha256, total: 2, pages: [1, 2],
  images: [{ page: 1, sha256 }, { page: 2, sha256 }] }

async function exercise(options: { removeOne?: boolean; failFirst?: boolean; omitHistory?: boolean; repeatPayload?: 'same' | 'changed'; abortFirst?: boolean; failSecondTransform?: boolean; failPayload?: boolean; cloneContext?: boolean; noReceipts?: boolean } = {}) {
  const manager = SessionManager.inMemory()
  manager.appendMessage({ role: 'toolResult', toolName: 'office_render', toolCallId: 'render', content: [image, image], isError: false, timestamp: 1 })
  const confirmations: string[][] = [], reviewSaw: boolean[] = [], callbacks: NonNullable<SimpleStreamOptions['onPayload']>[] = []
  const observations: RequestMediaObservation[] = []
  let delivered = false, requests = 0, currentReceipts = options.noReceipts ? [] : [receipt], payloadObserved = false
  let abortStreaming: (() => void) | undefined
  const streaming = new Promise<void>(resolve => { abortStreaming = resolve })
  const runtime: RequestMediaStreamOwner = {
    streamSimple: async (target, context, streamOptions) => {
      const turn = requests++
      // 旧SDK保温复制旧onPayload，故意在下一次对话请求已准备后重放；不得污染新的attempt。
      if (callbacks.length > 0) await callbacks[0]({ messages: [{ content: [] }] }, target)
      const images = context.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'image') : [])
      const payload = { messages: [{ content: images.map(() => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } })) }] }
      if (options.removeOne) payload.messages[0].content.pop()
      await streamOptions?.onPayload?.(payload, target)
      if (options.repeatPayload !== undefined) {
        const rebuilt = structuredClone(payload)
        if (options.repeatPayload === 'changed') rebuilt.messages[0].content.pop()
        await streamOptions?.onPayload?.(rebuilt, target)
      }
      if (streamOptions?.onPayload !== undefined) callbacks.push(streamOptions.onPayload)
      const stream = createAssistantMessageEventStream()
      if (options.abortFirst && turn === 0) {
        // 等真实 Agent.abort() 发出 signal，再返回 aborted；不是用 error 响应冒充取消。
        streamOptions?.signal?.addEventListener('abort', () => {
          const message = { role: 'assistant' as const, content: [], api: target.api, provider: target.provider, model: target.id,
            timestamp: Date.now(), stopReason: 'aborted' as const, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
          stream.push({ type: 'error', reason: 'aborted', error: message })
        }, { once: true })
        abortStreaming?.()
        return stream
      }
      const failed = (options.failFirst || options.failSecondTransform) && turn === 0
      const tool = turn === (options.failFirst || options.abortFirst || options.failSecondTransform ? 1 : 0)
      queueMicrotask(() => {
        const message = { role: 'assistant' as const, content: tool ? [{ type: 'toolCall' as const, id: 'review', name: 'office_review', arguments: {} }] : [{ type: 'text' as const, text: 'done' }],
          api: target.api, provider: target.provider, model: target.id, timestamp: Date.now(), stopReason: failed ? 'error' as const : tool ? 'toolUse' as const : 'stop' as const,
          usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
        if (failed) stream.push({ type: 'error', reason: 'error', error: message })
        else stream.push({ type: 'done', reason: tool ? 'toolUse' : 'stop', message })
      })
      return stream
    }
  }
  const agent = new Agent({
    sessionId: manager.getSessionId(),
    initialState: { model: options.omitHistory ? { ...model, inputLimits: { images: { maxPerRequest: 1 } } } : model,
      messages: manager.buildSessionProjection().messages,
      tools: [{ name: 'office_review', label: 'review', description: 'review', parameters: obj({}), execute: () => {
        reviewSaw.push(delivered)
        return Promise.resolve({ content: [{ type: 'text' as const, text: delivered ? 'pass' : 'rejected' }], details: {} })
      } }] },
    streamFn: (target, context, streamOptions) => runtime.streamSimple(target, context, streamOptions)
  })
  let transforms = 0
  if (options.cloneContext) agent.transformContext = messages => Promise.resolve(structuredClone(messages))
  if (options.failPayload) agent.onPayload = guardAttachmentPayload(async () => {
    await Promise.resolve()
    throw new Error('controlled payload failure')
  }, () => { payloadObserved = true })
  if (options.failSecondTransform) agent.transformContext = messages => {
    if (++transforms === 2) throw new Error('controlled transform failure')
    return Promise.resolve(messages)
  }
  // 真实 AgentSession 自己的 listener 同样在宿主listener之前持久化。
  agent.subscribe(event => {
    if (event.type === 'message_end' && (event.message.role === 'assistant' || event.message.role === 'user' || event.message.role === 'toolResult' || event.message.role === 'system')) manager.appendMessage(event.message)
  })
  const session = { agent, settingsManager: SettingsManager.inMemory(), dispose: () => {} } as unknown as AgentSession
  const originalAgentStream = agent.streamFunction
  installRequestMediaSeat(session, manager, {
    receipts: () => currentReceipts,
    projected: metrics => observations.push(metrics),
    confirm: async (ids, entryId) => {
      expect(manager.getEntry(entryId)?.type).toBe('message')
      await new Promise(resolve => setTimeout(resolve, 10))
      confirmations.push([...ids]); delivered = true; currentReceipts = []
      return []
    }
  }, runtime)
  expect(agent.streamFunction).toBe(originalAgentStream)
  const first = agent.prompt('review pages')
  if (options.abortFirst) {
    await streaming
    expect(confirmations).toEqual([])
    agent.abort()
    await first
    expect(confirmations).toEqual([])
    expect(agent.state.messages.findLast(message => message.role === 'assistant')).toMatchObject({ stopReason: 'aborted' })
    await agent.prompt('retry review after cancellation')
  } else await first
  if (options.failFirst) await agent.prompt('retry review')
  if (options.failSecondTransform) {
    expect(confirmations).toEqual([])
    expect(requests).toBe(1)
    await agent.prompt('transform fails before provider')
    expect(requests).toBe(1)
    expect(agent.state.errorMessage).toContain('controlled transform failure')
    // 失败阶段之后异步到达的旧payload回调不能复活凭据；下一次请求同样会重放此闭包。
    await callbacks[0]({ messages: [{ content: [] }] }, model)
    expect(confirmations).toEqual([])
    await agent.prompt('retry review after transform failure')
  }
  session.dispose()
  return { confirmations, reviewSaw, manager, requests, observations, payloadObserved, error: agent.state.errorMessage }
}

describe('请求媒体接线与真实Pi生命周期', () => {
  it('无待确认回执时，真实Agent连续请求经过上下文克隆仍只解码一次历史图片', async () => {
    const decode = vi.spyOn(Buffer, 'from')
    try {
      const result = await exercise({ cloneContext: true, noReceipts: true })
      expect(result.requests).toBe(2)
      const calls = decode.mock.calls as unknown as Array<[unknown, unknown]>
      expect(calls.filter(([value, encoding]) => value === data && encoding === 'base64')).toHaveLength(1)
      expect(result.observations).toHaveLength(2)
      for (const observation of result.observations) {
        expect(observation.finalPayloadImages).toBe(2)
        expect(observation.finalPayloadMatchesProjection).toBeUndefined()
      }
    } finally { decode.mockRestore() }
  })

  it('受信任回调的前驱扩展抛错时，不观察载荷、不确认候选回执或执行终审', async () => {
    const result = await exercise({ failPayload: true })
    expect(result.error).toContain('controlled payload failure')
    expect(result.payloadObserved).toBe(false)
    expect(result.confirmations).toEqual([])
    expect(result.reviewSaw).toEqual([])
  })
  it('异步确认完成后再执行同回复终审，无多余模型轮', async () => {
    const result = await exercise()
    expect(result.confirmations).toEqual([['receipt']])
    expect(result.reviewSaw).toEqual([true])
    expect(result.requests).toBe(2) // review tool call + final reply；没有失败补偿请求。
    expect(result.observations[0]).toMatchObject({ requestSentImages: 2, finalPayloadImages: 2, finalPayloadMatchesProjection: true })
  })
  it('相同页只删一份时不得借另一份确认全部回执', async () => {
    const result = await exercise({ removeOne: true })
    expect(result.confirmations).toEqual([])
    expect(result.reviewSaw).toEqual([false])
    expect(result.observations[0]).toMatchObject({ requestSentImages: 2, finalPayloadImages: 1, finalPayloadMatchesProjection: false, verifiedReceiptIds: [] })
  })
  it('同一供应商stream重建payload后仍须复核，不能沿用被拒载荷证明', async () => {
    expect((await exercise({ repeatPayload: 'changed' })).reviewSaw).toEqual([false])
    expect((await exercise({ repeatPayload: 'same' })).reviewSaw).toEqual([true])
  })
  it('失败清理后新请求可确认，旧保温闭包不能覆盖新请求证据', async () => {
    const result = await exercise({ failFirst: true })
    expect(result.confirmations).toEqual([['receipt']])
    expect(result.reviewSaw).toEqual([true])
  })
  it('真实Agent.abort后不确认已准备载荷，旧回调隔离且新请求可以即时终审', async () => {
    const result = await exercise({ abortFirst: true })
    expect(result.confirmations).toEqual([['receipt']])
    expect(result.reviewSaw).toEqual([true])
    expect(result.requests).toBe(3)
  })
  it('transform抛错没有请求/送达副作用，迟到旧回调不得复活失败attempt', async () => {
    const result = await exercise({ failSecondTransform: true })
    expect(result.confirmations).toEqual([['receipt']])
    expect(result.reviewSaw).toEqual([true])
    expect(result.requests).toBe(3)
  })
  it('省略记录绑定落盘消息entryId，原toolResult仍完整保存', async () => {
    const result = await exercise({ omitHistory: true })
    expect(result.confirmations).toEqual([])
    const marks = result.manager.getBranch().filter(entry => entry.type === 'custom' && entry.customType === 'cogent.media-projection.v1')
    expect(marks.length).toBeGreaterThan(0)
    for (const mark of marks) if (mark.type === 'custom') expect(result.manager.getEntry((mark.data as { assistantEntryId: string }).assistantEntryId)?.type).toBe('message')
    const original = result.manager.getEntries().find(entry => entry.type === 'message' && entry.message.role === 'toolResult')
    expect(original?.type).toBe('message')
    if (original?.type !== 'message' || original.message.role !== 'toolResult') throw new Error('缺少原始工具结果')
    expect(original.message.content.filter(block => block.type === 'image')).toHaveLength(2)
  })
  it('共享runtime按sessionId与signal隔离两个前台请求和独立保温，保留各Agent原stream身份', async () => {
    const gates = new Map<string, () => void>(), confirmations = new Map<string, string[]>()
    const observations = new Map<string, RequestMediaObservation[]>()
    let frontStarted: (() => void) | undefined, warming = false, warmedPayloads = 0
    const started = new Promise<void>(resolve => { frontStarted = resolve })
    const runtime: RequestMediaStreamOwner = {
      streamSimple: async (target, context, streamOptions) => {
        const images = context.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'image') : [])
        await streamOptions?.onPayload?.({ messages: [{ content: images.map(block => ({ type: 'image_url', image_url: { url: `data:${block.mimeType};base64,${block.data}` } })) }] }, target)
        const stream = createAssistantMessageEventStream()
        const finish = (): void => {
          const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'done' }], api: target.api, provider: target.provider,
            model: target.id, timestamp: Date.now(), stopReason: 'stop' as const,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
          stream.push({ type: 'done', reason: 'stop', message })
        }
        if (warming) finish()
        else {
          gates.set(streamOptions?.sessionId ?? '', finish)
          if (gates.size === 2) frontStarted?.()
        }
        return stream
      }
    }
    const sessions = ['first', 'second'].map(name => {
      const manager = SessionManager.inMemory(), localData = Buffer.from(`${name} pixels`).toString('base64')
      const localImage = { type: 'image' as const, data: localData, mimeType: 'image/png' }
      const localReceipt: RequestMediaReceipt = { ...receipt, receiptId: name, callId: name, total: 1, pages: [1], images: [{ page: 1, sha256: createHash('sha256').update(Buffer.from(localData, 'base64')).digest('hex') }] }
      manager.appendMessage({ role: 'toolResult', toolName: 'office_render', toolCallId: name, content: [localImage], isError: false, timestamp: 1 })
      const agent = new Agent({ sessionId: manager.getSessionId(), initialState: { model, messages: manager.buildSessionProjection().messages },
        streamFn: (target, context, options) => runtime.streamSimple(target, context, options) })
      agent.subscribe(event => {
        if (event.type === 'message_end' && (event.message.role === 'assistant' || event.message.role === 'user' || event.message.role === 'toolResult' || event.message.role === 'system')) manager.appendMessage(event.message)
      })
      const session = { agent, settingsManager: SettingsManager.inMemory(), dispose: () => {} } as unknown as AgentSession
      const original = agent.streamFunction
      observations.set(name, [])
      installRequestMediaSeat(session, manager, { receipts: () => [localReceipt], confirm: ids => { confirmations.set(name, [...ids]); return [] },
        projected: metrics => { observations.get(name)!.push(metrics) } }, runtime)
      expect(agent.streamFunction).toBe(original)
      return { name, session, manager }
    })
    const pending = sessions.map(({ session, name }) => session.agent.prompt(name))
    try {
      await started
      expect(confirmations.size).toBe(0)
      warming = true
      // SDK保温拿的是runtime包装前的原始options，再换独立signal；即使sessionId相同也不能污染前台。
      for (const { manager } of sessions) {
        const stream = await runtime.streamSimple(model, normalizeContext({ messages: [] }), { sessionId: manager.getSessionId(), signal: new AbortController().signal,
          onPayload: () => { warmedPayloads++ } })
        await stream.result()
      }
      expect(confirmations.size).toBe(0)
      expect(warmedPayloads).toBe(2)
      gates.get(sessions[0].manager.getSessionId())!()
      await pending[0]
      expect(confirmations.get('first')).toEqual(['first'])
      expect(confirmations.has('second')).toBe(false)
      sessions[0].session.dispose()
      gates.get(sessions[1].manager.getSessionId())!()
      await pending[1]
      expect(confirmations.get('second')).toEqual(['second'])
      expect(observations.get('first')).toHaveLength(1)
      expect(observations.get('second')).toHaveLength(1)
      expect(observations.get('first')![0].verifiedReceiptIds).toEqual(['first'])
      expect(observations.get('second')![0].verifiedReceiptIds).toEqual(['second'])
    } finally {
      for (const finish of gates.values()) finish()
      await Promise.allSettled(pending)
      for (const { session } of sessions) session.dispose()
    }
  })
})
