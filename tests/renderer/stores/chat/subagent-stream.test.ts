/**
 * 子会话过程直播（子会话座）：`subagents.stream` 的事件流转译进子会话自己的会话桶——
 * run.started 带历史快照、输入气泡、逐字增量（与主会话同一份批处理）、工具起止、终态以权威转录
 * 整段替换并保留本次运行输入气泡的直播 id；桶的回收（观看登记、在跑保留、随父会话删除与归档
 * 级联、断线整批回收）；父会话历史水合期间直播事件实时落桶、历史重放不再过一遍；停止钮以目录为准。
 * 真 bindEngineEvents 接线（不测复制品），window.cogent 可编程 stub，形状同 store.test.ts。
 */
import type { ChatMessage, EngineEvent, SubagentState } from '@/env.d'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bindEngineEvents } from '@/stores/chat/events'
import { flattenSegments } from '@/stores/chat/flatten'
import { stopSubagent, watchSubagent } from '@/stores/chat/subagent-stream'
import { emptyBucket, useChatStore } from '@/stores/chat/store'

type EventHandler = (event: unknown) => void
const handlers: EventHandler[] = []
const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>().mockResolvedValue([])

window.cogent = {
  engineRequest,
  onEngineEvent: (handler: EventHandler) => { handlers.push(handler); return () => {} }
} as unknown as typeof window.cogent

const emit = (event: unknown): void => {
  for (const handler of [...handlers]) handler(event)
}

const PARENT = 'parent-1'
const CHILD = 'child-1'
/** 本次激活的改动回合 id：直播里 runId 与输入气泡的 messageId 都从它派生 */
const RUN = 'sub-child-1-2'
type StreamEvent = Extract<EngineEvent, { method: 'subagents.stream' }>['params']['event']
const stream = (event: StreamEvent, subagentId = CHILD): void => {
  emit({ method: 'subagents.stream', params: { sessionId: PARENT, subagentId, event } })
}

const message = (id: string, role: 'user' | 'assistant', content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role, content, timestamp: 1, ...extra })
const HISTORY: ChatMessage[] = [message('u1', 'user', '上一轮的任务'), message('a1', 'assistant', '上一轮的报告')]
const subagent = (id: string, status: SubagentState['status'], extra: Partial<SubagentState> = {}): SubagentState => ({
  id, parentSessionId: PARENT, name: id, type: 'general', description: '', status, depth: 1, fork: false, background: true, activations: 1, createdAt: 1, ...extra
})
const child = () => useChatStore.getState().bySession[CHILD]
const seedParent = (subagents: SubagentState[] = []): void => {
  useChatStore.setState({ bySession: { [PARENT]: { ...emptyBucket(), subagents } } })
}

const initialState = { ...useChatStore.getState() }
beforeEach(() => {
  useChatStore.setState(initialState, true)
  engineRequest.mockReset().mockResolvedValue({})
})

bindEngineEvents()

describe('过程直播', () => {
  it('一次运行：历史快照 → 输入气泡 → 逐字增量 → 工具起止 → 终态以权威转录整段替换', async () => {
    // 过程页开着：看着的桶在终态后保留，才看得到终态落定的结果
    const unwatch = watchSubagent(CHILD)
    seedParent()
    stream({ method: 'run.started', params: { runId: RUN, messages: HISTORY } })
    // 桶建在子会话 id 上（不在父会话上），历史整段落桶，置运行位
    expect(Object.keys(useChatStore.getState().bySession)).toEqual([PARENT, CHILD])
    expect(child()?.messages.map((item) => item.id)).toEqual(['u1', 'a1'])
    expect(child()?.runtime).toMatchObject({ running: true, stopping: false, lastRunOutcome: null })

    // 输入气泡带本次激活的改动回合 id 当回合身份（与转录投影里用户消息的 turnId 同一个值）
    stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '审查 src/a.ts', timestamp: 7 } })
    expect(child()?.messages.at(-1)).toMatchObject({ role: 'user', id: `${RUN}:1`, content: '审查 src/a.ts', timestamp: 7, turnId: RUN })

    // 增量与主会话同一份批处理（30ms 一拍）：思考与正文各进各的字段
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '先看', kind: 'thinking' } })
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '一眼', kind: 'thinking' } })
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '结论', kind: 'text' } })
    await vi.waitFor(() => expect(child()?.messages.at(-1)).toMatchObject({ role: 'assistant', placeholder: true, thinking: '先看一眼', content: '结论' }))
    const placeholderId = child()?.messages.at(-1)?.id

    // 工具开始：尾部占位封段定格（id 不变），再落一张运行中的卡；在途的增量先排空
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '。', kind: 'text' } })
    stream({ method: 'tool.started', params: { callId: 'call-1', name: 'read', kind: 'read', summary: 'read(a.ts)' } })
    const sealed = child()?.messages.at(-2)
    expect(sealed).toMatchObject({ id: placeholderId, role: 'assistant', placeholder: false, content: '结论。' })
    expect(child()?.messages.at(-1)).toMatchObject({ type: 'tool', id: 'call-1', name: 'read', toolKind: 'read', summary: 'read(a.ts)', status: 'running' })
    stream({ method: 'tool.progress', params: { callId: 'call-1', text: 'a.ts:1' } })
    expect(child()?.messages.at(-1)).toMatchObject({ progress: 'a.ts:1' })
    stream({ method: 'tool.completed', params: { callId: 'call-1', isError: false, summary: '读到 12 行', fileRefs: [{ path: 'D:/ws/a.ts' }] } })
    const closed = child()?.messages.at(-1)
    expect(closed).toMatchObject({ type: 'tool', id: 'call-1', status: 'ok', resultSummary: '读到 12 行', fileRefs: [{ path: 'D:/ws/a.ts' }] })
    // 进度是运行中的快照：卡收口后不再带着
    expect(closed?.type === 'tool' ? closed.progress : '不是工具卡').toBeUndefined()

    // 终态：权威转录整段替换直播项；本次运行的输入气泡保留直播 id（回合 key 不换），回合结果记在末回合
    const transcript = [
      ...HISTORY,
      message('u2', 'user', '审查 src/a.ts'),
      message('a2', 'assistant', '', { toolCalls: [{ callId: 'call-1', name: 'read', kind: 'read', summary: 'read(a.ts)', status: 'ok', resultSummary: '读到 12 行' }] }),
      message('a3', 'assistant', '最终结论')
    ]
    stream({ method: 'run.completed', params: { runId: RUN, messages: transcript } })
    expect(child()?.messages.map((item) => item.id)).toEqual(['u1', 'a1', `${RUN}:1`, 'call-1', 'a3'])
    expect(child()?.messages.at(-1)).toMatchObject({ role: 'assistant', content: '最终结论' })
    expect(child()?.turnOutcomes).toEqual({ [`${RUN}:1`]: 'completed' })
    expect(child()?.runtime).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'completed', lastError: null })
    // 直播只落子会话桶：父会话的桶不动
    expect(useChatStore.getState().bySession[PARENT]?.messages).toEqual([])
    unwatch()
  })

  it('没赶上 run.started（渲染层在子会话跑到一半时重载）：有增量就有运行，照样按直播呈现', async () => {
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '写到', kind: 'text' } })
    await vi.waitFor(() => expect(child()?.messages.at(-1)).toMatchObject({ role: 'assistant', placeholder: true, content: '写到' }))
    expect(child()?.runtime.running).toBe(true)
  })

  it('终态按原因分：出错记 failed 与原因；被停下记 stopped；没有输入气泡的运行不把结果记到上一轮', () => {
    const unwatch = watchSubagent(CHILD)
    // 带着历史起的运行刚起就失败：没有输入气泡，上一轮的历史回合不被改标
    stream({ method: 'run.started', params: { runId: RUN, messages: HISTORY } })
    stream({ method: 'run.failed', params: { runId: RUN, reason: 'error', message: '401 unauthorized' } })
    expect(child()?.runtime).toMatchObject({ running: false, lastRunOutcome: 'failed', lastError: '401 unauthorized' })
    expect(child()?.turnOutcomes).toEqual({})
    expect(child()?.messages.map((item) => item.id)).toEqual(['u1', 'a1'])
    // 下一次运行开始：上一次的错误随之清掉
    stream({ method: 'run.started', params: { runId: RUN } })
    stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '任务', timestamp: 1 } })
    stream({ method: 'run.failed', params: { runId: RUN, reason: 'aborted', message: '已停止' } })
    expect(child()?.runtime).toMatchObject({ running: false, lastRunOutcome: 'stopped', lastError: null })
    expect(child()?.turnOutcomes).toEqual({ [`${RUN}:1`]: 'stopped' })
    unwatch()
  })

  it('终态不带权威转录（宿主读不出转录）：半截占位定格、没跑完的工具卡标 blocked，运行位复位', () => {
    const unwatch = watchSubagent(CHILD)
    stream({ method: 'run.started', params: { runId: RUN } })
    stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '任务', timestamp: 1 } })
    stream({ method: 'tool.started', params: { callId: 'call-1', name: 'bash', kind: 'exec', summary: 'npm test' } })
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '跑到一半', kind: 'text' } })
    stream({ method: 'run.failed', params: { runId: RUN, reason: 'aborted', message: '已停止' } })
    expect(child()?.messages.map((item) => (item.type === undefined ? `${item.role}:${item.content}:${item.placeholder}` : `${item.type}:${item.id}:${'status' in item ? item.status : ''}`)))
      .toEqual(['user:任务:undefined', 'tool:call-1:blocked', 'assistant:跑到一半:false'])
    expect(child()?.runtime).toMatchObject({ running: false, lastRunOutcome: 'stopped' })
    unwatch()
  })

  it('再次激活：run.started 的历史快照整段替换旧内容；读不出转录（不带 messages）就保留手里的', () => {
    const unwatch = watchSubagent(CHILD)
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [CHILD]: { ...emptyBucket(), messages: flattenSegments(HISTORY) } } }))
    const next = [...HISTORY, message('u2', 'user', '第二次的任务'), message('a2', 'assistant', '第二次的报告')]
    stream({ method: 'run.started', params: { runId: RUN, messages: next } })
    expect(child()?.messages.map((item) => item.id)).toEqual(['u1', 'a1', 'u2', 'a2'])
    stream({ method: 'run.completed', params: { runId: RUN } })
    expect(child()?.messages.map((item) => item.id)).toEqual(['u1', 'a1', 'u2', 'a2'])
    unwatch()
  })
})

describe('桶的回收', () => {
  it('没人看的桶终态即删；看着的留着；在跑时关掉标签也留着，终态后才删', async () => {
    stream({ method: 'run.started', params: { runId: RUN } })
    stream({ method: 'run.completed', params: { runId: RUN, messages: HISTORY } })
    expect(child()).toBeUndefined()

    const unwatch = watchSubagent(CHILD)
    stream({ method: 'run.started', params: { runId: RUN } })
    stream({ method: 'run.completed', params: { runId: RUN, messages: HISTORY } })
    expect(child()?.messages).toHaveLength(2)

    // 在跑时关掉标签：桶留到终态（中途点开就是完整过程）
    stream({ method: 'run.started', params: { runId: RUN } })
    unwatch()
    await Promise.resolve()
    expect(child()?.runtime.running).toBe(true)
    stream({ method: 'run.completed', params: { runId: RUN, messages: HISTORY } })
    expect(child()).toBeUndefined()
  })

  it('同一拍里卸载又挂回（StrictMode 双挂载）不回收', async () => {
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [CHILD]: emptyBucket() } }))
    const first = watchSubagent(CHILD)
    first()
    const second = watchSubagent(CHILD)
    await Promise.resolve()
    expect(child()).toBeDefined()
    second()
    await Promise.resolve()
    expect(child()).toBeUndefined()
  })

  it('父会话删除：它目录里子会话的桶一并删', async () => {
    seedParent([subagent(CHILD, 'completed')])
    stream({ method: 'run.started', params: { runId: RUN, messages: HISTORY } })
    expect(child()).toBeDefined()
    await useChatStore.getState().deleteSession(PARENT)
    expect(useChatStore.getState().bySession).toEqual({})
  })

  it('父会话归档：子会话的桶随它回收', async () => {
    seedParent([subagent(CHILD, 'completed')])
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [CHILD]: { ...emptyBucket(), messages: flattenSegments(HISTORY) } } }))
    await useChatStore.getState().archive(PARENT, true)
    expect(useChatStore.getState().bySession).toEqual({})
  })

  it('Host 断线：直播的桶整批回收（终态可能在断开期间错过，重连后由过程页回查）', () => {
    seedParent([subagent(CHILD, 'running')])
    stream({ method: 'run.started', params: { runId: RUN } })
    expect(child()).toBeDefined()
    emit({ method: 'host.disconnected', params: { message: 'Host exited' } })
    expect(child()).toBeUndefined()
  })
})

describe('直播与父会话的水合、目录快照', () => {
  it('父会话历史水合期间的直播事件实时落桶；历史重放不再过一遍（气泡与增量不重复）', async () => {
    let release!: (value: unknown) => void
    engineRequest.mockImplementation((method) => method === 'session.messages' ? new Promise((resolve) => { release = resolve }) : Promise.resolve([]))
    const loading = useChatStore.getState().selectSession(PARENT)
    stream({ method: 'run.started', params: { runId: RUN, messages: [] } })
    stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '任务', timestamp: 1 } })
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '写', kind: 'text' } })
    release({ messages: [], eventWatermark: 100 })
    await loading
    await vi.waitFor(() => expect(child()?.messages.at(-1)).toMatchObject({ role: 'assistant', content: '写' }))
    expect(child()?.messages.filter((item) => item.type === undefined && item.role === 'user')).toHaveLength(1)
  })

  it('目录快照把过程页里孙代的前台调用行也先绑到它自己的子会话', () => {
    const unwatch = watchSubagent(CHILD)
    stream({ method: 'run.started', params: { runId: RUN } })
    stream({ method: 'tool.started', params: { callId: 'call-g', name: 'subagent', kind: 'read', summary: 'subagent(找入口)' } })
    emit({ method: 'subagents.updated', params: { sessionId: PARENT, subagents: [subagent(CHILD, 'running'), subagent('g1', 'running', { parentCallId: 'call-g' })] } })
    expect(child()?.messages.at(-1)).toMatchObject({ type: 'tool', id: 'call-g', subagent: { childSessionId: 'g1', name: 'g1', type: 'general' } })
    unwatch()
    stream({ method: 'run.completed', params: { runId: RUN } })
  })
})

describe('停止钮', () => {
  it('目录说在跑就发停止请求，没有桶也发、不凭空建桶；空闲行不发', async () => {
    seedParent([subagent(CHILD, 'completed')])
    await stopSubagent(PARENT, CHILD)
    expect(engineRequest).not.toHaveBeenCalled()

    seedParent([subagent(CHILD, 'running')])
    await stopSubagent(PARENT, CHILD)
    expect(engineRequest).toHaveBeenCalledExactlyOnceWith('session.subagentInterrupt', { sessionId: PARENT, subagentId: CHILD })
    expect(child()).toBeUndefined()
  })

  it('有桶先乐观置停止位；引擎拒绝只收本次操作：停止位复位、原因落错误条，运行位不动', async () => {
    const unwatch = watchSubagent(CHILD)
    seedParent([subagent(CHILD, 'running')])
    stream({ method: 'run.started', params: { runId: RUN } })
    engineRequest.mockRejectedValueOnce(new Error('引擎不可用'))
    const stopping = stopSubagent(PARENT, CHILD)
    expect(child()?.runtime.stopping).toBe(true)
    await stopping
    expect(child()?.runtime).toMatchObject({ stopping: false, running: true, lastError: '引擎不可用' })
    // 终态到达：停止位由终态消费
    stream({ method: 'run.failed', params: { runId: RUN, reason: 'aborted', message: '已停止' } })
    expect(child()?.runtime.stopping).toBe(false)
    unwatch()
  })

  it('停止与终态赛跑、终态先到：停止位已被终态消费，请求回来后不再回写', async () => {
    seedParent([subagent(CHILD, 'running')])
    const unwatch = watchSubagent(CHILD)
    stream({ method: 'run.started', params: { runId: RUN } })
    let release!: (value: unknown) => void
    engineRequest.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const stopping = stopSubagent(PARENT, CHILD)
    expect(child()?.runtime.stopping).toBe(true)
    stream({ method: 'run.failed', params: { runId: RUN, reason: 'aborted', message: '已停止' } })
    expect(child()?.runtime).toMatchObject({ stopping: false, running: false, lastRunOutcome: 'stopped' })
    release({ ok: true })
    await stopping
    expect(child()?.runtime).toMatchObject({ stopping: false, lastError: null })
    unwatch()
  })

  it('错过 run.started 的中途增量先建未对齐历史的桶（historyLoaded 保持假），收到 run.started 后标已对齐', async () => {
    seedParent([subagent(CHILD, 'running')])
    const unwatch = watchSubagent(CHILD)
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '半路片段', kind: 'text' } })
    await vi.waitFor(() => expect(child()?.messages.at(-1)).toMatchObject({ content: '半路片段' }))
    expect(child()?.historyLoaded).not.toBe(true)

    stream({ method: 'run.started', params: { runId: RUN, messages: HISTORY } })
    expect(child()?.historyLoaded).toBe(true)
    expect(child()?.messages.map((item) => item.id)).toEqual(['u1', 'a1'])
    unwatch()
  })

  it('重载错过 run.started 时，input.delivered / tool.started / tool.progress / tool.completed 均激活直播运行态', () => {
    const unwatch = watchSubagent(CHILD)
    stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '中途输入', timestamp: 5 } })
    expect(child()?.runtime.running).toBe(true)
    expect(child()?.historyLoaded).not.toBe(true)
    emit({ method: 'host.disconnected', params: { message: 'reset' } })

    stream({ method: 'tool.started', params: { callId: 'call-x', name: 'bash', kind: 'exec', summary: 'run' } })
    expect(child()?.runtime.running).toBe(true)
    emit({ method: 'host.disconnected', params: { message: 'reset' } })

    stream({ method: 'tool.progress', params: { callId: 'call-x', text: 'line' } })
    expect(child()?.runtime.running).toBe(true)
    emit({ method: 'host.disconnected', params: { message: 'reset' } })

    stream({ method: 'tool.completed', params: { callId: 'call-x', isError: false, summary: 'done' } })
    expect(child()?.runtime.running).toBe(true)
    unwatch()
  })

  it('Host 断线清理未入父目录的孤立子桶，并清掉残留的 runs 映射', () => {
    // 不写父桶 subagents：直接产生孤立子桶与 runs 映射
    stream({ method: 'run.started', params: { runId: 'old-run-id' } })
    expect(child()).toBeDefined()
    emit({ method: 'host.disconnected', params: { message: 'Host exited' } })
    expect(child()).toBeUndefined()

    // 重连后若跳过 run.started 直接到 input.delivered，不得复用断线前残留的 turnId
    stream({ method: 'input.delivered', params: { messageId: 'new:1', text: '重连后输入', timestamp: 9 } })
    expect(child()?.messages.at(-1)).toMatchObject({ role: 'user', id: 'new:1' })
    const delivered = child()?.messages.at(-1)
    expect(delivered !== undefined && delivered.type === undefined ? delivered.turnId : 'invalid').toBeUndefined()
  })

  it('子会话完成后（无论是否有人观看），迟到的 retry.changed 不得重新标记为运行中', async () => {
    const lateRetry = {
      itemId: `retry:${RUN}:r1`,
      operationId: RUN,
      runId: RUN,
      requestId: 'r1',
      revision: 2,
      scope: 'subagent' as const,
      retryIndex: 1,
      maxRetries: 3,
      retryDelayMs: 1000,
      category: 'rate_limit' as const,
      status: 'waiting' as const,
      canRetryNow: false as const,
      updatedAt: 10
    }
    const unwatch = watchSubagent(CHILD)
    stream({ method: 'run.started', params: { runId: RUN, messages: HISTORY } })
    stream({ method: 'run.completed', params: { runId: RUN, messages: HISTORY } })
    expect(child()?.runtime.running).toBe(false)
    stream({ method: 'retry.changed', params: lateRetry })
    expect(child()?.runtime.running).toBe(false)
    expect(child()?.runtime.retry).toBeUndefined()
    unwatch()
    await Promise.resolve()

    // 无人观看、桶已回收后再来迟到重试事件，也不得新建运行中的桶
    stream({ method: 'retry.changed', params: { ...lateRetry, revision: 3 } })
    expect(child()).toBeUndefined()
  })
})
