/**
 * 子会话过程页（子会话座）：只读的对话流，与主页同一条渲染链（挂在对话流同一套滚动壳里，TurnGroup 的
 * 消息行依赖 MessageScroller）。消息在子会话自己的会话桶里——有桶直接读，没有桶经 session.subagentMessages
 * 回查一次做种子；回查在途期间直播开了头，迟到的转录丢弃。页头是脸谱、名字、类型与状态；停止走
 * session.subagentInterrupt。孙代的行与对话里的行读同一份根会话目录，点开是它自己的过程页。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TurnChangesSummary } from '@shared/changes'
import { SubagentTab } from '@/features/workspace/SubagentTab'
import { consumeSubagentStream } from '@/stores/chat/subagent-stream'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { EMPTY_WORKSPACE, useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import type { ChatMessage, EngineEvent, SubagentState } from '@/env.d'

type SubagentTabSpec = Extract<WorkspaceTab, { kind: 'subagent' }>
const SESSION = 'parent-1'
const CHILD = 'c1'
const RUN = 'sub-c1-2'
const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>()

function state(overrides: Partial<SubagentState>): SubagentState {
  return {
    id: CHILD, parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1, ...overrides
  }
}

const tab = (subagentId: string, title: string): SubagentTabSpec =>
  ({ id: `tab-${subagentId}`, scopeId: 'scope-1', createdAt: 1, kind: 'subagent', sessionId: SESSION, subagentId, title })

/** jsdom 无 ResizeObserver：对话流的滚动壳（贴底 pin）靠它观察视口与内容 */
class ResizeObserverStub {
  observe = (): void => {}
  unobserve = (): void => {}
  disconnect = (): void => {}
}

const seed = (subagents: SubagentState[], activity: Record<string, { turn: number; tool?: { name: string; summary?: string } }> = {}): void => {
  useChatStore.setState({ bySession: { [SESSION]: { ...emptyBucket(), subagents, subagentActivity: activity } } })
}

const transcriptCalls = (): number => engineRequest.mock.calls.filter(([method]) => method === 'session.subagentMessages').length

/** 滚动壳的内容区：对话流渲染在这里（正文经 Markdown 分段，按片段找） */
const content = (): HTMLElement => {
  const node = document.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')
  if (node === null) throw new Error('过程页没有挂上滚动壳')
  return node
}

type StreamEvent = Extract<EngineEvent, { method: 'subagents.stream' }>['params']['event']
/** 子会话的一条直播事件（真接线的转译在 store 册；这里直接驱动） */
const stream = (event: StreamEvent): void => {
  act(() => { consumeSubagentStream({ sessionId: SESSION, subagentId: CHILD, event }) })
}
const bucket = () => useChatStore.getState().bySession[CHILD]

/** 一段带用户消息与 subagent 调用（绑定孙代 g1）的子会话转录 */
const MESSAGES: ChatMessage[] = [
  { id: 'u1', role: 'user', content: '[来自智能体 main 的消息]\n审查改动', timestamp: 0 },
  {
    id: 'a1', role: 'assistant', content: '', timestamp: 1,
    toolCalls: [{ callId: 'call-1', name: 'subagent', kind: 'read', summary: 'subagent(...)', status: 'ok', subagent: { childSessionId: 'g1', name: 'scout', type: 'explore' } }]
  }
]

/** 本次激活的改动清单：子会话的改动记在父会话名下，回合 id 是改动回合（Host 的 changes.updated 落在父会话的桶里） */
const CHANGES: TurnChangesSummary = {
  version: 1, sessionId: SESSION, turnId: RUN, revision: 1, state: 'ready', coverage: 'tools-only',
  totalAdded: 1, totalDeleted: 1, incompleteCount: 0, warnings: [],
  items: [{ changeId: 'cd1', path: 'a.ts', absolutePath: 'D:/ws/a.ts', kind: 'modified', added: 1, deleted: 1, source: 'tool' }]
}

beforeEach(() => {
  engineRequest.mockReset()
  // jsdom 无 matchMedia：useContentTheme 里 useIsDarkMode 订阅 prefers-color-scheme
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  vi.stubGlobal('cogent', { engineRequest, onEngineEvent: () => () => {} })
  useChatStore.setState({ activeSessionId: null, bySession: {} })
  useWorkspaceStore.setState({ activeScopeId: 'scope-1', scopes: { 'scope-1': { ...EMPTY_WORKSPACE } } })
})

afterEach(() => vi.unstubAllGlobals())

it('页头：极简无下边框、显示脸谱与隶属于行，不堆砌类型/用时文案；只读——没有输入框和发消息钮', async () => {
  seed([state({ status: 'running', startedAt: 1 })], { c1: { turn: 2 } })
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByText(/审查改动/)
  // 列宽的容器单位以这个节点解析：工作区面板挂在主页的容器之外
  expect(document.querySelector('.home-chat[data-subagent-tab="c1"]')).not.toBeNull()
  expect(document.querySelector('[data-slot="message-scroller"]')).not.toBeNull()
  const header = document.querySelector<HTMLElement>('[data-subagent-tab="c1"] header')!
  expect(header.className).not.toContain('border-b')
  expect(screen.getByText('隶属于 · 主会话')).toBeTruthy()
  expect(screen.queryByText(/general · 审查改动/)).toBeNull()
  expect(screen.queryByText(/^第 3 轮/)).toBeNull()
  expect(document.querySelector('[data-agent-face="running"]')).not.toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
  expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
  // 用户气泡只留复制
  expect(await within(content()).findByRole('button', { name: '复制' })).toBeTruthy()
  expect(within(content()).queryByRole('button', { name: '编辑' })).toBeNull()
})

it('没有桶时回查一次转录做种子；空转录显示空态；回查失败把原因显示出来', async () => {
  seed([state({})])
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: [] } : {}))
  const first = render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await screen.findByText('还没有消息。')
  expect(engineRequest).toHaveBeenCalledWith('session.subagentMessages', { sessionId: SESSION, subagentId: CHILD })
  expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
  first.unmount()
  // 卸载后的桶回收推迟一个微任务（同一拍里又挂回来就不回收）
  await act(async () => { await Promise.resolve() })

  engineRequest.mockRejectedValueOnce(new Error('子会话不属于该父会话'))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  expect((await screen.findByRole('alert')).textContent).toContain('子会话不属于该父会话')
})

/** 流式正文被逐字渐显拆成多个 span：按段落的整体文本找 */
const paragraph = (text: string) => (_: unknown, element: Element | null): boolean => element?.tagName === 'P' && element.textContent === text

it('有桶（直播）时直接读桶、不回查；末回合在跑走直播相位；目录快照变化不再重取', async () => {
  seed([state({ status: 'running', startedAt: Date.now() })])
  stream({ method: 'run.started', params: { runId: RUN, messages: MESSAGES } })
  stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '再审一处', timestamp: Date.now() } })
  stream({ method: 'message.delta', params: { messageId: RUN, delta: '正在看', kind: 'text' } })
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByText(paragraph('正在看'))
  expect(transcriptCalls()).toBe(0)
  // 与主页同一个判定：末回合在跑是 live（工作中行留在内容流）
  expect(document.querySelector('[data-slot="live-working-line-source"]')).not.toBeNull()

  // 状态迁移的快照到了：直播事件已经驱动消息，不再整段重取
  act(() => {
    useChatStore.setState((previous) => ({ bySession: { ...previous.bySession, [SESSION]: { ...previous.bySession[SESSION]!, subagents: [state({ status: 'running', startedAt: 1, lastActivityAt: 5 })] } } }))
  })
  expect(transcriptCalls()).toBe(0)

  // 终态：权威转录整段替换，相位收进「用时」轨迹；目录快照随终态更新，停止钮收起
  act(() => {
    useChatStore.setState((previous) => ({ bySession: { ...previous.bySession, [SESSION]: { ...previous.bySession[SESSION]!, subagents: [state({ status: 'completed', startedAt: 1, endedAt: 5000 })] } } }))
  })
  stream({ method: 'run.completed', params: { runId: RUN, messages: [...MESSAGES, { id: 'a2', role: 'assistant', content: '看完了', timestamp: Date.now() }] } })
  await within(content()).findByText(paragraph('看完了'))
  expect(document.querySelector('[data-slot="live-working-line-source"]')).toBeNull()
  await waitFor(() => expect(screen.queryByRole('button', { name: '停止' })).toBeNull())
  expect(document.querySelector('[data-agent-face="completed"]')).not.toBeNull()
})

it('子会话改了文件：直播中的输入气泡带本次激活的改动回合 id，本轮改动条按它读父会话桶里的清单；结束后还在', async () => {
  useChatStore.setState({ bySession: { [SESSION]: { ...emptyBucket(), subagents: [state({ status: 'running', startedAt: 1 })], changes: { [RUN]: CHANGES } } } })
  stream({ method: 'run.started', params: { runId: RUN, messages: [] } })
  stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '把 a.ts 的常量改成 2', timestamp: 3 } })
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByText('把 a.ts 的常量改成 2')
  // 回合身份 = 改动回合（与转录投影里用户消息的 turnId 同一个值）：清单记在父会话名下，这里按它取到
  expect(bucket()?.messages.at(-1)).toMatchObject({ role: 'user', id: `${RUN}:1`, turnId: RUN })
  const bar = () => content().querySelector<HTMLElement>(`[data-turn-changes="${RUN}"]`)
  expect(bar()).not.toBeNull()
  expect(bar()?.textContent).toContain('1 个文件已更改')
  expect(bar()?.textContent).toContain('a.ts')

  // 终态：权威转录整段替换，清单仍挂在这个回合上
  stream({ method: 'run.completed', params: { runId: RUN, messages: [{ id: `${RUN}:1`, role: 'user', content: '把 a.ts 的常量改成 2', timestamp: 3, turnId: RUN }, { id: 'a9', role: 'assistant', content: '改好了。', timestamp: 4, turnId: RUN }] } })
  await within(content()).findByText(paragraph('改好了。'))
  expect(bar()).not.toBeNull()
})

it('回查在途期间直播开了头：迟到的转录丢弃，页面跟着直播走', async () => {
  seed([state({ status: 'running', startedAt: 1 })])
  let release!: (value: unknown) => void
  engineRequest.mockImplementation((method) => method === 'session.subagentMessages' ? new Promise((resolve) => { release = resolve }) : Promise.resolve({}))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await waitFor(() => expect(transcriptCalls()).toBe(1))
  stream({ method: 'run.started', params: { runId: RUN, messages: [] } })
  stream({ method: 'input.delivered', params: { messageId: `${RUN}:1`, text: '直播里的任务', timestamp: 2 } })
  await act(async () => { release({ messages: MESSAGES }); await Promise.resolve() })
  expect(bucket()?.messages.map((item) => item.id)).toEqual([`${RUN}:1`])
  await within(content()).findByText('直播里的任务')
  expect(within(content()).queryByText(/审查改动/)).toBeNull()
})

it('停止走 session.subagentInterrupt，参数带父会话与子会话；排队中的也能停', async () => {
  seed([state({ status: 'running', startedAt: 1 })])
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: [] } : { ok: true }))
  const running = render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await screen.findByText('还没有消息。')
  fireEvent.click(screen.getByRole('button', { name: '停止' }))
  await waitFor(() => expect(engineRequest).toHaveBeenCalledWith('session.subagentInterrupt', { sessionId: SESSION, subagentId: CHILD }))
  running.unmount()
  // 卸载后的桶回收推迟一个微任务
  await act(async () => { await Promise.resolve() })

  seed([state({ status: 'queued' })])
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await screen.findByText('还没有消息。')
  expect(document.querySelector('[data-agent-face="waiting"]')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '停止' }))
  await waitFor(() => expect(engineRequest.mock.calls.filter(([method]) => method === 'session.subagentInterrupt')).toHaveLength(2))
})

it('技能 fork 的过程页：同样是只读且极简顶栏', async () => {
  seed([state({ name: 'skill-1', type: 'skill:review', skill: 'review', description: '分叉审查', background: false })])
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: [] } : {}))
  render(<SubagentTab tab={tab(CHILD, 'skill-1')} active />)
  await screen.findByText('还没有消息。')
  expect(screen.getByText('隶属于 · 主会话')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
})

it('页里孙代的行读根会话目录里它自己的状态；点开是孙代的过程页（同一父会话）', async () => {
  seed(
    [
      state({ status: 'running', startedAt: 1 }),
      state({ id: 'g1', name: 'scout', type: 'explore', description: '找入口', depth: 2, status: 'running', startedAt: 1 })
    ],
    { g1: { turn: 3, tool: { name: 'grep', summary: 'grep(entry)' } } }
  )
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByRole('button', { name: '打开子智能体 找入口 的过程页', hidden: true })
  expect(screen.getByText('第 4 轮 · 正在执行 grep')).toBeTruthy()
  // 终态回合的过程条目收在折叠体里（与对话流同一配方）：行在 DOM 里，展开后才可见、可点；标签标题取任务概要
  fireEvent.click(within(content()).getByRole('button', { name: /打开子智能体 找入口/, hidden: true }))
  const scope = useWorkspaceStore.getState().scopes['scope-1']
  expect(scope.tabs).toHaveLength(1)
  expect(scope.tabs[0]).toMatchObject({ kind: 'subagent', sessionId: SESSION, subagentId: 'g1', title: '找入口' })
})

it('卸载时没人看又不在跑的桶回收；在跑的留着', async () => {
  seed([state({})])
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  const idle = render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByText(/审查改动/)
  expect(bucket()).toBeDefined()
  idle.unmount()
  await act(async () => { await Promise.resolve() })
  expect(bucket()).toBeUndefined()

  stream({ method: 'run.started', params: { runId: RUN, messages: MESSAGES } })
  const live = render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByText(/审查改动/)
  live.unmount()
  await act(async () => { await Promise.resolve() })
  // 在跑：桶留着，中途点开就是完整过程；终态后才回收
  expect(bucket()?.runtime.running).toBe(true)
  stream({ method: 'run.completed', params: { runId: RUN, messages: MESSAGES } })
  expect(bucket()).toBeUndefined()
})

it('页头显示父会话隶属行、同会话多子智能体 < / > 切换（带提示）且无下边框和冗余用时', async () => {
  useChatStore.setState({
    sessions: [{
      id: SESSION, title: '主任务会话', cwd: 'D:/ws', createdAt: 1, updatedAt: 1, permissionMode: 'ask'
    }],
    bySession: {
      [SESSION]: {
        ...emptyBucket(),
        subagents: [
          state({ id: CHILD, name: 'reviewer', status: 'running', startedAt: Date.now() - 5_000 }),
          state({ id: 'c2', name: 'scout', type: 'explore', description: '找入口', status: 'completed', startedAt: 1, endedAt: 3_000 })
        ]
      }
    }
  })
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByText(/审查改动/)
  const header = document.querySelector<HTMLElement>('[data-subagent-tab="c1"] header')!
  expect(header.className).not.toContain('border-b')
  expect(within(header).getByText('隶属于 · 主任务会话')).toBeTruthy()
  expect(within(header).queryByText(/^已工作 /)).toBeNull()
  expect(within(header).queryByText(/已完成/)).toBeNull()
  const prev = screen.getByRole('button', { name: '上一个子智能体' })
  const next = screen.getByRole('button', { name: '下一个子智能体' })
  expect((prev as HTMLButtonElement).disabled).toBe(true)
  expect((next as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(next)
  expect(useWorkspaceStore.getState().scopes['scope-1'].tabs[0]).toMatchObject({ kind: 'subagent', sessionId: SESSION, subagentId: 'c2', title: '找入口' })
})

it('重载错过 run.started 时半截桶先回查转录并把历史拼在直播片段之前', async () => {
  seed([state({ status: 'running', startedAt: Date.now() })])
  // 模拟重载后先收到流式增量，未见 run.started（historyLoaded 未置真）
  stream({ method: 'message.delta', params: { messageId: RUN, delta: '新片段', kind: 'text' } })
  await waitFor(() => expect(bucket()?.messages.at(-1)).toMatchObject({ role: 'assistant', content: '新片段' }))
  expect(bucket()?.historyLoaded).not.toBe(true)

  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByText(/审查改动/)
  expect(transcriptCalls()).toBe(1)
  expect(bucket()?.historyLoaded).toBe(true)
  expect(bucket()?.messages.map((item) => item.id).slice(0, 2)).toEqual(['u1', 'call-1'])
  expect(bucket()?.messages.at(-1)).toMatchObject({ role: 'assistant', content: '新片段' })
})

it('父桶未加载时使用回查返回的 subagent 还原头像/停止钮并可执行停止；种子同步绑定孙代行', async () => {
  // 父会话桶未塞进 subagents：只靠 session.subagentMessages 返回的 subagent 元数据与兄弟行绑定
  seed([state({ id: 'g2', name: 'grandchild', type: 'explore', description: '孙代任务', depth: 2, status: 'running', parentCallId: 'call-g2' })])
  const seedMessages: ChatMessage[] = [
    { id: 'u-seed', role: 'user', content: '派孙代去查', timestamp: 1 },
    {
      id: 'a-seed', role: 'assistant', content: '', timestamp: 2,
      toolCalls: [{ callId: 'call-g2', name: 'subagent', kind: 'read', summary: 'subagent(grandchild)', status: 'ok' }]
    }
  ]
  engineRequest.mockImplementation((method) => Promise.resolve(
    method === 'session.subagentMessages'
      ? { subagent: state({ id: CHILD, type: 'explore', status: 'queued', color: 'cyan' }), messages: seedMessages }
      : { ok: true }
  ))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  await within(content()).findByRole('button', { name: '打开子智能体 孙代任务 的过程页', hidden: true })
  expect(document.querySelector('[data-agent-face="waiting"]')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '停止' }))
  await waitFor(() => expect(engineRequest).toHaveBeenCalledWith('session.subagentInterrupt', { sessionId: SESSION, subagentId: CHILD }))
})

it('种子回查落桶前先冲刷在途流式增量，不丢尚未落桶的文本', async () => {
  vi.useFakeTimers()
  try {
    seed([state({ status: 'running', startedAt: Date.now() })])
    let release!: (value: unknown) => void
    engineRequest.mockImplementation((method) =>
      method === 'session.subagentMessages' ? new Promise((resolve) => { release = resolve }) : Promise.resolve({})
    )
    render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
    await act(async () => { await Promise.resolve() })
    // 增量入队但 30ms 定时器尚未触发
    stream({ method: 'message.delta', params: { messageId: RUN, delta: '缓冲尾字', kind: 'text' } })
    await act(async () => {
      release({ messages: [{ id: 'u1', role: 'user', content: '任务', timestamp: 1 }] })
      await Promise.resolve()
    })
    expect(bucket()?.historyLoaded).toBe(true)
    expect(bucket()?.messages.some((m) => m.type === undefined && m.content.includes('缓冲尾字'))).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('重载后直播桶尚未建运行态时，过程页依据快照中的活跃重试状态显示重试文案', async () => {
  const retry = {
    sessionId: CHILD,
    itemId: `retry:${RUN}:r1`,
    operationId: RUN,
    runId: RUN,
    requestId: 'r1',
    revision: 1,
    scope: 'subagent' as const,
    retryIndex: 1,
    maxRetries: 2,
    retryDelayMs: 5000,
    category: 'rate_limit' as const,
    status: 'waiting' as const,
    canRetryNow: false as const,
    updatedAt: 10
  }
  engineRequest.mockImplementation((method) => Promise.resolve(
    method === 'session.subagentMessages'
      ? { subagent: state({ id: CHILD, status: 'running', retries: [retry] }), messages: [{ id: 'u1', role: 'user', content: '查文件', timestamp: 1 }] }
      : { ok: true }
  ))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  expect(await within(content()).findByText('正在重试（1/2）· 限流，约 5s 后重试')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
})

it('子会话熔断原因在直播态与重开历史回看态均落入 RunTrace，不在页头重复展示', async () => {
  const fuseMessage = '自动压缩后连续 3 次迅速填满，已停止。可能是某个文件或输出太大，建议分段读取或新开会话。'
  engineRequest.mockImplementation((method) => Promise.resolve(
    method === 'session.subagentMessages'
      ? {
          subagent: state({ id: CHILD, status: 'failed', stopReason: 'error', changeTurnId: 'sub-c1-1', guardrailReason: 'compaction_rapid_refill', lastError: fuseMessage }),
          messages: [{ id: 'u1', role: 'user', turnId: 'sub-c1-1', content: '检查大文件', timestamp: 1 }]
        }
      : { ok: true }
  ))
  // 直播态
  seed([state({ id: CHILD, status: 'failed', stopReason: 'error', changeTurnId: 'sub-c1-1', guardrailReason: 'compaction_rapid_refill', lastError: fuseMessage })])
  stream({ method: 'run.started', params: { runId: RUN, messages: [] } })
  stream({ method: 'input.delivered', params: { messageId: `${RUN}:u1`, text: '检查大文件', timestamp: 1 } })
  stream({ method: 'run.failed', params: { runId: RUN, reason: 'error', guardrailReason: 'compaction_rapid_refill', message: fuseMessage } })
  const first = render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  const liveAlert = await within(content()).findByRole('alert')
  expect(liveAlert.getAttribute('data-slot')).toBe('run-error')
  expect(liveAlert.textContent).toContain(fuseMessage)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  first.unmount()

  // 重开历史回看态（清空直播桶，仅靠 session.subagentMessages 返回的脱敏 lastError 与匹配的 changeTurnId）
  useChatStore.setState({ bySession: {} })
  engineRequest.mockImplementation((method) => Promise.resolve(
    method === 'session.subagentMessages'
      ? {
          subagent: state({ id: CHILD, status: 'failed', stopReason: 'error', changeTurnId: 'sub-c1-1', guardrailReason: 'compaction_rapid_refill', lastError: fuseMessage }),
          messages: [{ id: 'u1', role: 'user', turnId: 'sub-c1-1', content: '检查大文件', timestamp: 1 }]
        }
      : { ok: true }
  ))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  const historyAlert = await within(content()).findByRole('alert')
  expect(historyAlert.getAttribute('data-slot')).toBe('run-error')
  expect(historyAlert.textContent).toContain(fuseMessage)
  expect(within(content()).getByText('出错了')).toBeInTheDocument()
  expect(screen.getAllByRole('alert')).toHaveLength(1)
})

it('子会话停止被拒、未接收输入即失败与重开时均不吞错、也不误标上一轮成功回答', async () => {
  // 1. 停止请求被引擎拒绝（运行中）：错误显示在页头 alert
  seed([state({ id: CHILD, status: 'running', startedAt: 1 })])
  stream({ method: 'run.started', params: { runId: RUN, messages: [] } })
  stream({ method: 'input.delivered', params: { messageId: `${RUN}:u1`, text: '运行中', timestamp: 1 } })
  engineRequest.mockImplementation((method) =>
    method === 'session.subagentInterrupt'
      ? Promise.reject(new Error('停止被拒绝'))
      : Promise.resolve({ messages: [] })
  )
  const stopView = render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  fireEvent.click(screen.getByRole('button', { name: '停止' }))
  const stopAlert = await screen.findByRole('alert')
  expect(stopAlert.textContent).toContain('停止被拒绝')
  stopView.unmount()
  await act(async () => { await Promise.resolve() })

  // 2. 新激活未接收输入就失败（已有上一轮成功历史，直播态）：先挂载观看再收终态，错误落页头，上一轮保持「用时」
  useChatStore.setState({ bySession: {} })
  seed([state({ id: CHILD, status: 'running', changeTurnId: 'sub-c1-2' })])
  stream({
    method: 'run.started',
    params: {
      runId: 'sub-c1-2',
      messages: [
        { id: 'u1', role: 'user', turnId: 'sub-c1-1', content: '第一轮', timestamp: 1 },
        { id: 'a1', role: 'assistant', turnId: 'sub-c1-1', content: '完成', durationMs: 1000, timestamp: 2 }
      ]
    }
  })
  const unstartedLive = render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  act(() => {
    useChatStore.setState((prev) => ({
      bySession: {
        ...prev.bySession,
        [SESSION]: {
          ...(prev.bySession[SESSION] ?? emptyBucket()),
          subagents: [state({ id: CHILD, status: 'failed', stopReason: 'error', changeTurnId: 'sub-c1-2' })]
        }
      }
    }))
    stream({ method: 'run.failed', params: { runId: 'sub-c1-2', reason: 'error', message: '鉴权失败' } })
  })
  const liveErr = await screen.findByRole('alert')
  expect(liveErr.getAttribute('data-slot')).toBeNull()
  expect(liveErr.textContent).toContain('鉴权失败')
  expect(within(content()).getByText('用时 1.00 秒')).toBeInTheDocument()
  expect(within(content()).queryByText('出错了')).toBeNull()
  unstartedLive.unmount()
  await act(async () => { await Promise.resolve() })

  // 3. 重开上述会话（changeTurnId 为 sub-c1-2，但转录末轮仍是 sub-c1-1）：上一轮不被误标「出错了」
  useChatStore.setState({ bySession: {} })
  engineRequest.mockImplementation((method) => Promise.resolve(
    method === 'session.subagentMessages'
      ? {
          subagent: state({ id: CHILD, status: 'failed', stopReason: 'error', changeTurnId: 'sub-c1-2', guardrailReason: 'compaction_failed', lastError: '熔断说明' }),
          messages: [
            { id: 'u1', role: 'user', turnId: 'sub-c1-1', content: '第一轮', timestamp: 1 },
            { id: 'a1', role: 'assistant', turnId: 'sub-c1-1', content: '完成', durationMs: 1000, timestamp: 2 }
          ]
        }
      : { ok: true }
  ))
  render(<SubagentTab tab={tab(CHILD, 'reviewer')} active />)
  const reopenedErr = await screen.findByRole('alert')
  expect(reopenedErr.getAttribute('data-slot')).toBeNull()
  expect(reopenedErr.textContent).toContain('熔断说明')
  expect(within(content()).getByText('用时 1.00 秒')).toBeInTheDocument()
  expect(within(content()).queryByText('出错了')).toBeNull()
})
