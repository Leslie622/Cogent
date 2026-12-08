/**
 * activation.ts 单元测试（docs/模块/子会话座.md）：单次激活的账本——轮数与用量、结束原因的
 * 优先级、maxTurns 与无活动看门狗两道闸、活动镜像与「最后一个动作是不是发消息」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageUsage } from '../../../../src/protocol'
import {
  Activation,
  type ActivationOutcome,
  DEFAULT_MAX_DURATION_MS,
  FOREGROUND_INACTIVITY_MS,
  toSubagentUsage
} from '../../../../src/host/runtime/subagents/activation'
import type { ChildEvent } from '../../../../src/host/runtime/subagents/types'

const usage = (input: number, output: number): MessageUsage => ({
  input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output
})

// 账本只读工具事件的 callId / name / summary / isError；标「直播」的字段（types.ts）只给过程页，这里给空值
const toolStart = (callId: string, name: string, summary: string): ChildEvent => ({ type: 'toolStart', callId, name, summary, kind: 'read' })
const toolProgress = (callId: string): ChildEvent => ({ type: 'toolProgress', callId, text: '' })
const toolEnd = (callId: string, name: string, isError: boolean): ChildEvent => ({
  type: 'toolEnd', callId, name, isError, summary: '', diff: undefined, fileRefs: [], mcpResult: undefined, subagent: undefined
})

function fixture(limits: { maxTurns?: number; foreground?: boolean; inactivityMs?: number; maxDurationMs?: number } = {}) {
  const abort = vi.fn()
  const activation = new Activation({ foreground: true, ...limits }, abort)
  const feed = (...events: ChildEvent[]): void => { for (const event of events) activation.handle(event) }
  return { activation, abort, feed }
}

describe('Activation · 账本', () => {
  it('完整流程：两轮一工具，收尾为 completed，用量取最后一轮的累计值', () => {
    const { activation, abort, feed } = fixture()
    feed(
      { type: 'turnStart' },
      { type: 'textDelta', delta: '先看' },
      { type: 'textDelta', delta: '一眼' },
      { type: 'turnEnd', text: '先看一眼', toolCalls: 1, stopReason: 'toolUse', usage: usage(10, 4) },
      toolStart('c1', 'read', 'a.ts'),
      toolProgress('c1'),
      toolEnd('c1', 'read', false),
      { type: 'turnEnd', text: '', toolCalls: 0, stopReason: 'toolUse', usage: usage(20, 6) },
      { type: 'turnEnd', text: '  结论是…  ', toolCalls: 0, stopReason: 'stop', usage: usage(30, 9) },
      { type: 'settled', aborted: false }
    )
    expect(abort).not.toHaveBeenCalled()
    const outcome: ActivationOutcome = activation.finish()
    expect(outcome.stopReason).toBe('completed')
    expect(outcome.text).toBe('结论是…')
    expect(outcome).toMatchObject({ truncated: false, turns: 3, error: undefined, endedWithMessage: false })
    // 投影去掉只属于父消息的两项
    expect(outcome.usage).toEqual({ input: 30, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 39 })
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0)
    expect(activation.running).toBe(false)
  })

  it('中途没有正文就结束：text 是已有的最后一段正文，由调用方注明未完成', () => {
    const { activation, feed } = fixture({ maxTurns: 1 })
    feed(
      { type: 'turnStart' },
      { type: 'turnEnd', text: '先调研', toolCalls: 1, stopReason: 'toolUse', usage: usage(1, 1) },
      { type: 'settled', aborted: true }
    )
    expect(activation.finish()).toMatchObject({ stopReason: 'max_turns', text: '先调研', turns: 1, truncated: false })
  })
})

describe('Activation · 结束原因', () => {
  it('maxTurns：达限的那一轮还要调工具才中止；不带工具调用的是自然收尾', () => {
    const limited = fixture({ maxTurns: 2 })
    limited.feed(
      { type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'toolUse', usage: undefined },
      { type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'toolUse', usage: undefined }
    )
    expect(limited.abort).toHaveBeenCalledExactlyOnceWith('max_turns')
    limited.feed({ type: 'settled', aborted: true })
    expect(limited.activation.finish().stopReason).toBe('max_turns')

    const natural = fixture({ maxTurns: 2 })
    natural.feed(
      { type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'toolUse', usage: undefined },
      { type: 'turnEnd', text: '做完了', toolCalls: 0, stopReason: 'stop', usage: undefined },
      { type: 'settled', aborted: false }
    )
    expect(natural.abort).not.toHaveBeenCalled()
    expect(natural.activation.finish()).toMatchObject({ stopReason: 'completed', turns: 2 })
  })

  it('默认不限轮数（maxTurns 缺省或 0）：跑过 35 轮仍不中止', () => {
    for (const maxTurns of [undefined, 0]) {
      const { activation, abort, feed } = fixture({ maxTurns, maxDurationMs: 0 })
      for (let i = 0; i < 35; i++) {
        feed({ type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'toolUse', usage: undefined })
      }
      expect(abort).not.toHaveBeenCalled()
      feed({ type: 'turnEnd', text: '全部做完', toolCalls: 0, stopReason: 'stop', usage: undefined }, { type: 'settled', aborted: false })
      expect(activation.finish()).toMatchObject({ stopReason: 'completed', turns: 36, text: '全部做完' })
    }
  })

  it('中止先到先得：之后的原因不覆盖，abort 只调一次', () => {
    const { activation, abort, feed } = fixture()
    activation.requestStop('cancelled')
    activation.requestStop('max_turns')
    expect(abort).toHaveBeenCalledExactlyOnceWith('cancelled')
    feed({ type: 'settled', aborted: true })
    expect(activation.finish().stopReason).toBe('cancelled')
    // 落定之后再请求中止无效
    activation.requestStop('cancelled')
    expect(abort).toHaveBeenCalledTimes(1)
  })

  it('pi 报失败归 error；用户中止归 cancelled；没进入运行就失败按 error 收口', () => {
    const failed = fixture()
    failed.feed({ type: 'settled', aborted: false, error: '401 unauthorized' })
    expect(failed.activation.finish()).toMatchObject({ stopReason: 'error', error: '401 unauthorized', turns: 0 })

    const cancelled = fixture()
    cancelled.feed({ type: 'settled', aborted: true })
    expect(cancelled.activation.finish()).toMatchObject({ stopReason: 'cancelled', error: undefined })
    expect(cancelled.activation.finish().stopInitiator).toBeUndefined()

    const byUser = fixture()
    byUser.activation.requestStop('cancelled', 'user')
    byUser.feed({ type: 'settled', aborted: true })
    expect(byUser.activation.finish()).toMatchObject({ stopReason: 'cancelled', stopInitiator: 'user' })

    const byModel = fixture()
    byModel.activation.requestStop('cancelled', 'model')
    byModel.feed({ type: 'settled', aborted: true })
    expect(byModel.activation.finish()).toMatchObject({ stopReason: 'cancelled', stopInitiator: 'model' })

    const rejected = fixture()
    rejected.activation.fail('父会话不存在')
    expect(rejected.activation.finish()).toMatchObject({ stopReason: 'error', error: '父会话不存在' })
    expect(rejected.activation.running).toBe(false)
    // 落定后到的启动事件不 revive
    rejected.feed({ type: 'turnStart' })
    expect(rejected.activation.finish().turns).toBe(0)
  })

  it('末轮被输出上限截断：truncated 置位；下一轮正常则清掉', () => {
    const { activation, feed } = fixture()
    feed({ type: 'turnEnd', text: '写到一半', toolCalls: 0, stopReason: 'length', usage: usage(1, 4096) })
    expect(activation.finish().truncated).toBe(true)
    feed({ type: 'turnEnd', text: '写完了', toolCalls: 0, stopReason: 'stop', usage: usage(1, 10) })
    expect(activation.finish().truncated).toBe(false)
  })

  it('endedWithMessage：最后一个是给父会话发的消息、之后没有正文才省略结算通知的结尾', () => {
    const { activation, feed } = fixture()
    feed(
      { type: 'turnStart' },
      { type: 'turnEnd', text: '先说结论', toolCalls: 1, stopReason: 'toolUse', usage: undefined },
      toolStart('m1', 'send_message', '→ main'),
      toolEnd('m1', 'send_message', false)
    )
    activation.noteMessageToParent()
    feed({ type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'stop', usage: undefined }, { type: 'settled', aborted: false })
    expect(activation.finish().endedWithMessage).toBe(true)

    const thenText = fixture()
    thenText.feed({ type: 'turnEnd', text: '先说结论', toolCalls: 1, stopReason: 'toolUse', usage: undefined })
    thenText.activation.noteMessageToParent()
    thenText.feed({ type: 'turnEnd', text: '完整报告', toolCalls: 0, stopReason: 'stop', usage: undefined }, { type: 'settled', aborted: false })
    expect(thenText.activation.finish().endedWithMessage).toBe(false)

    const noMessage = fixture()
    noMessage.feed({ type: 'turnEnd', text: '报告', toolCalls: 0, stopReason: 'stop', usage: undefined }, { type: 'settled', aborted: false })
    expect(noMessage.activation.finish().endedWithMessage).toBe(false)
  })
})

describe('Activation · 看门狗', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('缺省 600 秒；前台子会话无进展到点中止，任何进展都重新起算', () => {
    expect(FOREGROUND_INACTIVITY_MS).toBe(600_000)
    const { activation, abort, feed } = fixture({ inactivityMs: 1_000 })
    vi.advanceTimersByTime(999)
    expect(abort).not.toHaveBeenCalled()
    feed(toolProgress('c1'))
    vi.advanceTimersByTime(999)
    expect(abort).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(abort).toHaveBeenCalledExactlyOnceWith('inactivity')
    feed({ type: 'settled', aborted: true })
    expect(activation.finish().stopReason).toBe('inactivity')
  })

  it('直播专用的三个信号也喂看门狗：运行开始、输入进转录、思考增量', () => {
    const { abort, feed } = fixture({ inactivityMs: 1_000 })
    feed({ type: 'runStart' })
    vi.advanceTimersByTime(999)
    expect(abort).not.toHaveBeenCalled()
    feed({ type: 'inputDelivered', text: '查一下', timestamp: Date.now() })
    vi.advanceTimersByTime(999)
    expect(abort).not.toHaveBeenCalled()
    feed({ type: 'thinkingDelta', delta: '想一想' })
    vi.advanceTimersByTime(999)
    expect(abort).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(abort).toHaveBeenCalledExactlyOnceWith('inactivity')
  })

  it('等用户裁决不算停滞：挂起期间停表，裁决结束重新起算', () => {
    const { abort, feed } = fixture({ inactivityMs: 1_000 })
    feed({ type: 'interactionStart', kind: 'approval' })
    vi.advanceTimersByTime(5_000)
    expect(abort).not.toHaveBeenCalled()
    feed({ type: 'interactionEnd' })
    vi.advanceTimersByTime(999)
    expect(abort).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(abort).toHaveBeenCalledExactlyOnceWith('inactivity')
  })

  it('并发的两个挂起要都结束才重新起表', () => {
    const { abort, feed } = fixture({ inactivityMs: 1_000 })
    feed({ type: 'interactionStart', kind: 'approval' }, { type: 'interactionStart', kind: 'question' }, { type: 'interactionEnd' })
    vi.advanceTimersByTime(5_000)
    expect(abort).not.toHaveBeenCalled()
    feed({ type: 'interactionEnd' })
    vi.advanceTimersByTime(1_000)
    expect(abort).toHaveBeenCalledExactlyOnceWith('inactivity')
  })

  it('后台子会话不设无活动看门狗，但受运行时长上限兜底（缺省 30 分钟）；maxDurationMs=0 时不限时长', () => {
    expect(DEFAULT_MAX_DURATION_MS).toBe(1_800_000)
    const unlimited = fixture({ foreground: false, inactivityMs: 1_000, maxDurationMs: 0 })
    vi.advanceTimersByTime(24 * 60 * 60 * 1_000)
    expect(unlimited.abort).not.toHaveBeenCalled()
    expect(unlimited.activation.running).toBe(true)

    const capped = fixture({ foreground: false, maxDurationMs: 5_000 })
    capped.feed({ type: 'turnStart' })
    vi.advanceTimersByTime(2_000)
    capped.feed({ type: 'toolProgress', callId: 'c1', text: 'running' })
    vi.advanceTimersByTime(2_999)
    expect(capped.abort).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(capped.abort).toHaveBeenCalledExactlyOnceWith('timeout')
    capped.feed({ type: 'settled', aborted: true })
    expect(capped.activation.finish().stopReason).toBe('timeout')
  })

  it('运行时长上限在审批/提问挂起期间停表，裁决结束后按剩余预算继续计时', () => {
    const { activation, abort, feed } = fixture({ foreground: true, inactivityMs: 60_000, maxDurationMs: 5_000 })
    vi.advanceTimersByTime(2_000)
    feed({ type: 'interactionStart', kind: 'approval' })
    vi.advanceTimersByTime(30_000)
    expect(abort).not.toHaveBeenCalled()
    feed({ type: 'interactionEnd' })
    vi.advanceTimersByTime(2_999)
    expect(abort).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(abort).toHaveBeenCalledExactlyOnceWith('timeout')
    feed({ type: 'settled', aborted: true })
    expect(activation.finish().stopReason).toBe('timeout')
  })

  it('落定后看门狗失效：不再回调中止', () => {
    const { abort, feed } = fixture({ inactivityMs: 1_000 })
    feed({ type: 'settled', aborted: false })
    vi.advanceTimersByTime(5_000)
    expect(abort).not.toHaveBeenCalled()
  })
})

describe('Activation · 镜像', () => {
  it('活动镜像：第几轮、最后一个在跑的工具、正文尾部（截到 200 字符）', () => {
    const { activation, feed } = fixture({ foreground: false })
    expect(activation.activity).toEqual({ turn: 0 })
    feed(
      { type: 'turnStart' },
      { type: 'turnEnd', text: '', toolCalls: 2, stopReason: 'toolUse', usage: undefined },
      toolStart('c1', 'read', 'a.ts'),
      toolStart('c2', 'bash', 'npm test'),
      { type: 'textDelta', delta: 'x'.repeat(260) }
    )
    expect(activation.activity).toEqual({ turn: 1, tool: { name: 'bash', summary: 'npm test' }, textTail: 'x'.repeat(200) })
    feed(toolEnd('c2', 'bash', false))
    expect(activation.activity.tool).toEqual({ name: 'read', summary: 'a.ts' })
    feed({ type: 'turnEnd', text: '', toolCalls: 2, stopReason: 'stop', usage: undefined })
    expect(activation.activity).toEqual({ turn: 2 })
    expect(activation.turnCount).toBe(2)
  })

  it('等待态：挂起期间 waitingFor 标出是审批还是提问；并发挂起时显示最先挂起的那个，全结束才清', () => {
    const { activation, feed } = fixture({ foreground: false })
    expect(activation.waitingFor).toBeUndefined()
    feed({ type: 'interactionStart', kind: 'approval' })
    expect(activation.waitingFor).toBe('approval')
    feed({ type: 'interactionStart', kind: 'question' })
    expect(activation.waitingFor).toBe('approval')
    feed({ type: 'interactionEnd' })
    expect(activation.waitingFor).toBe('approval')
    feed({ type: 'interactionEnd' })
    expect(activation.waitingFor).toBeUndefined()
  })

  it('停滞进展：模型请求与回复、工具开始与结束、审批结束才推进；流式正文与 bash 心跳不算', () => {
    const { activation, feed } = fixture({ foreground: false })
    const first = activation.stallProgress
    expect(first.seq).toBe(0)
    // 思考增量同正文：喂看门狗、不算停滞进展，也不进活动镜像的正文尾部
    feed({ type: 'textDelta', delta: '流式' }, toolProgress('c1'), { type: 'thinkingDelta', delta: '想一想' })
    expect(activation.stallProgress.seq).toBe(0)
    expect(activation.activity.textTail).toBe('流式')
    feed({ type: 'runStart' }, { type: 'inputDelivered', text: '查一下', timestamp: Date.now() })
    expect(activation.stallProgress.seq).toBe(0)
    feed({ type: 'turnStart' })
    expect(activation.stallProgress.seq).toBe(1)
    expect(activation.stallProgress.at).toBeGreaterThanOrEqual(first.at)
    feed(
      { type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'toolUse', usage: undefined },
      toolStart('c1', 'bash', 'npm test')
    )
    expect(activation.stallProgress.seq).toBe(3)
    // 等用户裁决期间不算进展；裁决结束从这一刻重新计时
    feed({ type: 'interactionStart', kind: 'approval' }, { type: 'interactionEnd' })
    expect(activation.stallProgress.seq).toBe(4)
    feed(toolEnd('c1', 'bash', false))
    expect(activation.stallProgress.seq).toBe(5)
  })
})

describe('toSubagentUsage', () => {
  it('去掉 subagents，其余原样', () => {
    expect(toSubagentUsage({ ...usage(3, 4), reasoning: 1, totalCost: 0.5, totalCostFromProvider: true, subagents: { calls: 1, input: 9, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 18 } }))
      .toEqual({ input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, reasoning: 1, totalCost: 0.5, totalCostFromProvider: true })
  })
})
