/**
 * chat store 事件驱动行为测试（docs/模块/测试.md）：window.cogent
 * 可编程 stub + bindEngineEvents 驱动**真实接线**（不测复制品）—— 事件 →
 * 会话桶手术的全链路。重点钉保留式呈现的 store 侧手术：
 * - compaction.pruned standalone 行立即落尾；
 * - compaction.completed 时间序落点 + 同检查点 standalone 撤销 + 副行随条配对；
 * - run.completed 终态替换不吞压缩条/副行（keptCompaction 并回）；
 * - submit 边界失败：IPC 前缀剥壳 + 乐观消息回滚（R10）。
 * 纯函数部分见 flatten.test.ts；projectDefaultMode（F6 解析链一环）随本件。
 * 2026-11-17 会话状态重构 P1：断言自平行 map 迁到 bySession 桶，判据不变。
 */
import type { ChatMessage } from '@/env.d'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project'
import { useHomeStore } from '@/stores/home'
import { useWorkspaceStore } from '@/stores/workspace'
import { bindEngineEvents } from '@/stores/chat/events'
import { emptyBucket, patchBucket, projectDefaultMode, useChatStore } from '@/stores/chat/store'
import type { MessageItem } from '@/stores/chat/types'

// 回合用例只验证 store 和视图，声音由通知专项覆盖。
vi.mock('@/lib/notify', async (load) => ({
  ...await load<typeof import('@/lib/notify')>(),
  notifyEvent: vi.fn()
}))

// ———— window.cogent 可编程 stub（模块加载前就位，bindEngineEvents 才拿得到） ————

type EventHandler = (event: unknown) => void
const handlers: EventHandler[] = []
const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>().mockResolvedValue([])
const respondApproval = vi.fn().mockResolvedValue(undefined)

window.cogent = {
  engineRequest,
  respondApproval,
  onEngineEvent: (handler: EventHandler) => {
    handlers.push(handler)
    return () => {}
  }
} as unknown as typeof window.cogent

const emit = (event: Parameters<EventHandler>[0]): void => {
  for (const handler of [...handlers]) handler(event)
}

// ———— 状态隔离：每测试回滚到初照（zustand 动作引用稳定，快照含动作可整体替换） ————

const initialState = { ...useChatStore.getState() }
beforeEach(() => {
  useChatStore.setState(initialState, true)
  engineRequest.mockReset().mockImplementation((method) => Promise.resolve(method === 'agent.abort' ? { aborted: true } : []))
  respondApproval.mockClear()
})

const SID = 's1'
/** 预置消息桶（直写 store，绕开 submit 的乐观路径）。视图态同步置 chat：
 *  生产里"有活动会话"必然是 chat 态（openSession/send 都会翻转 home store），
 *  submit 的物化条件按视图态优先，seed 不对齐会误入
 *  "新聊天强制物化"分支 */
const seedMessages = (items: MessageItem[]): void => {
  useHomeStore.setState({ session: { kind: 'chat', chatId: SID } })
  useChatStore.setState((state) => ({
    bySession: { ...state.bySession, [SID]: { ...emptyBucket(), historyLoaded: true, messages: items } },
    activeSessionId: SID
  }))
}
const messages = (): MessageItem[] => useChatStore.getState().bySession[SID]?.messages ?? []

const userMsg = (content: string, at: number): ChatMessage => ({ id: `u-${content}`, role: 'user', content, timestamp: at })
const assistantMsg = (content: string, at: number): ChatMessage => ({ id: `a-${content}`, role: 'assistant', content, timestamp: at })

bindEngineEvents()

describe('session.rewound 历史失效', () => {
  it('活动会话立即重拉；发起方（rewinding）跳过自己的广播', async () => {
    seedMessages([userMsg('问题', 100)])
    engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.messages'
      ? { messages: [], runtime: { running: false } }
      : []))
    // 发起方在回退在途时收到自己的广播：不重复拉取，由 RPC 返回快照接管。
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({ ...bucket, runtime: { ...bucket.runtime, rewinding: true } })))
    emit({ method: 'session.rewound', params: { sessionId: SID } })
    expect(engineRequest).not.toHaveBeenCalledWith('session.messages', expect.anything())
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({ ...bucket, runtime: { ...bucket.runtime, rewinding: false } })))
    emit({ method: 'session.rewound', params: { sessionId: SID } })
    await vi.waitFor(() => expect(engineRequest).toHaveBeenCalledWith('session.messages', { sessionId: SID }))
  })

  it('非活动会话只标脏，下次进入再拉', () => {
    seedMessages([userMsg('问题', 100)])
    useChatStore.setState({ activeSessionId: 'other' })
    emit({ method: 'session.rewound', params: { sessionId: SID } })
    expect(useChatStore.getState().bySession[SID]?.historyLoaded).toBe(false)
    expect(engineRequest).not.toHaveBeenCalledWith('session.messages', { sessionId: SID })
  })

  it('历史水合在途时收到水位之后的 session.rewound，重放后立即重拉而非死锁', async () => {
    let calls = 0
    let resolveFirst!: (value: unknown) => void
    engineRequest.mockImplementation((method) => {
      if (method !== 'session.messages') return Promise.resolve([])
      calls++
      if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve })
      return Promise.resolve({ messages: [userMsg('回退后历史', 200)], runtime: { running: false }, eventWatermark: 20 })
    })
    const loading = useChatStore.getState().selectSession(SID)
    emit({ method: 'session.rewound', sequence: 15, params: { sessionId: SID } })
    resolveFirst({ messages: [userMsg('旧快照', 100)], runtime: { running: false }, eventWatermark: 10 })
    await loading
    expect(calls).toBe(2)
    expect(messages().map((m) => (m as ChatMessage).content)).toEqual(['回退后历史'])
    expect(useChatStore.getState().bySession[SID]?.historyLoaded).toBe(true)
  })

  it('subagents.stream 不进入父会话水合缓冲，超过 4096 条也不触发溢出重拉', async () => {
    let calls = 0
    let release!: (value: unknown) => void
    engineRequest.mockImplementation((method) => {
      if (method !== 'session.messages') return Promise.resolve([])
      calls++
      return new Promise((resolve) => { release = resolve })
    })
    const loading = useChatStore.getState().selectSession(SID)
    for (let i = 0; i < 4200; i++) {
      emit({ method: 'subagents.stream', params: { sessionId: SID, subagentId: 'c-flood', event: { method: 'message.delta', params: { messageId: 'm1', kind: 'text', delta: 'a' } } } })
    }
    release({ messages: [userMsg('父历史', 100)], runtime: { running: false }, eventWatermark: 1 })
    await loading
    expect(calls).toBe(1)
    expect(useChatStore.getState().bySession[SID]?.historyLoaded).toBe(true)
  })

  it('rewind 清理被回退回合的产物/改动、轮换 owner、删除孤立子会话桶与工作区标签，且回退中拒绝 submitInput', async () => {
    const keepUser = { ...userMsg('保留', 10), turnId: 't-keep' }
    const dropUser = { ...userMsg('丢弃', 20), turnId: 't-drop' }
    const subKeep = { id: 'sub-keep', parentSessionId: SID, name: 'k', type: 'explore', description: 'k', status: 'completed' as const, depth: 1, fork: false, background: true, activations: 1, createdAt: 1 }
    const subDrop = { id: 'sub-drop', parentSessionId: SID, name: 'd', type: 'explore', description: 'd', status: 'completed' as const, depth: 1, fork: false, background: true, activations: 1, createdAt: 2 }
    const initialOwner = {}
    useHomeStore.setState({ session: { kind: 'chat', chatId: SID } })
    useChatStore.setState((state) => ({
      activeSessionId: SID,
      bySession: {
        ...state.bySession,
        [SID]: {
          ...emptyBucket(),
          owner: initialOwner,
          historyLoaded: true,
          messages: [keepUser, dropUser],
          subagents: [subKeep, subDrop],
          outputs: {
            't-keep': { sessionId: SID, turnId: 't-keep', revision: 1, active: [], stale: [] },
            't-drop': { sessionId: SID, turnId: 't-drop', revision: 1, active: [], stale: [] }
          } as unknown as ReturnType<typeof emptyBucket>['outputs'],
          outputErrors: { 't-drop': 'old', history: 'err' },
          changes: {
            't-keep': { version: 1, sessionId: SID, turnId: 't-keep', revision: 1, state: 'ready', coverage: 'tools-only', totalAdded: 0, totalDeleted: 0, incompleteCount: 0, warnings: [], items: [] },
            't-drop': { version: 1, sessionId: SID, turnId: 't-drop', revision: 1, state: 'ready', coverage: 'tools-only', totalAdded: 1, totalDeleted: 0, incompleteCount: 0, warnings: [], items: [] }
          },
          changeErrors: { 't-drop': 'old' }
        },
        'sub-keep': emptyBucket(),
        'sub-drop': emptyBucket()
      }
    }))
    useWorkspaceStore.getState().reset()
    useWorkspaceStore.getState().openDiff({ sessionId: SID, turnId: 't-keep', changeId: 'c1', path: 'k.ts', absolutePath: '/k.ts', revision: 1 }, SID)
    useWorkspaceStore.getState().openDiff({ sessionId: SID, turnId: 't-drop', changeId: 'c2', path: 'd.ts', absolutePath: '/d.ts', revision: 1 }, SID)
    useWorkspaceStore.getState().openSubagent({ sessionId: SID, subagentId: 'sub-keep', title: 'k' }, SID)
    useWorkspaceStore.getState().openSubagent({ sessionId: SID, subagentId: 'sub-drop', title: 'd' }, SID)

    let resolveRewind!: (value: unknown) => void
    engineRequest.mockImplementation((method) => {
      if (method === 'session.rewind') return new Promise((resolve) => { resolveRewind = resolve })
      return Promise.resolve([])
    })
    const rewinding = useChatStore.getState().rewind(SID, 'entry-1')
    expect(await useChatStore.getState().submitInput({ text: '回退中发送' })).toBe(false)
    resolveRewind({ messages: [keepUser], subagents: [subKeep], runtime: { running: false }, restore: { text: '丢弃' } })
    await rewinding

    const bucket = useChatStore.getState().bySession[SID]!
    expect(bucket.owner).not.toBe(initialOwner)
    expect(Object.keys(bucket.outputs)).toEqual(['t-keep'])
    expect(bucket.outputErrors).toEqual({})
    expect(Object.keys(bucket.changes)).toEqual(['t-keep'])
    expect(bucket.changeErrors).toEqual({})
    expect(useChatStore.getState().bySession['sub-keep']).toBeDefined()
    expect(useChatStore.getState().bySession['sub-drop']).toBeUndefined()
    const tabs = useWorkspaceStore.getState().scopes[SID].tabs
    expect(tabs.filter((tab) => tab.kind === 'diff').map((tab) => tab.turnId)).toEqual(['t-keep'])
    expect(tabs.filter((tab) => tab.kind === 'subagent').map((tab) => tab.subagentId)).toEqual(['sub-keep'])
    useWorkspaceStore.getState().reset()
  })
})

describe('回合终态释放全部挂起交互', () => {
  it.each(['completed', 'aborted', 'error'] as const)('%s 清理当前回合四类面板，保留其他会话', (outcome) => {
    seedMessages([userMsg('问题', 100)])
    const pending = {
      pendingQuestions: [{ requestId: 'question', questions: [{ question: '继续吗', options: [{ label: '继续' }] }] }],
      pendingPlans: [{ requestId: 'plan', plan: '实施步骤' }]
    }
    useChatStore.setState((state) => ({ bySession: {
      ...state.bySession,
      [SID]: { ...state.bySession[SID]!, ...pending, runtime: { ...state.bySession[SID]!.runtime, running: true, runId: 'current' } },
      other: { ...emptyBucket(), ...pending }
    } }))
    // 旧回合的迟到终态不能关闭当前面板。
    emit({ method: 'run.completed', params: { sessionId: SID, runId: 'previous', messages: [] } })
    expect(useChatStore.getState().bySession[SID]!.pendingQuestions).toHaveLength(1)
    if (outcome === 'completed') emit({ method: 'run.completed', params: { sessionId: SID, runId: 'current', messages: [] } })
    else emit({ method: 'run.failed', params: { sessionId: SID, runId: 'current', reason: outcome, message: '结束', messages: [] } })
    const bucket = useChatStore.getState().bySession[SID]!
    expect(bucket.runtime.running).toBe(false)
    expect(bucket.pendingApprovals).toEqual([])
    expect(bucket.pendingElicitations).toEqual([])
    expect(bucket.pendingQuestions).toEqual([])
    expect(bucket.pendingPlans).toEqual([])
    expect(useChatStore.getState().bySession.other).toMatchObject(pending)
  })
})

describe('外部运行与历史水合', () => {
  it('外部项目换根/移除事件更新本地项目，文件工作面可按新根重新建立上下文', () => {
    const project = { id: 'external-project', name: '原项目', cwds: ['C:/A'], createdAt: 1 }
    useProjectStore.setState({ projects: [project] })
    emit({ method: 'project.changed', params: { projectId: project.id, summary: { ...project, cwds: ['C:/B'] } } })
    expect(useProjectStore.getState().projects[0].cwds).toEqual(['C:/B'])
    emit({ method: 'project.changed', params: { projectId: project.id } })
    expect(useProjectStore.getState().projects).toEqual([])
  })
  it('外部开始创建对应输入并置运行态，不改写上一条 user', () => {
    const old = userMsg('上一回合', 10)
    seedMessages([old, assistantMsg('旧答复', 20)])
    emit({ method: 'run.started', params: { sessionId: SID, runId: 'external-run', turnId: 'external-turn', input: { text: '外部任务', timestamp: 30 } } })
    expect(messages()[0]).toBe(old)
    expect(messages().at(-1)).toMatchObject({ id: 'external-turn', turnId: 'external-turn', content: '外部任务' })
    expect(useChatStore.getState().bySession[SID]!.runtime).toMatchObject({ running: true, runId: 'external-run' })
    emit({ method: 'run.completed', params: { sessionId: SID, runId: 'previous-run', messages: [] } })
    expect(useChatStore.getState().bySession[SID]!.runtime.running).toBe(true)
  })

  it('先收到工具事件仍须加载旧历史，并保留请求期间比快照新的工具', async () => {
    emit({ method: 'tool.started', sequence: 1, params: { sessionId: SID, callId: 'before-open', name: 'read', kind: 'read' } })
    let release!: (value: unknown) => void
    engineRequest.mockImplementation(method => method === 'session.messages' ? new Promise(resolve => { release = resolve }) : Promise.resolve([]))
    const loading = useChatStore.getState().selectSession(SID)
    emit({ method: 'tool.started', sequence: 11, params: { sessionId: SID, callId: 'new-tool', name: 'read', kind: 'read' } })
    release({ messages: [userMsg('磁盘历史', 1)], eventWatermark: 10, runtime: { running: true, runId: 'run' } })
    await loading
    expect(engineRequest).toHaveBeenCalledWith('session.messages', { sessionId: SID })
    expect(messages().map(item => item.id)).toEqual(['u-磁盘历史', 'new-tool'])
    expect(useChatStore.getState().bySession[SID]!.historyLoaded).toBe(true)
  })

  it('快照已含的事件不重复重放，断线使旧历史请求失效并显示结果待确认', async () => {
    let release!: (value: unknown) => void
    engineRequest.mockImplementation(method => method === 'session.messages' ? new Promise(resolve => { release = resolve }) : Promise.resolve([]))
    const loading = useChatStore.getState().selectSession(SID)
    emit({ method: 'run.started', sequence: 5, params: { sessionId: SID, runId: 'run', turnId: 'turn', input: { text: '任务', timestamp: 2 } } })
    emit({ method: 'host.disconnected', params: { message: 'Host exited' } })
    release({ messages: [userMsg('迟到快照', 1)], eventWatermark: 5, runtime: { running: true, runId: 'run' } })
    await loading
    expect(messages().some(item => item.type === undefined && item.content === '迟到快照')).toBe(false)
    expect(useChatStore.getState().bySession[SID]!.runtime).toMatchObject({ running: false, lastRunOutcome: null, lastError: '连接已断开，运行结果待确认' })
  })

  it('历史水合赶上运行中的技能 fork：调用行按目录种子绑到子会话（与 subagents.updated 同一手术）', async () => {
    engineRequest.mockImplementation(method => method === 'session.messages' ? Promise.resolve({
      messages: [{ id: 'a1', role: 'assistant', content: '', timestamp: 1, toolCalls: [
        { callId: 'call-1', name: 'skill', kind: 'read', summary: 'skill(review)', status: 'ok', startedAt: 2 }
      ] }],
      // 快照里的 ToolCallRecord 没有 running 一档：运行中的调用与已返回的同形，绑定记录要等结果才写
      subagents: [{ id: 'c1', parentSessionId: SID, name: 'c1', type: 'skill:review', description: '审查', status: 'running', depth: 1, fork: false, background: false, activations: 1, createdAt: 1, parentCallId: 'call-1' }],
      runtime: { running: true, runId: 'run' }, eventWatermark: 0
    }) : Promise.resolve([]))
    await useChatStore.getState().selectSession(SID)
    expect(messages()[0]).toMatchObject({ type: 'tool', id: 'call-1', subagent: { childSessionId: 'c1', type: 'skill:review' } })
    expect(useChatStore.getState().bySession[SID]!.subagents).toHaveLength(1)
  })
})

describe('初载不打开历史会话', () => {
  it('拉会话列表后落新聊天：不选中最近会话、不读历史、不建会话', async () => {
    const recent = { id: 'recent', title: '最近会话', createdAt: 1, updatedAt: 2 }
    engineRequest.mockImplementation((method) =>
      method === 'session.list' ? Promise.resolve([recent])
        : method === 'session.drafts' ? Promise.resolve([])
          : Promise.resolve(undefined))
    useHomeStore.setState({ session: { kind: 'new', draftId: 'startup-draft' } })
    await useChatStore.getState().load()
    expect(useChatStore.getState().sessions).toEqual([recent])
    expect(useChatStore.getState().activeSessionId).toBeNull()
    expect(useChatStore.getState().bySession).toEqual({})
    expect(useHomeStore.getState().session).toMatchObject({ kind: 'new' })
    expect(engineRequest).not.toHaveBeenCalledWith('session.messages', expect.anything())
    expect(engineRequest).not.toHaveBeenCalledWith('session.create', expect.anything())
  })
})

describe('审批调用关联', () => {
  it('事件携带的 callId 经过挂起与裁决留存，重复摘要不串到先一张卡', async () => {
    seedMessages(['t1', 't2'].map((id) => ({
      id, type: 'tool', name: 'powershell', toolKind: 'exec', summary: 'powershell(Get-ComputerInfo)', status: 'running'
    })))
    emit({ method: 'approval.request', params: {
      sessionId: SID, requestId: 'r2', callId: 't2', toolName: 'powershell', kind: 'exec', summary: 'powershell(Get-ComputerInfo)'
    } })
    expect(useChatStore.getState().bySession[SID]?.pendingApprovals[0]?.callId).toBe('t2')
    await useChatStore.getState().respondApproval('r2', true)
    expect(messages().map((item) => item.id)).toEqual(['t1', 'r2', 't2'])
    expect(messages()[1]).toMatchObject({ type: 'approval', callId: 't2', status: 'approved' })
  })
})

describe('聊天重命名状态', () => {
  it('新聊天创建晚返回时不抢走用户已经打开的会话，提交仍返回实际目标ID', async () => {
    const summary = { id: 'created-late', title: '新会话', createdAt: 1, updatedAt: 1 }
    let finish!: (value: typeof summary) => void
    engineRequest.mockImplementation((method) => method === 'session.create'
      ? new Promise((resolve) => { finish = resolve }) : Promise.resolve(method === 'session.messages'
        ? { messages: [], eventWatermark: 0 } : method === 'agent.submit' ? { accepted: true } : []))
    useHomeStore.setState({ session: { kind: 'new', draftId: 'late' } })
    const pending = useChatStore.getState().submit('提交到新聊天')
    useHomeStore.getState().openChat('already-open')
    useChatStore.setState({ activeSessionId: 'already-open' })
    finish(summary)
    await expect(pending).resolves.toBe(summary.id)
    expect(useChatStore.getState().activeSessionId).toBe('already-open')
    expect(useHomeStore.getState().session).toEqual({ kind: 'chat', chatId: 'already-open' })
    expect(engineRequest).toHaveBeenCalledWith('agent.submit', expect.objectContaining({ sessionId: summary.id }))
  })
  it('RPC 成功改目标标题，迟到结果不复活已删除列表项', async () => {
    const session = { id: SID, title: '旧标题', createdAt: 1, updatedAt: 2 }
    let resolve!: (value: unknown) => void
    engineRequest.mockImplementation(() => new Promise((done) => { resolve = done }))
    useChatStore.setState({ sessions: [session] })
    const saving = useChatStore.getState().rename(SID, '新标题')
    useChatStore.setState({ sessions: [] })
    resolve({ summary: { ...session, title: '新标题', titleManual: true } })
    await saving
    expect(useChatStore.getState().sessions).toEqual([])
  })

  it('终态列表回查晚于手动重命名返回时，不覆盖新标题', async () => {
    const session = { id: SID, title: '旧标题', createdAt: 1, updatedAt: 2 }
    let resolve!: (value: unknown) => void
    engineRequest.mockImplementation(() => new Promise((done) => { resolve = done }))
    useChatStore.setState({ sessions: [session], bySession: { [SID]: emptyBucket() } })
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [] } })
    emit({ method: 'session.summaryChanged', params: { summary: { ...session, title: '手动名称', titleManual: true } } })
    resolve([session])
    await Promise.resolve()
    expect(useChatStore.getState().sessions[0].title).toBe('手动名称')
  })
})

describe('归档与恢复', () => {
  it('恢复重拉主列表（归档撤销 toast 的刷新收口），不带导航副作用', async () => {
    const a = { id: 'a1', title: 'A', createdAt: 1, updatedAt: 1 }
    const b = { id: 'b1', title: 'B', createdAt: 2, updatedAt: 2 }
    useChatStore.setState({ sessions: [a], activeSessionId: a.id })
    engineRequest.mockImplementation((method) =>
      method === 'session.list' ? Promise.resolve([a, b]) : Promise.resolve(undefined))
    await useChatStore.getState().archive(a.id, true)
    expect(useChatStore.getState().sessions.map((s) => s.id)).toEqual([])
    expect(useChatStore.getState().activeSessionId).toBeNull()
    await useChatStore.getState().archive(a.id, false)
    expect(engineRequest).toHaveBeenCalledWith('session.archive', { sessionId: a.id, archived: false })
    expect(useChatStore.getState().sessions.map((s) => s.id)).toEqual(['a1', 'b1'])
    // 恢复不自动选中（选中/视图还原由撤销发起方决定，见 HomeSidebar）
    expect(useChatStore.getState().activeSessionId).toBeNull()
  })
})

describe('compaction 事件序列（保留式 store 手术）', () => {
  it('同一毫秒到达的裁剪记录与压缩条仍有独立身份', () => {
    vi.useFakeTimers({ now: 10_000 })
    try {
      seedMessages([userMsg('q1', 100)])
      for (const toolCallId of ['first', 'second']) {
        emit({ method: 'compaction.pruned', params: { sessionId: SID, entries: [{ toolCallId, originalChars: 100, prunedChars: 10 }] } })
      }
      for (const summary of ['summary-a', 'summary-b']) {
        emit({ method: 'compaction.completed', params: { sessionId: SID, reason: 'manual', summary, summarizedUntil: 100 } })
      }
      const markers = messages().filter(item => item.type === 'pruned' || ('role' in item && item.role === 'compaction'))
      expect(markers.filter(item => 'role' in item && item.role === 'compaction')).toHaveLength(2)
      expect(new Set(markers.map(item => item.id)).size).toBe(markers.length)
    } finally { vi.useRealTimers() }
  })

  it('started → completed：折叠条落在压缩时刻已存在的内容之后（=「正在压缩」状态条的位置），旧消息一条不删', () => {
    // fake 钟把 bar.timestamp 钉在 10000：q2(300) 是压缩前刚发的 —— bar 应落它
    // 之后（压缩打断在 q2 与其回复之间），压缩后新消息（timestamp > 10000）才会排到 bar 后面
    vi.useFakeTimers({ now: 10_000 })
    try {
      seedMessages([userMsg('q1', 100), assistantMsg('a1', 200), userMsg('q2', 300)])
      emit({ method: 'compaction.started', params: { sessionId: SID, reason: 'threshold' } })
      expect(useChatStore.getState().bySession[SID]?.runtime.compacting).toBe(true)

      emit({
        method: 'compaction.completed',
        params: { sessionId: SID, reason: 'threshold', tokensBefore: 90_000, tokensAfter: 10_000, summary: 'SUMMARY', summarizedUntil: 250 }
      })
      const state = useChatStore.getState()
      expect(state.bySession[SID]?.runtime.compacting).toBe(false) // 窗口关闭
      const list = messages()
      expect(list.map((m) => (m as ChatMessage).role)).toEqual(['user', 'assistant', 'user', 'compaction'])
      expect(list.map((m) => (m as ChatMessage).content)).toEqual(['q1', 'a1', 'q2', 'SUMMARY'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('pruned standalone 行立即落尾；completed 撤下独立行、随折叠条配对重插（不双份）', () => {
    seedMessages([userMsg('q1', 100), assistantMsg('a1', 200), userMsg('q2', 300)])
    const entries = [{ toolCallId: 't1', originalChars: 20_000, prunedChars: 5_155 }]
    emit({ method: 'compaction.pruned', params: { sessionId: SID, entries } })
    let list = messages() as Array<{ id: string; type?: string }>
    expect(list.at(-1)).toMatchObject({ type: 'pruned' }) // L1-alone：它就是全部呈现

    emit({
      method: 'compaction.completed',
      params: { sessionId: SID, reason: 'threshold', tokensBefore: 90, tokensAfter: 10, summary: 'S', summarizedUntil: 250 }
    })
    list = messages()
    const prunedRows = list.filter((m) => m.type === 'pruned')
    expect(prunedRows).toHaveLength(1) // 独立行撤下、配对行不双份
    const barAt = list.findIndex((m) => (m as ChatMessage).role === 'compaction')
    expect(list[barAt + 1]).toMatchObject({ type: 'pruned' }) // 紧随折叠条
  })

  it('失败帧（error）：清压缩位、不动列表', () => {
    seedMessages([userMsg('q1', 100)])
    emit({ method: 'compaction.started', params: { sessionId: SID, reason: 'manual' } })
    emit({ method: 'compaction.completed', params: { sessionId: SID, reason: 'manual', error: '生成失败' } })
    expect(useChatStore.getState().bySession[SID]?.runtime.compacting).toBe(false)
    expect(messages()).toHaveLength(1)
  })
})

describe('run.completed 终态替换（不吞压缩条/副行）', () => {
  it('替换区内已落的 bar 按时间序并回替换结果（终态段晚于 bar → bar 在回复之前），旧消息不丢', () => {
    // 场景：q2 回合流式中触发轮间压缩（bar 已插进替换区尾部），随后 run.completed
    // 带分段终态整段替换 —— keptCompaction 按时间序并回，bar 停在 q2 与其回复之间
    vi.useFakeTimers({ now: 10_000 })
    try {
      seedMessages([userMsg('q1', 100), assistantMsg('a1', 200), userMsg('q2', 300)])
      emit({
        method: 'compaction.completed',
        params: { sessionId: SID, reason: 'threshold', tokensBefore: 90, tokensAfter: 10, summary: 'S', summarizedUntil: 250 }
      })
      // q2 回合终态：一段正文（timestamp 晚于 bar → bar 并回它之前）
      emit({
        method: 'run.completed',
        params: {
          sessionId: SID,
          messages: [assistantMsg('answer', 10_500)],
          stopReason: 'stop'
        }
      })
      const list = messages()
      expect(list.map((m) => `${(m as ChatMessage).role}:${(m as ChatMessage).content}`)).toEqual([
        'user:q1',
        'assistant:a1',
        'user:q2',
        'compaction:S',
        'assistant:answer'
      ])
      expect(useChatStore.getState().bySession[SID]?.runtime.running).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('submit 边界失败（R10 IPC 剥壳 + 乐观回滚）', () => {
  it('纯目录提交保留乐观卡片，并传独立引用与真实输入身份', async () => {
    seedMessages([]); engineRequest.mockResolvedValue({ accepted: true })
    const directories = [{ kind: 'directory' as const, name: '资料', path: 'C:/资料', id: crypto.randomUUID(), owner: { kind: 'draft' as const, draftId: 'draft-a' } }]
    expect(await useChatStore.getState().submit('', 'mock', 'off', 'custom/mock', [], directories, [], undefined, [], [], 'draft-a')).toBe(SID)
    const user = messages().find((message) => message.id.startsWith('u-')) as ChatMessage
    expect(user.directories).toEqual(directories.map(ref => ({ ...ref, owner: { kind: 'session', sessionId: SID, turnId: user.id } })))
    expect(engineRequest).toHaveBeenCalledWith('agent.submit', { sessionId: SID, text: '', model: 'mock', thinkingLevel: 'off', provider: 'custom/mock', directories, inputId: user.id, draftId: 'draft-a' })
  })
  it('目录提交迟到成功不能恢复已删除的会话桶', async () => {
    seedMessages([])
    let finish!: (value: { accepted: true }) => void
    engineRequest.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const directory = { kind: 'directory' as const, name: '资料', path: 'C:/资料', id: crypto.randomUUID(), owner: { kind: 'draft' as const, draftId: 'draft-a' } }
    const pending = useChatStore.getState().submit('', 'mock', 'off', 'custom/mock', [], [directory], [], undefined, [], [], 'draft-a')
    useChatStore.setState({ bySession: {} })
    finish({ accepted: true }); await pending
    expect(useChatStore.getState().bySession[SID]).toBeUndefined()
  })
  it('engineRequest 拒绝：错误条显示剥壳后的协议文案，乐观用户消息撤回、运行态复位', async () => {
    seedMessages([])
    engineRequest.mockRejectedValueOnce(
      new Error("Error invoking remote method 'engine:request': Error: 会话正在回复中，请先停止或等待完成")
    )
    // submit 会 rethrow（调用方回填输入框）—— 这里只关心 store 收尾
    await useChatStore.getState().submit('hello', 'mock').catch(() => {})
    const bucket = useChatStore.getState().bySession[SID]
    expect(bucket?.runtime.lastError).toBe('会话正在回复中，请先停止或等待完成') // 剥过壳
    expect(bucket?.runtime.running).toBe(false)
    expect(bucket?.runtime.stopping).toBe(false)
    expect(bucket?.runtime.lastRunOutcome).toBe('failed')
    expect(messages()).toHaveLength(0) // 乐观消息回滚
  })
})

describe('context.updated 轮终实报与 run.failed 分段终态', () => {
  const usageMsg = (n: number): ChatMessage => ({
    id: `a-${n}`,
    role: 'assistant',
    content: `t${n}`,
    usage: { input: n * 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: n * 100 + 10, totalCost: 0 },
    timestamp: 1_000 + n
  })

  it('context.updated 落 live 值；run 终态清键（segments 内 usage 为准）', () => {
    seedMessages([userMsg('u1', 100), usageMsg(1)])
    emit({ method: 'context.updated', params: { sessionId: SID, usage: { input: 900, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 950, totalCost: 0 } } })
    expect(useChatStore.getState().bySession[SID]?.runtime.contextLive?.input).toBe(900)
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [usageMsg(2)] } })
    expect(useChatStore.getState().bySession[SID]?.runtime.contextLive).toBeNull()
  })

  it('compaction.completed 弃置 live（压缩前旧账让位 tokensAfter 估算）', () => {
    seedMessages([userMsg('u1', 100), usageMsg(1)])
    emit({ method: 'context.updated', params: { sessionId: SID, usage: { input: 900, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 950, totalCost: 0 } } })
    emit({
      method: 'compaction.completed',
      params: { sessionId: SID, reason: 'threshold', tokensBefore: 900, tokensAfter: 100, summary: 'S', summarizedUntil: 200 }
    })
    expect(useChatStore.getState().bySession[SID]?.runtime.contextLive).toBeNull()
  })

  it('run.failed 带权威分段：已封存的中止尾段恰一份，usage 同时落账', async () => {
    // 流式态：user + 占位 + running 工具卡（abort 场景：一轮已完成、下一轮被打断）
    seedMessages([
      userMsg('u1', 100),
      { id: 't1', type: 'tool', name: 'read', toolKind: 'read', summary: 'read(a)', status: 'running', startedAt: 150 },
      { id: 'p1', placeholder: true, role: 'assistant', content: '半截', timestamp: 200 }
    ])
    // 走 store 的真实写入姿势（patchBucket 兜底建桶），免手搓 Partial 索引
    useChatStore.setState((state) =>
      patchBucket(state, SID, (bucket) => ({ ...bucket, runtime: { ...bucket.runtime, running: true } }))
    )
    await useChatStore.getState().abort()
    // pi 的 aborted turn 也已触发 turn_end，Host 快照包含这个尾段，不能再拼占位。
    const partial = assistantMsg('半截', 200)
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已中止', messages: [usageMsg(1), partial] } })
    const list = messages()
    // 引擎已完成轮的 usage 与被截断的正文都来自同一份权威快照。
    const withUsage = list.find((m): m is ChatMessage => m.type === undefined && m.usage !== undefined)
    expect(withUsage?.usage?.input).toBe(100)
    expect(list.filter((m) => m.type === undefined && m.content === '半截')).toEqual([partial])
    expect(useChatStore.getState().bySession[SID]?.runtime.running).toBe(false)
    expect(useChatStore.getState().bySession[SID]?.runtime.stopping).toBe(false)
    expect(useChatStore.getState().bySession[SID]?.runtime.lastRunOutcome).toBe('stopped')
    expect(useChatStore.getState().bySession[SID]?.runtime.lastError).toBeNull() // 停止不是错误
  })
})

describe('run 最终结果与停止请求窗口分离', () => {
  const runtime = () => useChatStore.getState().bySession[SID]!.runtime
  const seedLive = (content = '半截', thinking?: string): void => {
    seedMessages([
      userMsg('问题', 100),
      { id: 'p1', placeholder: true, role: 'assistant', content, thinking, timestamp: 200 }
    ])
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({
      ...bucket, runtime: { ...bucket.runtime, running: true }
    })))
  }
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (reason: Error) => void
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
    return { promise, resolve, reject }
  }

  it('abort 受理只打开停止窗口，权威中止终态才写 stopped；无快照时封存本地半截', async () => {
    seedLive()
    await useChatStore.getState().abort()
    expect(runtime()).toMatchObject({ running: true, stopping: true, lastRunOutcome: null })
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } })
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'stopped', lastError: null })
    expect(messages()).toEqual([userMsg('问题', 100), expect.objectContaining({ content: '半截' })])
    // 封存只翻 placeholder、id 不变：id 是渲染 key 素材，换名即正文行重挂
    //（docs/模块/消息呈现.md）
    expect(messages()[1]).toMatchObject({ id: 'p1', placeholder: false })
  })

  it('其他入口中止时，本窗没有 stopping 也按权威 reason 保留正文与 stopped', () => {
    seedLive()
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } })
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'stopped', lastError: null })
    expect(messages()[1]).toMatchObject({ content: '半截' })
  })

  it('tool.started 封段接力：占位 id 不变、placeholder 翻 false，工具卡随其后（正文行零重挂合同）', () => {
    seedLive('先出文字')
    emit({ method: 'tool.started', params: { sessionId: SID, callId: 'c1', name: 'read', kind: 'read' } })
    expect(messages()).toEqual([
      userMsg('问题', 100),
      expect.objectContaining({ id: 'p1', placeholder: false, content: '先出文字' }),
      expect.objectContaining({ id: 'c1', type: 'tool' })
    ])
  })

  it.each(['error', undefined] as const)('点过停止仍不能把 reason=%s 的真实失败猜成 stopped', async (reason) => {
    seedLive()
    await useChatStore.getState().abort()
    emit({ method: 'run.failed', params: { sessionId: SID, reason, message: '连接失败' } })
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'failed', lastError: '连接失败' })
    expect(messages()).toEqual([userMsg('问题', 100)])
  })

  it('messages 空数组是权威空快照，不能把本地占位补回来', async () => {
    seedLive()
    await useChatStore.getState().abort()
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [] } })
    expect(messages()).toEqual([userMsg('问题', 100)])
    expect(runtime().lastRunOutcome).toBe('stopped')
  })

  it.each(['aborted', 'error'] as const)('%s 的 thinking-only 封存尾段恰一份', (reason) => {
    seedLive('', '思考半截')
    const final = { ...assistantMsg('', 200), thinking: '思考半截' }
    emit({ method: 'run.failed', params: { sessionId: SID, reason, message: '结束', messages: [final] } })
    expect(messages()).toEqual([userMsg('问题', 100), final])
    expect(messages().filter((m) => m.type === undefined && m.thinking === '思考半截')).toHaveLength(1)
    expect(runtime().lastRunOutcome).toBe(reason === 'aborted' ? 'stopped' : 'failed')
  })

  it('权威快照里的两个同文段保留两个实例，不能用内容相等去重', () => {
    seedLive('相同段落')
    const first = assistantMsg('相同段落', 200)
    const second = { ...first, id: 'a-second', timestamp: 210 }
    emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [first, second]
    } })
    expect(messages()).toEqual([userMsg('问题', 100), first, second])
  })

  it('中止快照替换工具卡并收挂起审批，正文与 cancelled 痕迹均只留一份', async () => {
    seedLive('工具前正文')
    const pending = { requestId: 'approval-1', toolName: 'write', toolKind: 'write', summary: 'write(a)' }
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({
      ...bucket,
      messages: [...bucket.messages, { id: 'tool-1', type: 'tool', name: 'write', toolKind: 'write', summary: 'write(a)', status: 'running' }],
      pendingApprovals: [pending]
    })))
    await useChatStore.getState().abort()
    const final: ChatMessage = {
      ...assistantMsg('工具前正文', 200),
      toolCalls: [{ callId: 'tool-1', name: 'write', kind: 'write', summary: 'write(a)', status: 'blocked', resultSummary: '已停止' }]
    }
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [final] } })
    expect(messages().filter((m) => m.type === undefined && m.content === '工具前正文')).toHaveLength(1)
    expect(messages().filter((m) => m.type === 'tool')).toEqual([expect.objectContaining({ id: 'tool-1', status: 'blocked' })])
    expect(messages().filter((m) => m.type === 'approval')).toEqual([expect.objectContaining({ id: 'approval-1', status: 'cancelled' })])
    expect(useChatStore.getState().bySession[SID]!.pendingApprovals).toEqual([])
  })

  it('完成先收口会消费停止窗口和旧操作错误，结果保持 completed', async () => {
    seedLive()
    await useChatStore.getState().abort()
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({
      ...bucket, runtime: { ...bucket.runtime, lastError: '旧操作错误' }
    })))
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('完成', 200)] } })
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'completed', lastError: null })
  })

  it('已经终态后再点停止不发请求，也不重新打开停止窗口', async () => {
    seedLive()
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('完成', 200)] } })
    await Promise.resolve()
    engineRequest.mockClear()
    await useChatStore.getState().abort()
    expect(engineRequest).not.toHaveBeenCalled()
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'completed', lastError: null })
  })

  it.each(['submit', 'continueGeneration'] as const)('下一次 %s 清理上一 run 的停止结果与错误', async (action) => {
    seedLive()
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } })
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({
      ...bucket, runtime: { ...bucket.runtime, lastError: '旧操作错误', stopping: true, truncated: true }
    })))
    if (action === 'submit') await useChatStore.getState().submit('下一问')
    else await useChatStore.getState().continueGeneration()
    expect(runtime()).toMatchObject({ running: true, stopping: false, lastRunOutcome: null, lastError: null, truncated: false })
  })

  it('continue 请求拒绝明确落 failed，不残留上次 stopped', async () => {
    seedLive()
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } })
    engineRequest.mockRejectedValueOnce(new Error("Error invoking remote method 'engine:request': Error: 无法续写"))
    await useChatStore.getState().continueGeneration()
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'failed', lastError: '无法续写' })
  })

  it('abort IPC 拒绝撤本次停止窗口，但实际 run 仍 live 并展示操作错误', async () => {
    seedLive()
    engineRequest.mockRejectedValueOnce(new Error("Error invoking remote method 'engine:request': Error: 停止请求失败"))
    await expect(useChatStore.getState().abort()).resolves.toBeUndefined()
    expect(runtime()).toMatchObject({ running: true, stopping: false, lastRunOutcome: null, lastError: '停止请求失败' })
    expect(messages()[1]).toMatchObject({ content: '半截' })
  })

  it('aborted:false 关闭停止窗口，但不制造 stopped 或结束实际 run', async () => {
    seedLive()
    engineRequest.mockResolvedValueOnce({ aborted: false })
    await useChatStore.getState().abort()
    expect(runtime()).toMatchObject({ running: true, stopping: false, lastRunOutcome: null })
  })

  it.each(['reject', 'not-aborted'] as const)('上一 run 晚到的 %s 不会撤销下一 run 的新停止请求', async (settlement) => {
    seedLive()
    const oldResponse = deferred<{ aborted: boolean }>()
    engineRequest.mockImplementationOnce(() => oldResponse.promise)
    const oldAbort = useChatStore.getState().abort()
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('完成', 200)] } })
    await useChatStore.getState().submit('下一问')
    const currentResponse = deferred<{ aborted: boolean }>()
    engineRequest.mockImplementationOnce(() => currentResponse.promise)
    const currentAbort = useChatStore.getState().abort()
    if (settlement === 'reject') oldResponse.reject(new Error('旧请求失败'))
    else oldResponse.resolve({ aborted: false })
    await oldAbort
    expect(runtime()).toMatchObject({ running: true, stopping: true, lastRunOutcome: null, lastError: null })
    currentResponse.resolve({ aborted: true })
    await currentAbort
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '当前已停止', messages: [] } })
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'stopped', lastError: null })
  })

  it('同一 run 的旧 abort 拒绝不撤销更新一次的停止请求', async () => {
    seedLive()
    const first = deferred<{ aborted: boolean }>()
    engineRequest.mockImplementationOnce(() => first.promise)
    const oldAbort = useChatStore.getState().abort()
    await useChatStore.getState().abort()
    first.reject(new Error('旧请求失败'))
    await oldAbort
    expect(runtime()).toMatchObject({ running: true, stopping: true, lastError: null })
  })

  it('终态后晚到的 abort 拒绝不改 completed 或添加错误', async () => {
    seedLive()
    const response = deferred<{ aborted: boolean }>()
    engineRequest.mockImplementationOnce(() => response.promise)
    const aborting = useChatStore.getState().abort()
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('完成', 200)] } })
    response.reject(new Error('过期错误'))
    await aborting
    expect(runtime()).toMatchObject({ running: false, stopping: false, lastRunOutcome: 'completed', lastError: null })
  })

  it('删除会话后旧 abort 拒绝不能复活桶', async () => {
    seedLive()
    const response = deferred<{ aborted: boolean }>()
    engineRequest.mockImplementationOnce(() => response.promise)
    const aborting = useChatStore.getState().abort()
    await useChatStore.getState().deleteSession(SID)
    response.reject(new Error('过期错误'))
    await aborting
    expect(useChatStore.getState().bySession[SID]).toBeUndefined()
  })

  it('切换到 B 后 A 的中止只更新 A，切回仍保留 stopped', async () => {
    seedLive()
    await useChatStore.getState().abort()
    const other = { ...emptyBucket(), messages: [userMsg('B问题', 300)], runtime: { ...emptyBucket().runtime, running: true } }
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, other }, activeSessionId: 'other' }))
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [assistantMsg('半截', 200)] } })
    expect(useChatStore.getState().bySession.other).toBe(other)
    await useChatStore.getState().selectSession(SID)
    expect(useChatStore.getState().activeSessionId).toBe(SID)
    expect(runtime().lastRunOutcome).toBe('stopped')
  })

  it('手动压缩操作失败可以显示错误，但不重写上一 run 的完成结果', async () => {
    seedLive()
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('完成', 200)] } })
    engineRequest.mockRejectedValueOnce(new Error('无法压缩'))
    await useChatStore.getState().compactNow()
    expect(runtime()).toMatchObject({ lastRunOutcome: 'completed', lastError: '无法压缩' })
  })
})

// ———— projectDefaultMode（F6 项目级默认权限，createSession 解析链一环） ————

describe('运行请求回包的身份隔离', () => {
  function pendingRequest() {
    let reject!: (reason: Error) => void
    const promise = new Promise<unknown>((_resolve, fail) => { reject = fail })
    return { promise, reject }
  }

  it.each(['submit', 'continueGeneration'] as const)('%s 已停止后晚到的拒绝不改终态，也不再抛给输入回填', async (action) => {
    seedMessages([userMsg('旧问题', 100), assistantMsg('旧前缀', 200)])
    const old = pendingRequest()
    engineRequest.mockImplementationOnce(() => old.promise)
    const request = (action === 'submit'
      ? useChatStore.getState().submit('本次问题')
      : useChatStore.getState().continueGeneration()).then(() => 'resolved', () => 'rejected')
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } })
    const before = useChatStore.getState().bySession[SID]!
    old.reject(new Error('旧请求晚到拒绝'))
    expect(await request).toBe('resolved')
    expect(useChatStore.getState().bySession[SID]).toBe(before)
    expect(before.runtime).toMatchObject({ running: false, lastRunOutcome: 'stopped', lastError: null })
  })

  it.each(['submit', 'continueGeneration'] as const)('%s 旧拒绝不能清下一轮排队的delta或撤下一轮消息', async (action) => {
    vi.useFakeTimers()
    try {
      seedMessages([userMsg('旧问题', 100), assistantMsg('旧前缀', 200)])
      const old = pendingRequest()
      engineRequest.mockImplementationOnce(() => old.promise)
      const request = (action === 'submit'
        ? useChatStore.getState().submit('本次问题')
        : useChatStore.getState().continueGeneration()).then(() => 'resolved', () => 'rejected')
      emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } })
      await useChatStore.getState().submit('新问题')
      emit({ method: 'message.delta', params: { sessionId: SID, messageId: 'new', kind: 'text', delta: '新尾字' } })
      const before = useChatStore.getState().bySession[SID]!
      old.reject(new Error('旧请求晚到拒绝'))
      expect(await request).toBe('resolved')
      expect(useChatStore.getState().bySession[SID]).toBe(before)
      vi.advanceTimersByTime(30)
      expect(messages().at(-1)).toMatchObject({ content: '新尾字' })
      expect(messages().some((m) => m.type === undefined && m.content === '新问题')).toBe(true)
      expect(useChatStore.getState().bySession[SID]!.runtime).toMatchObject({ running: true, lastRunOutcome: null, lastError: null })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['submit', 'continueGeneration'] as const)('删除后 %s 的拒绝不能复活会话桶', async (action) => {
    seedMessages([userMsg('旧问题', 100)])
    const old = pendingRequest()
    engineRequest.mockImplementationOnce(() => old.promise)
    const request = (action === 'submit'
      ? useChatStore.getState().submit('本次问题')
      : useChatStore.getState().continueGeneration()).then(() => 'resolved', () => 'rejected')
    await useChatStore.getState().deleteSession(SID)
    old.reject(new Error('已删除请求'))
    expect(await request).toBe('resolved')
    expect(useChatStore.getState().bySession[SID]).toBeUndefined()
  })

  it('准备期压缩被删会话后的迟到拒绝不复活桶，也不改其它会话', async () => {
    seedMessages([userMsg('旧问题', 100), assistantMsg('旧前缀', 200)])
    const old = pendingRequest()
    engineRequest.mockImplementationOnce(() => old.promise)
    const compacting = useChatStore.getState().compactNow()
    await useChatStore.getState().deleteSession(SID)
    const other = { ...emptyBucket(), messages: [userMsg('其它会话', 300)] }
    useChatStore.setState({ activeSessionId: 'other', bySession: { other } })
    old.reject(new Error('会话已结束，压缩未启动'))
    await compacting
    expect(useChatStore.getState().bySession[SID]).toBeUndefined()
    expect(useChatStore.getState().bySession.other).toBe(other)
  })

  it('当次submit被拒只撤自己的乐观user，不删除后到的无关消息，并继续向调用方报错', async () => {
    seedMessages([userMsg('旧问题', 100)])
    const current = pendingRequest()
    engineRequest.mockImplementationOnce(() => current.promise)
    const request = useChatStore.getState().submit('本次问题').then(() => 'resolved', () => 'rejected')
    const later = assistantMsg('后到消息', 500)
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({
      ...bucket, messages: [...bucket.messages, later]
    })))
    current.reject(new Error('当前提交被拒'))
    expect(await request).toBe('rejected')
    expect(messages()).toEqual([userMsg('旧问题', 100), later])
    expect(useChatStore.getState().bySession[SID]!.runtime).toMatchObject({ running: false, lastRunOutcome: 'failed', lastError: '当前提交被拒' })
  })
})

describe('回合终态按用户消息身份保留', () => {
  const outcomes = () => useChatStore.getState().bySession[SID]!.turnOutcomes
  const first = userMsg('写一个1000字文章', 100)

  function seedTurn(content?: string): void {
    seedMessages([first, ...(content === undefined ? [] : [{
      id: 'p1', placeholder: true, role: 'assistant' as const, content, timestamp: 200
    }])])
    useChatStore.setState((state) => patchBucket(state, SID, (bucket) => ({
      ...bucket, runtime: { ...bucket.runtime, running: true }
    })))
  }

  it.each([false, true])('停止时有正文=%s，下一次提交与完成都不丢旧结果', async (hasAnswer) => {
    seedTurn(hasAnswer ? '已经生成的半截' : undefined)
    await useChatStore.getState().abort()
    const partial = assistantMsg('已经生成的半截', 200)
    emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: hasAnswer ? [partial] : []
    } })
    expect(outcomes()).toEqual({ [first.id]: 'stopped' })

    await useChatStore.getState().submit('你好')
    const nextUser = messages().at(-1)!
    expect(outcomes()).toEqual({ [first.id]: 'stopped' })
    expect(useChatStore.getState().bySession[SID]!.runtime).toMatchObject({ running: true, lastRunOutcome: null })

    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('你好呀', 400)] } })
    expect(outcomes()).toEqual({ [first.id]: 'stopped', [nextUser.id]: 'completed' })
    expect(messages().filter((message) => message.type === undefined && message.content === '已经生成的半截'))
      .toHaveLength(hasAnswer ? 1 : 0)
    expect(messages()[0]).toBe(first)
  })

  it('失败结果不因下一次提交被擦掉', async () => {
    seedTurn('尚未完成')
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'error', message: '连接中断' } })
    expect(outcomes()).toEqual({ [first.id]: 'failed' })
    await useChatStore.getState().submit('换一个问题')
    expect(outcomes()).toEqual({ [first.id]: 'failed' })
  })

  it('同文提问使用不同user.id分别记录，后一次成功不覆盖前一次停止', async () => {
    seedTurn()
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [] } })
    await useChatStore.getState().submit(first.content)
    const repeatedUser = messages().at(-1)!
    expect(repeatedUser.id).not.toBe(first.id)
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('这次完成', 400)] } })
    expect(outcomes()).toEqual({ [first.id]: 'stopped', [repeatedUser.id]: 'completed' })
  })

  it('continue仍属于同一user，最终结果可以覆盖该回合但不新增身份', async () => {
    seedTurn('截断前缀')
    emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [assistantMsg('截断前缀', 200)]
    } })
    await useChatStore.getState().continueGeneration()
    expect(outcomes()).toEqual({ [first.id]: 'stopped' })
    expect(messages().filter((message) => message.type === undefined && message.role === 'user')).toEqual([first])
    emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('截断前缀与新尾部', 400)] } })
    expect(outcomes()).toEqual({ [first.id]: 'completed' })
  })

  it('continue请求拒绝把已知user记为failed，不沿用先前stopped', async () => {
    seedTurn()
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [] } })
    engineRequest.mockRejectedValueOnce(new Error('末条不允许续写'))
    await useChatStore.getState().continueGeneration()
    expect(outcomes()).toEqual({ [first.id]: 'failed' })
    expect(useChatStore.getState().bySession[SID]!.runtime.lastError).toBe('末条不允许续写')
  })

  it.each(['stopped', 'completed'] as const)('submit拒绝撤自己的user，不把上一%s回合改为failed', async (oldOutcome) => {
    seedTurn()
    if (oldOutcome === 'stopped') {
      emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [] } })
    } else {
      emit({ method: 'run.completed', params: { sessionId: SID, messages: [assistantMsg('已完成', 200)] } })
    }
    engineRequest.mockRejectedValueOnce(new Error('当前提交被拒'))
    await expect(useChatStore.getState().submit('这条没有受理')).rejects.toThrow('当前提交被拒')
    expect(outcomes()).toEqual({ [first.id]: oldOutcome })
    expect(messages().filter((message) => message.type === undefined && message.role === 'user')).toEqual([first])
  })

  it('A后台停止只记录A，B完成及切回都保留各自的结果', async () => {
    seedTurn()
    const otherUser = { ...userMsg('B的问题', 300), id: 'b-user' }
    const other = { ...emptyBucket(), messages: [otherUser], runtime: { ...emptyBucket().runtime, running: true } }
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, other }, activeSessionId: 'other' }))
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [] } })
    expect(outcomes()).toEqual({ [first.id]: 'stopped' })
    expect(useChatStore.getState().bySession.other).toBe(other)
    emit({ method: 'run.completed', params: { sessionId: 'other', messages: [assistantMsg('B完成', 400)] } })
    expect(useChatStore.getState().bySession.other!.turnOutcomes).toEqual({ [otherUser.id]: 'completed' })
    await useChatStore.getState().selectSession(SID)
    expect(outcomes()).toEqual({ [first.id]: 'stopped' })
  })

  it('删除回收全部回合结果，同id重新水合不带旧元数据', async () => {
    seedTurn()
    emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止', messages: [] } })
    expect(outcomes()).toEqual({ [first.id]: 'stopped' })
    await useChatStore.getState().deleteSession(SID)
    expect(useChatStore.getState().bySession[SID]).toBeUndefined()
    engineRequest.mockResolvedValueOnce({ messages: [first], todos: [] })
    await useChatStore.getState().selectSession(SID)
    expect(outcomes()).toEqual({})
  })

  it('首次历史水合的结果未知，不从半截正文推断stopped', async () => {
    engineRequest.mockResolvedValueOnce({ messages: [first, assistantMsg('只有半句话', 200)], todos: [] })
    await useChatStore.getState().selectSession(SID)
    expect(outcomes()).toEqual({})
    expect(useChatStore.getState().bySession[SID]!.runtime.lastRunOutcome).toBeNull()
    expect(emptyBucket().turnOutcomes).toEqual({})
  })
})

describe('projectDefaultMode', () => {
  it('projectId 直配命中（defaultPermissionMode 有值才返回）', () => {
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'A', cwds: ['C:/ws/a'], createdAt: 0, defaultPermissionMode: 'autonomous' },
        { id: 'p2', name: 'B', cwds: ['C:/ws/b'], createdAt: 0 }
      ]
    })
    expect(projectDefaultMode('p1')).toBe('autonomous')
    expect(projectDefaultMode('p2')).toBeUndefined()
    expect(projectDefaultMode('nope')).toBeUndefined()
  })

  it('cwd 前缀归属：命中 / 边界不误配 / 项目外 / 反斜杠归一', () => {
    useProjectStore.setState({
      projects: [{ id: 'p1', name: 'A', cwds: ['C:\\ws\\a'], createdAt: 0, defaultPermissionMode: 'auto' }]
    })
    expect(projectDefaultMode(undefined, 'C:\\WS\\A')).toBe('auto') // 大小写+斜杠归一
    expect(projectDefaultMode(undefined, 'c:/ws/a/sub/dir')).toBe('auto') // 子路径命中
    expect(projectDefaultMode(undefined, 'C:/ws/a-x')).toBeUndefined() // 前缀不补分隔符不误配
    expect(projectDefaultMode(undefined, 'C:/elsewhere')).toBeUndefined()
  })
})
