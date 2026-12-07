/**
 * 子会话座的真构建产物协议测试（docs/模块/子会话座.md）：Host 子进程跑 out/main/host.js，
 * 只在模型端点造假（OpenAI chat.completions 流）。方案 §6 验收清单的「集成」一项：
 * - 合批：父模型一条消息派出两个后台子会话 → 父回合先结束 → 两个子会话各跑一轮 →
 *   两条结算只起**一个**带 origin 的合成回合，每条通知恰好送达一次，历史里留一条隐藏的边界条目，用量归到它；
 * - 父忙合流：父回合还在跑时子会话结束 → 结算在父会话下一步模型请求前合流，每条恰好一次，不起合成回合；
 * - 过程直播：每个子会话经 subagents.stream 收到一条 run.started … run.completed 的有序事件流，
 *   终态带的权威转录与 session.subagentMessages 的回查一致。
 * SessionManager 一级的同类场景在 tests/host/runtime/subagents/service-e2e.test.ts；这里多验的是
 * 打包后的装配（host-main 注入、RPC 注册、事件曝光）与跨进程协议链路。
 */
import { createServer, type Server, type ServerResponse } from 'node:http'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type {
  AgentListResult,
  ChatMessage,
  MessageUsage,
  SessionSummary,
  SubagentCallRecord,
  SubagentMessagesResult,
  SubagentState,
  SubagentStreamEvent,
  SubagentTurnOrigin
} from '../../src/protocol'
import {
  chunk,
  closeLoopback,
  initEngine,
  listenLoopback,
  makeTempDir,
  removeDir,
  sleep,
  sse,
  startEngine,
  type ChatMessageLike,
  type EngineHandle,
  type SmokeEventParams
} from './_support/harness'

// ———— 假模型：按请求体分流（父 / 子 / 辅助），父会话按已走过的工具轮数推进 ————

interface WireMessage {
  role?: string
  content?: unknown
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
}
interface WireRequest {
  messages?: WireMessage[]
  tools?: Array<{ function: { name: string } }>
}

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '')).join('')
      : ''

/** 结算通知的首行（prompts/subagent.ts 的 settlementHeadline）：按它数每条通知送达了几次 */
const headline = (name: string): string => `后台子智能体 ${name} 已完成`
/** 父模型的两句台词：派出后的交代，与收到结论后的汇总 */
const LAUNCHED = '已经派出两个子智能体，它们在后台工作。'
const SUMMARY = '两件事的结论都收到了，汇总完毕。'
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1
const USAGE = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
const subagentCall = (name: string, task: string): { name: string; args: object } => ({
  name: 'subagent',
  args: { description: `查 ${task}`, prompt: `只读查看后给出结论。TASK-${task}`, name }
})

function text(res: ServerResponse, content: string): void {
  if (res.destroyed) return
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(sse(chunk({ role: 'assistant', content })))
  res.write(sse(chunk({}, 'stop', { usage: USAGE })))
  res.end('data: [DONE]\n\n')
}

let callSeq = 0
function calls(res: ServerResponse, list: Array<{ name: string; args: object }>): void {
  if (res.destroyed) return
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(sse(chunk({
    role: 'assistant',
    tool_calls: list.map((call, index) => ({ index, id: `call-${++callSeq}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }))
  })))
  res.write(sse(chunk({}, 'tool_calls', { usage: USAGE })))
  res.end('data: [DONE]\n\n')
}

/** 子会话应答的闸门（缺省敞开）。合批场景由测试在父回合结束后才放行：谁先结束必须确定 */
let childGate: Promise<void> = Promise.resolve()
const holdChildren = (): (() => void) => {
  let open!: () => void
  childGate = new Promise<void>((resolve) => { open = resolve })
  return open
}
/** 父忙场景里挂住的父会话第二步请求：等两个子会话都结束再放行 */
let releaseBusy: () => void = () => {}
let busyHeld = false
/** 合成回合首个请求的闸门（缺省敞开）：测试趁合成回合进行中查历史快照里的边界条目 */
let syntheticGate: Promise<void> = Promise.resolve()
let holdSynthetic = false
let syntheticHeld = false
const holdFirstSynthetic = (): (() => void) => {
  let open!: () => void
  syntheticGate = new Promise<void>((resolve) => { open = resolve })
  holdSynthetic = true
  syntheticHeld = false
  return open
}
let holdEssay = false
let essayHeld = false
let essayGate: Promise<void> = Promise.resolve()
const holdNextEssay = (): (() => void) => {
  let open!: () => void
  essayGate = new Promise<void>((resolve) => { open = resolve })
  holdEssay = true
  essayHeld = false
  return open
}
/** 停止场景里子会话的挂起闸门 */
let stopChildHeld = false
/** 停止场景里合成回合的挂起闸门 */
let stopSynthGate: Promise<void> = Promise.resolve()
let holdStopSynth = false
const holdNextStopSynth = (): (() => void) => {
  let open!: () => void
  stopSynthGate = new Promise<void>((resolve) => { open = resolve })
  holdStopSynth = true
  return open
}
/** 父会话每一步请求的留存：按用户文本认场景，按原文数通知 */
const parentRequests: Array<{ scenario: 'batch' | 'busy' | 'essay-stop'; step: number; rounds: number; raw: string }> = []
/** 每个场景里父会话已应答到第几步（每个用例开头清零） */
let steps: { batch: number; busy: number; 'essay-stop': number } = { batch: 0, busy: 0, 'essay-stop': 0 }

const server: Server = createServer((req, res) => {
  let raw = ''
  req.on('data', (part: Buffer) => { raw += part.toString() })
  req.on('end', () => {
    const request = JSON.parse(raw) as WireRequest
    const messages = request.messages ?? []
    const system = messages.filter((message) => message.role === 'system').map((message) => textOf(message.content)).join('\n')
    // 子会话的系统提示写明「你由智能体 main 委派」（buildChildSystemPrompt）
    if (system.includes('你由智能体 main 委派')) {
      if (raw.includes('TASK-ESSAYSTOP')) stopChildHeld = true
      void childGate.then(() => text(res, `CHILD-DONE ${/TASK-(\w+)/.exec(raw)?.[1] ?? '?'}`))
      return
    }
    // 辅助请求（标题一类）不带工具，也不吃脚本
    if (request.tools === undefined) { text(res, 'ok'); return }
    const firstUser = textOf(messages.find((message) => message.role === 'user')?.content)
    const rounds = messages.filter((message) => message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0).length
    const scenario = firstUser.includes('CASE-ESSAY-STOP') ? 'essay-stop' : firstUser.includes('CASE-BUSY') ? 'busy' : 'batch'
    // 父会话的应答按场景步进（请求序 = 步序，串行驱动确定）；合成回合的请求是这个场景的后续步
    const step = steps[scenario]++
    parentRequests.push({ scenario, step, rounds, raw })
    if (scenario === 'essay-stop') {
      if (step === 0) { calls(res, [subagentCall('disk-audit', 'ESSAYSTOP')]); return }
      if (step === 1) { text(res, LAUNCHED); return }
      if (holdEssay) {
        holdEssay = false
        essayHeld = true
        void essayGate.then(() => text(res, '完整千字文章正文。'))
        return
      }
      if (holdStopSynth) {
        holdStopSynth = false
        void stopSynthGate.then(() => text(res, '已按用户操作停止，不接手重跑。'))
        return
      }
      text(res, '已按用户操作停止，不接手重跑。')
      return
    }
    if (step === 0) {
      calls(res, [subagentCall(scenario === 'busy' ? 'scout-c' : 'scout-a', 'ONE'), subagentCall(scenario === 'busy' ? 'scout-d' : 'scout-b', 'TWO')])
      return
    }
    if (scenario === 'busy' && step === 1) {
      busyHeld = true
      void new Promise<void>((resolve) => { releaseBusy = resolve }).then(() => calls(res, [{ name: 'list_agents', args: {} }]))
      return
    }
    if (holdSynthetic && textOf(messages.at(-1)?.content).startsWith('[cogent:subagent]')) {
      holdSynthetic = false
      syntheticHeld = true
      const hasBoth = ['scout-a', 'scout-b'].every((name) => raw.includes(headline(name)))
      void syntheticGate.then(() => (hasBoth ? text(res, SUMMARY) : calls(res, [{ name: 'list_agents', args: {} }])))
      return
    }
    text(res, step === 1 ? LAUNCHED : SUMMARY)
  })
})

// ———— 引擎驱动 ————

const home = makeTempDir('cogent-subagents-home-')
const ws = makeTempDir('cogent-subagents-ws-')
const engine: EngineHandle = startEngine(home)

const originOf = (params: SmokeEventParams): SubagentTurnOrigin | undefined => (params as { origin?: SubagentTurnOrigin }).origin
const subagentsOf = (params: SmokeEventParams): SubagentState[] => (params as { subagents?: SubagentState[] }).subagents ?? []
const boundOf = (params: SmokeEventParams): SubagentCallRecord | undefined => (params as { subagent?: SubagentCallRecord }).subagent
const bothDone = (params: SmokeEventParams, sessionId: string): boolean =>
  params.sessionId === sessionId && subagentsOf(params).length === 2 && subagentsOf(params).every((subagent) => subagent.status === 'completed')
const syntheticStarts = (sessionId: string): number =>
  engine.events.filter((event) => event.method === 'run.started' && event.params.sessionId === sessionId && originOf(event.params) !== undefined).length
const historyOf = async (sessionId: string): Promise<ChatMessage[]> =>
  (await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId })).result!.messages
const subagentCalls = (messages: ChatMessage[]): number => messages.reduce((sum, message) => sum + (message.usage?.subagents?.calls ?? 0), 0)
/** 直播终态帧是 harness 的断言子集：用量字段经索引签名取，这里只读子会话那一段 */
const liveSubagentCalls = (messages: ChatMessageLike[]): number => messages.reduce((sum, message) => {
  const usage = message.usage as MessageUsage | undefined
  return sum + (usage?.subagents?.calls ?? 0)
}, 0)

beforeAll(async () => {
  const port = await listenLoopback(server)
  await initEngine(engine, {
    client: 'subagents-smoke',
    providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }]
  })
}, 60_000)

afterAll(async () => {
  await engine.stop()
  await closeLoopback(server)
  for (const dir of [home, ws]) removeDir(dir)
})

it('打包后的 Host 装配了子会话座：内置类型与运行上限经协议可查', async () => {
  const agents = (await engine.send<AgentListResult>('agents.list', {})).result!
  expect(agents.errors).toEqual([])
  expect(agents.agents.filter((agent) => agent.source === 'builtin').map((agent) => agent.name).sort()).toEqual(['explore', 'general'])
  const config = (await engine.send<{ limits: { maxDepth: number } }>('agents.config.get', {})).result!
  expect(config.limits.maxDepth).toBeGreaterThanOrEqual(1)
})

it('模型覆盖方法在真实 Host 注册，列表投影与恢复默认一致', async () => {
  const saved = await engine.send('agents.setModelOverride', { name: 'explore', model: 'custom/mock/mock', thoughtLevel: 'off' })
  expect(saved.error).toBeUndefined()
  const list = (await engine.send<AgentListResult>('agents.list', {})).result!
  expect(list.agents.find(agent => agent.name === 'explore')).toMatchObject({ model: 'custom/mock/mock', thoughtLevel: 'off', modelOverride: { model: 'custom/mock/mock', thoughtLevel: 'off' } })
  await engine.send('agents.setModelOverride', { name: 'explore' })
  const restored = (await engine.send<AgentListResult>('agents.list', {})).result!
  expect(restored.agents.find(agent => agent.name === 'explore')).not.toHaveProperty('modelOverride')
})

it('一条消息派出两个后台子会话：父回合先结束，两条结算只起一个合成回合，用量归到它', async () => {
  steps = { batch: 0, busy: 0, 'essay-stop': 0 }
  const releaseChildren = holdChildren()
  const releaseSynthetic = holdFirstSynthetic()
  const id = (await engine.send<SessionSummary>('session.create', { cwd: ws })).result!.id
  await engine.send('agent.submit', { sessionId: id, text: 'CASE-BATCH 帮我查两件事', model: 'mock' })

  // 父回合先结束：两次 subagent 调用立即返回回执，并绑到各自的子会话
  const first = await engine.waitEvent('run.completed', (params) => params.sessionId === id, 30_000)
  expect(originOf(first.params)).toBeUndefined()
  // 父会话的模型面带着五个委派工具（打包后的工具表）
  const tools = (JSON.parse(parentRequests[0].raw) as WireRequest).tools?.map((tool) => tool.function.name) ?? []
  expect(tools.filter((name) => ['subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent'].includes(name))).toHaveLength(5)
  const launched = engine.events.filter((event) => event.method === 'tool.completed' && event.params.sessionId === id && boundOf(event.params) !== undefined)
  expect(launched.map((event) => boundOf(event.params)?.name).sort()).toEqual(['scout-a', 'scout-b'])
  const childIds = launched.map((event) => boundOf(event.params)?.childSessionId ?? '')
  const running = (await engine.send<{ subagents: SubagentState[] }>('session.subagents', { sessionId: id })).result!.subagents
  expect(running.map((subagent) => [subagent.name, subagent.status, subagent.background]).sort()).toEqual([
    ['scout-a', 'running', true],
    ['scout-b', 'running', true]
  ])

  // 两个子会话各跑一轮后结算：只起一个合成回合（它的首个请求挂在闸门上）
  releaseChildren()
  const started = await engine.waitEvent('run.started', (params) => params.sessionId === id && originOf(params) !== undefined, 30_000)
  expect(originOf(started.params)?.kind).toBe('subagent')
  // 合成回合进行中：历史快照带一条隐藏的边界条目，落在上一回合的回答之后；它之后没有别的用户消息
  await vi.waitFor(() => expect(syntheticHeld).toBe(true), { timeout: 30_000 })
  const snapshot = await historyOf(id)
  const boundary = snapshot.findIndex((message) => message.hidden === true)
  expect(boundary).toBeGreaterThan(0)
  expect(snapshot[boundary]).toMatchObject({ role: 'user', content: '', origin: { kind: 'subagent' } })
  expect(snapshot.slice(0, boundary).at(-1)?.content).toContain(LAUNCHED)
  expect(snapshot.slice(boundary + 1).filter((message) => message.role === 'user')).toEqual([])
  await engine.waitEvent('subagents.updated', (params) => bothDone(params, id), 30_000)
  releaseSynthetic()
  await engine.waitEvent('run.completed', (params) => params.sessionId === id, 30_000)
  // run.completed 的帧本身不带 origin：来源挂在 run.started 与回答的消息上
  expect(syntheticStarts(id)).toBe(1)

  // 父会话的步序：派出、交代、合成回合（一步，或先到一条、另一条在下一步合流——至多两步）
  const batch = parentRequests.filter((request) => request.scenario === 'batch')
  expect(batch.slice(0, 3).map((request) => request.step)).toEqual([0, 1, 2])
  expect(batch.length).toBeLessThanOrEqual(4)
  // 每条通知在合成回合的最后一次请求里恰好一次：不丢、不重；两份报告都到了
  const last = batch.at(-1)!
  for (const name of ['scout-a', 'scout-b']) expect(count(last.raw, headline(name))).toBe(1)
  expect(count(last.raw, 'CHILD-DONE ONE')).toBe(1)
  expect(count(last.raw, 'CHILD-DONE TWO')).toBe(1)

  // 回合结束后只剩转录投影：宿主消息不成泡、边界条目撤销；合成回合的回答带来源，两次激活的用量都归到它
  const history = await historyOf(id)
  expect(history.some((message) => message.hidden === true || (message.role === 'user' && message.content.startsWith('[cogent:subagent]')))).toBe(false)
  expect(history.some((message) => message.role === 'assistant' && message.origin !== undefined)).toBe(true)
  expect(history.findLast((message) => message.role === 'assistant')?.content).toContain(SUMMARY)
  expect(subagentCalls(history)).toBe(2)

  // 目录、子转录与会话列表
  const directory = (await engine.send<{ subagents: SubagentState[] }>('session.subagents', { sessionId: id })).result!.subagents
  expect(directory.map((subagent) => [subagent.status, subagent.activations, subagent.usage?.totalTokens ?? 0]).sort()).toEqual([
    ['completed', 1, 12],
    ['completed', 1, 12]
  ])
  const child = (await engine.send<SubagentMessagesResult>('session.subagentMessages', { sessionId: id, subagentId: childIds[0] })).result!
  expect(child.subagent).toMatchObject({ name: 'scout-a', status: 'completed', parentSessionId: id })
  expect(child.messages.some((message) => message.role === 'assistant' && message.content.includes('CHILD-DONE'))).toBe(true)
  const listed = (await engine.send<SessionSummary[]>('session.list')).result!
  expect(listed.some((session) => childIds.includes(session.id))).toBe(false)

  // 过程直播（subagents.stream）经打包后的 Host 出门：每个子会话一条有序事件流——历史快照（首次激活为空）→
  // 输入气泡 → 逐字正文 → 终态；终态带的权威转录与过程页的回查（session.subagentMessages）是同一份
  for (const childId of childIds) {
    const stream = engine.events
      .filter((event) => event.method === 'subagents.stream' && (event.params as { subagentId?: string }).subagentId === childId)
      .map((event) => (event.params as unknown as { sessionId: string; event: SubagentStreamEvent }))
    expect(stream.every((item) => item.sessionId === id)).toBe(true)
    const events = stream.map((item) => item.event)
    expect(events[0]).toMatchObject({ method: 'run.started', params: { messages: [] } })
    const methods = events.map((event) => event.method)
    expect(methods.indexOf('input.delivered')).toBe(1)
    expect(methods.indexOf('message.delta')).toBeGreaterThan(1)
    expect(methods.at(-1)).toBe('run.completed')
    const input = events.find((event) => event.method === 'input.delivered')
    const task = input === undefined ? undefined : /TASK-(\w+)/.exec(input.params.text)?.[1]
    expect(task).toBeDefined()
    expect(events.flatMap((event) => (event.method === 'message.delta' ? [event.params.delta] : [])).join('')).toBe(`CHILD-DONE ${task}`)
    const final = events.at(-1)
    const child = (await engine.send<SubagentMessagesResult>('session.subagentMessages', { sessionId: id, subagentId: childId })).result!
    expect(final?.method === 'run.completed' ? final.params.messages : null).toEqual(child.messages)
  }
}, 90_000)

it('父回合还在跑时子会话结束：结算在下一步模型请求前合流，每条恰好一次，不起合成回合', async () => {
  steps = { batch: 0, busy: 0, 'essay-stop': 0 }
  busyHeld = false
  releaseBusy = () => {}
  const id = (await engine.send<SessionSummary>('session.create', { cwd: ws })).result!.id
  await engine.send('agent.submit', { sessionId: id, text: 'CASE-BUSY 帮我查两件事，我这边还有事要做', model: 'mock' })

  // 两个子会话都结束了，父会话还停在自己的第二步请求上：没有合成回合、父回合未结束
  await engine.waitEvent('subagents.updated', (params) => bothDone(params, id), 30_000)
  expect(busyHeld).toBe(true)
  expect(engine.events.some((event) => event.method === 'run.completed' && event.params.sessionId === id)).toBe(false)
  expect(syntheticStarts(id)).toBe(0)
  // 等两个子会话的结算都进父会话队列（留在队列里等 tool_batch 边界，不会提前 steer 进当前步）
  await sleep(100)

  // 放行：父会话完成工具批次（list_agents）后，在 tool_batch 边界把两条等待中的结算合批经 steer 注入下一步
  releaseBusy()
  const done = await engine.waitEvent('run.completed', (params) => params.sessionId === id, 30_000)
  expect(originOf(done.params)).toBeUndefined()
  expect(syntheticStarts(id)).toBe(0)
  const busy = parentRequests.filter((request) => request.scenario === 'busy')
  expect(busy.map((request) => request.step)).toEqual([0, 1, 2])
  const merged = JSON.parse(busy[2].raw) as WireRequest
  const notices = (merged.messages ?? []).filter((message) => message.role === 'user' && textOf(message.content).includes('[cogent:subagent]'))
  expect(notices.map((message) => ['scout-c', 'scout-d'].filter((name) => textOf(message.content).includes(headline(name))))).toEqual([['scout-c', 'scout-d']])
  for (const name of ['scout-c', 'scout-d']) expect(count(busy[2].raw, headline(name))).toBe(1)

  // 用量归到接收结算的父回合（直播终态与历史投影同一份账）；合流的宿主消息不成泡
  const liveMessages = done.params.messages ?? []
  expect(liveMessages.findLast((message) => message.role === 'assistant')?.content).toContain(SUMMARY)
  expect(liveSubagentCalls(liveMessages)).toBe(2)
  const history = await historyOf(id)
  expect(history.some((message) => message.hidden === true)).toBe(false)
  expect(history.findLast((message) => message.role === 'assistant')?.content).toContain(SUMMARY)
  expect(subagentCalls(history)).toBe(2)
}, 90_000)

it('纯文本回复途中用户主动停止后台子智能体：文章完整不被劫持，结束后另起带禁接管提示的合成回合', async () => {
  steps = { batch: 0, busy: 0, 'essay-stop': 0 }
  stopChildHeld = false
  const releaseChildren = holdChildren()
  const releaseEssay = holdNextEssay()
  const releaseStopSynth = holdNextStopSynth()
  const id = (await engine.send<SessionSummary>('session.create', { cwd: ws })).result!.id
  await engine.send('agent.submit', { sessionId: id, text: 'CASE-ESSAY-STOP 帮我查磁盘', model: 'mock' })
  await engine.waitEvent('run.completed', (params) => params.sessionId === id, 30_000)
  await vi.waitFor(() => expect(stopChildHeld).toBe(true), { timeout: 30_000 })
  const childId = (await engine.send<{ subagents: SubagentState[] }>('session.subagents', { sessionId: id })).result!.subagents[0].id

  // 用户在第二轮请求输出千字纯文本，回复途中经协议发起 session.subagentInterrupt
  await engine.send('agent.submit', { sessionId: id, text: '输出1000字', model: 'mock' })
  await vi.waitFor(() => expect(essayHeld).toBe(true), { timeout: 30_000 })
  const interrupted = await engine.send<{ ok: true }>('session.subagentInterrupt', { sessionId: id, subagentId: childId })
  expect(interrupted.error).toBeUndefined()
  releaseChildren()
  await engine.waitEvent('subagents.updated', (params) => params.sessionId === id && subagentsOf(params)[0]?.status === 'interrupted', 30_000)
  expect(syntheticStarts(id)).toBe(0)

  // 放行纯文本回合：完整收尾且不受后续消息劫持，之后才另起合成回合
  releaseEssay()
  const essayDone = await engine.waitEvent('run.completed', (params) => params.sessionId === id, 30_000)
  expect(originOf(essayDone.params)).toBeUndefined()
  const synthStarted = await engine.waitEvent('run.started', (params) => params.sessionId === id && originOf(params) !== undefined, 30_000)
  expect(originOf(synthStarted.params)).toMatchObject({ kind: 'subagent', names: ['disk-audit'], status: 'interrupted' })
  releaseStopSynth()
  await engine.waitEvent('run.completed', (params) => params.sessionId === id, 30_000)

  const essayReqs = parentRequests.filter((request) => request.scenario === 'essay-stop')
  expect(essayReqs.map((request) => request.step)).toEqual([0, 1, 2, 3])
  expect(essayReqs[2].raw).not.toContain('[cogent:subagent]')
  expect(essayReqs[3].raw).toContain('后台子智能体 disk-audit 已被用户主动停止，没有做完')
  expect(essayReqs[3].raw).toContain('不要用 send_message 让它继续或重跑，也不要由你自己接手去执行它未完成的工作')

  const history = await historyOf(id)
  const essayAssistant = history.find((message) => message.role === 'assistant' && message.content.includes('完整千字文章正文。'))
  expect(essayAssistant).toBeDefined()
  expect(essayAssistant?.origin).toBeUndefined()
  const finalAssistant = history.findLast((message) => message.role === 'assistant')
  expect(finalAssistant?.content).toContain('已按用户操作停止')
  expect(finalAssistant?.origin).toMatchObject({ kind: 'subagent', names: ['disk-audit'], status: 'interrupted' })
}, 90_000)
