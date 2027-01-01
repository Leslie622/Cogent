/**
 * chat store 的子会话事件（子会话座）：目录快照整段替换并清掉已离开子会话的活动镜像、实时镜像按子会话 id 落桶、
 * subagent 调用完成时把子会话记录绑到工具行、前台调用没返回时按目录快照先绑（parentCallId）、合成回合的宿主消息留成隐藏的边界条目（不渲染，但界定终态替换与回合分组）。
 * 真 bindEngineEvents 接线（不测复制品），window.cogent 可编程 stub，形状同 store.test.ts。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bindEngineEvents } from '@/stores/chat/events'
import { emptyBucket, useChatStore } from '@/stores/chat/store'
import type { SubagentState, SubagentTurnOrigin } from '@/env.d'
type EventHandler = (event: unknown) => void
const handlers: EventHandler[] = []

// 回合用例只验证 store 和视图，声音由通知专项覆盖
vi.mock('@/lib/notify', async (load) => ({
  ...await load<typeof import('@/lib/notify')>(),
  notifyEvent: vi.fn()
}))

window.cogent = {
  engineRequest: vi.fn<(method: string, params: unknown) => Promise<unknown>>().mockResolvedValue([]),
  onEngineEvent: (handler: EventHandler) => { handlers.push(handler); return () => {} }
} as unknown as typeof window.cogent

const emit = (event: Parameters<EventHandler>[0]): void => {
  for (const handler of [...handlers]) handler(event)
}

const SID = 's1'
const initialState = { ...useChatStore.getState() }
beforeEach(() => { useChatStore.setState(initialState, true) })

const subagent = (id: string, status: SubagentState['status']): SubagentState => ({
  id, parentSessionId: SID, name: id, type: 'general', description: '', status, depth: 1, fork: false, background: true, activations: 1, createdAt: 1
})
const bucket = () => useChatStore.getState().bySession[SID]!
const seed = (): void => {
  useChatStore.setState({ activeSessionId: SID, bySession: { [SID]: { ...emptyBucket(), historyLoaded: true } } })
}

bindEngineEvents()

describe('子会话目录与实时镜像', () => {
  it('subagents.updated 整段替换快照，并清掉已不在目录里的子会话的活动镜像', () => {
    seed()
    emit({ method: 'subagents.activity', params: { sessionId: SID, subagentId: 'c1', activity: { turn: 1 } } })
    emit({ method: 'subagents.activity', params: { sessionId: SID, subagentId: 'gone', activity: { turn: 2 } } })
    expect(bucket().subagentActivity).toEqual({ c1: { turn: 1 }, gone: { turn: 2 } })
    emit({ method: 'subagents.updated', params: { sessionId: SID, subagents: [subagent('c1', 'running')] } })
    expect(bucket().subagents.map((entry) => entry.id)).toEqual(['c1'])
    expect(bucket().subagentActivity).toEqual({ c1: { turn: 1 } })
    // 空目录也写：全部结束是用户可见状态
    emit({ method: 'subagents.updated', params: { sessionId: SID, subagents: [] } })
    expect(bucket().subagents).toEqual([])
    expect(bucket().subagentActivity).toEqual({})
  })

  it('subagents.activity 只落已存在的会话桶：没有桶不凭空建', () => {
    emit({ method: 'subagents.activity', params: { sessionId: 'never-opened', subagentId: 'c1', activity: { turn: 0 } } })
    expect(useChatStore.getState().bySession['never-opened']).toBeUndefined()
  })
})

describe('subagent 调用绑定子会话', () => {
  it('tool.completed 带 subagent 时把记录绑到对应工具行，其余行不动', () => {
    seed()
    emit({ method: 'tool.started', params: { sessionId: SID, callId: 'call-1', name: 'subagent', kind: 'read', summary: 'subagent(审查改动)' } })
    emit({ method: 'tool.started', params: { sessionId: SID, callId: 'call-2', name: 'read', kind: 'read', summary: 'read(a.ts)' } })
    const record = { childSessionId: 'c1', name: 'reviewer', type: 'general' }
    emit({ method: 'tool.completed', params: { sessionId: SID, callId: 'call-1', summary: '已交给后台子智能体 reviewer', subagent: record } })
    const [first, second] = bucket().messages
    expect(first).toMatchObject({ type: 'tool', id: 'call-1', status: 'ok', subagent: record })
    expect(second).toMatchObject({ type: 'tool', id: 'call-2', status: 'running' })
    expect(second.type === 'tool' && second.subagent !== undefined ? '绑上了别人的记录' : undefined).toBeUndefined()
  })

  it('前台调用还没返回时，目录快照按 parentCallId 先把行绑到子会话；结果到达时 tool.completed 写同一份事实', () => {
    seed()
    emit({ method: 'tool.started', params: { sessionId: SID, callId: 'call-1', name: 'skill', kind: 'read', summary: 'skill(review)' } })
    emit({ method: 'tool.started', params: { sessionId: SID, callId: 'call-2', name: 'read', kind: 'read', summary: 'read(a.ts)' } })
    expect(bucket().messages[0]).toMatchObject({ type: 'tool', id: 'call-1' })
    expect(bucket().messages[0]).not.toHaveProperty('subagent')
    emit({ method: 'subagents.updated', params: { sessionId: SID, subagents: [{ ...subagent('c1', 'running'), type: 'skill:review', skill: 'review', parentCallId: 'call-1' }] } })
    // 运行中就是子智能体行（技能 fork 要等子会话结束 skill 调用才返回）；别的工具行不沾
    expect(bucket().messages[0]).toMatchObject({ type: 'tool', id: 'call-1', status: 'running', subagent: { childSessionId: 'c1', name: 'c1', type: 'skill:review' } })
    expect(bucket().messages[1]).not.toHaveProperty('subagent')
    // 行已绑后，后续快照不换 messages 的引用（状态由行从目录读）
    const before = bucket().messages
    emit({ method: 'subagents.updated', params: { sessionId: SID, subagents: [{ ...subagent('c1', 'completed'), type: 'skill:review', skill: 'review', parentCallId: 'call-1' }] } })
    expect(bucket().messages).toBe(before)
    const record = { childSessionId: 'c1', name: 'c1', type: 'skill:review' }
    emit({ method: 'tool.completed', params: { sessionId: SID, callId: 'call-1', summary: '审查报告', subagent: record } })
    expect(bucket().messages[0]).toMatchObject({ type: 'tool', id: 'call-1', status: 'ok', subagent: record })
  })
})

describe('合成回合的边界条目', () => {
  const origin: SubagentTurnOrigin = { kind: 'subagent', names: ['reviewer'] }
  const HOST_MESSAGE = '[cogent:subagent] reviewer 已完成'

  it('宿主消息留成隐藏的用户条目当边界：终态只替换这一回合，上一回合的回答原样保留', () => {
    seed()
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [SID]: { ...bucket(), messages: [
      { id: 'u1', role: 'user', content: '帮我查一下', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: '已经让 reviewer 去找了。', timestamp: 2 }
    ] } } }))
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'run-s', turnId: 'turn-s', origin } })
    expect(bucket().messages.at(-1)).toMatchObject({ role: 'user', id: 'turn-s', hidden: true, origin, content: '' })
    expect(bucket().runtime).toMatchObject({ running: true, runId: 'run-s' })

    emit({ method: 'run.completed', params: { sessionId: SID, runId: 'run-s', messages: [
      { id: 'a2', role: 'assistant', content: 'reviewer 回报：找到了。', timestamp: 11, origin }
    ] } })
    // 回归：RunCoordinator.deliver 的真实事件只有 origin 没有 input，终态也不能替换上一回合的回答
    expect(bucket().messages.map((item) => item.id)).toEqual(['u1', 'a1', 'turn-s', 'a2'])
    expect(bucket().messages[1]).toMatchObject({ role: 'assistant', content: '已经让 reviewer 去找了。' })
    expect(bucket().messages[3]).toMatchObject({ role: 'assistant', origin })
    expect(bucket().turnOutcomes['turn-s']).toBe('completed')
    expect(bucket().runtime.running).toBe(false)
  })

  it('带宿主输入正文的事件形态同样留隐藏边界条目，并保住正文', () => {
    seed()
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [SID]: { ...bucket(), messages: [
      { id: 'u1', role: 'user', content: '帮我查一下', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: '已经让 reviewer 去找了。', timestamp: 2 }
    ] } } }))
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'run-s', turnId: 'turn-s', input: { text: HOST_MESSAGE, timestamp: 10 }, origin } })
    expect(bucket().messages.at(-1)).toMatchObject({ role: 'user', id: 'turn-s', hidden: true, origin, content: HOST_MESSAGE })
    emit({ method: 'run.completed', params: { sessionId: SID, runId: 'run-s', messages: [
      { id: 'a2', role: 'assistant', content: 'reviewer 回报：找到了。', timestamp: 11, origin }
    ] } })
    expect(bucket().messages.map((item) => item.id)).toEqual(['u1', 'a1', 'turn-s', 'a2'])
  })

  it('没有历史也成立：合成回合的回答不会因为找不到用户消息而被整段丢弃', () => {
    seed()
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'run-s', turnId: 'turn-s', origin } })
    emit({ method: 'run.completed', params: { sessionId: SID, runId: 'run-s', messages: [{ id: 'a1', role: 'assistant', content: '找到了。', timestamp: 11 }] } })
    expect(bucket().messages.map((item) => item.id)).toEqual(['turn-s', 'a1'])
  })

  it('续写指令不成边界（run.started 无 input 且无 origin）：它要与截断段合成一个回合，由终态整段替换', () => {
    seed()
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'run-c', turnId: 'turn-c' } })
    expect(bucket().messages).toEqual([])
    expect(bucket().runtime.running).toBe(true)
  })

  it('普通用户手输 [cogent:continue] 或 [cogent:subagent]（带 input 且无 origin）正常渲染为可见用户气泡', () => {
    seed()
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'run-u1', turnId: 'turn-u1', input: { text: '[cogent:continue] 用户提问', timestamp: 10 } } })
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'run-u2', turnId: 'turn-u2', input: { text: '[cogent:subagent] 用户提问', timestamp: 20 } } })
    expect(bucket().messages).toMatchObject([
      { id: 'turn-u1', role: 'user', content: '[cogent:continue] 用户提问' },
      { id: 'turn-u2', role: 'user', content: '[cogent:subagent] 用户提问' }
    ])
    expect(bucket().messages.every((item) => item.type === undefined && item.hidden !== true)).toBe(true)
  })

  it('合成回合途中合流第二个子智能体：subagents.originUpdated 与 run.completed 同步更新边界来源', () => {
    seed()
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'run-m', turnId: 'turn-m', origin } })
    const mergedOrigin: SubagentTurnOrigin = {
      kind: 'subagent',
      names: ['reviewer', 'scout'],
      status: 'completed',
      summary: '两份结果汇总'
    }
    emit({ method: 'subagents.originUpdated', params: { sessionId: SID, turnId: 'turn-m', origin: mergedOrigin } })
    expect(bucket().messages[0]).toMatchObject({ role: 'user', hidden: true, origin: mergedOrigin })
    const terminalOrigin: SubagentTurnOrigin = { kind: 'subagent', names: ['reviewer', 'scout', 'planner'], status: 'completed' }
    emit({ method: 'run.completed', params: { sessionId: SID, runId: 'run-m', messages: [{ id: 'a-end', role: 'assistant', content: '全部汇总完毕。', timestamp: 20, origin: terminalOrigin }] } })
    expect(bucket().messages[0]).toMatchObject({ role: 'user', hidden: true, origin: terminalOrigin })
  })
})
