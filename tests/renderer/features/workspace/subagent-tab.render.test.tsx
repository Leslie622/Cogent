/**
 * 子会话过程页（子会话座）：转录经 session.subagentMessages 回查，挂在对话流同一套滚动壳里
 * （TurnGroup 的消息行依赖 MessageScroller）；重取时机 = 目录快照变化，或本子会话的实时活动
 * 换了轮次/换了工具；孙代的行与对话里的行读同一份根会话目录，点开是它自己的过程页。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SubagentTab } from '@/features/workspace/SubagentTab'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { EMPTY_WORKSPACE, useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import type { ChatMessage, SubagentState } from '@/env.d'

type SubagentTabSpec = Extract<WorkspaceTab, { kind: 'subagent' }>
const SESSION = 'parent-1'
const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>()

function state(overrides: Partial<SubagentState>): SubagentState {
  return {
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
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

/** 滚动壳的内容区：转录渲染在这里（正文经 Markdown 分段，按片段找） */
const content = (): HTMLElement => {
  const node = document.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')
  if (node === null) throw new Error('过程页没有挂上滚动壳')
  return node
}

/** 一段带用户消息与 subagent 调用（绑定孙代 g1）的子会话转录 */
const MESSAGES: ChatMessage[] = [
  { id: 'u1', role: 'user', content: '[来自智能体 main 的消息]\n审查改动', timestamp: 0 },
  {
    id: 'a1', role: 'assistant', content: '', timestamp: 1,
    toolCalls: [{ callId: 'call-1', name: 'subagent', kind: 'read', summary: 'subagent(...)', status: 'ok', subagent: { childSessionId: 'g1', name: 'scout', type: 'explore' } }]
  }
]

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

it('状态读会话桶；转录回查一次并挂在滚动壳里渲染（用户消息行依赖 MessageScroller）；快照换引用才重取', async () => {
  seed([state({ status: 'running', startedAt: 1 })], { c1: { turn: 2 } })
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  render(<SubagentTab tab={tab('c1', 'reviewer')} active />)
  await within(content()).findByText(/审查改动/)
  expect(document.querySelector('[data-slot="message-scroller"]')).not.toBeNull()
  expect(screen.getByText('第 3 轮')).toBeTruthy()
  expect(screen.getByText('general · 审查改动')).toBeTruthy()
  expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
  expect(engineRequest).toHaveBeenCalledWith('session.subagentMessages', { sessionId: SESSION, subagentId: 'c1' })

  act(() => {
    useChatStore.setState((previous) => ({ bySession: { [SESSION]: { ...previous.bySession[SESSION]!, subagents: [state({ status: 'completed', startedAt: 1, endedAt: 5000 })] } } }))
  })
  await waitFor(() => expect(transcriptCalls()).toBe(2))
  expect(screen.getByText('已完成 · 用时 5 秒')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
})

it('在跑时活动换了轮次或换了工具就重取转录；只变正文尾部不重取', async () => {
  seed([state({ status: 'running', startedAt: 1 })], { c1: { turn: 0, tool: { name: 'grep', summary: 'grep(src)' } } })
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  render(<SubagentTab tab={tab('c1', 'reviewer')} active />)
  await within(content()).findByText(/审查改动/)
  expect(screen.getByText('第 1 轮 · 正在执行 grep')).toBeTruthy()
  expect(transcriptCalls()).toBe(1)

  const patchActivity = (activity: { turn: number; tool?: { name: string; summary?: string }; textTail?: string }): void => {
    act(() => {
      useChatStore.setState((previous) => ({ bySession: { [SESSION]: { ...previous.bySession[SESSION]!, subagentActivity: { c1: activity } } } }))
    })
  }
  // 同一轮同一个工具、正文尾部在长：转录里还没有新条目
  patchActivity({ turn: 0, tool: { name: 'grep', summary: 'grep(src)' }, textTail: '正在读 src/a.ts' })
  expect(transcriptCalls()).toBe(1)
  // 换了工具：助手消息带着新的工具调用落盘了
  patchActivity({ turn: 0, tool: { name: 'read', summary: 'read(src/a.ts)' } })
  await waitFor(() => expect(transcriptCalls()).toBe(2))
  // 进入下一轮：上一轮整条回答落盘了
  patchActivity({ turn: 1 })
  await waitFor(() => expect(transcriptCalls()).toBe(3))
  expect(screen.getByText('第 2 轮')).toBeTruthy()
})

it('发消息与停止走子会话专属通道，参数带父会话', async () => {
  seed([state({ status: 'running', startedAt: 1 })])
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: [] } : { messageId: 'msg-1' }))
  render(<SubagentTab tab={tab('c1', 'reviewer')} active />)
  await screen.findByText('还没有消息。')
  fireEvent.change(screen.getByPlaceholderText('给 reviewer 发消息（空闲时即开始新的一轮）'), { target: { value: '再看一处' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  await waitFor(() => expect(engineRequest).toHaveBeenCalledWith('session.subagentSend', { sessionId: SESSION, subagentId: 'c1', message: '再看一处' }))
  expect(screen.getByPlaceholderText<HTMLInputElement>('给 reviewer 发消息（空闲时即开始新的一轮）').value).toBe('')
  fireEvent.click(screen.getByRole('button', { name: '停止' }))
  expect(engineRequest).toHaveBeenCalledWith('session.subagentInterrupt', { sessionId: SESSION, subagentId: 'c1' })
})

it('技能 fork 的过程页：类型显示成「技能 <技能名>」；一次性的子会话，没有发消息入口', async () => {
  seed([state({ name: 'skill-1', type: 'skill:review', skill: 'review', description: '分叉审查', background: false })])
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: [] } : {}))
  render(<SubagentTab tab={tab('c1', 'skill-1')} active />)
  await screen.findByText('还没有消息。')
  expect(screen.getByText('技能 review · 分叉审查')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
  expect(screen.getByText('一次性的技能执行，结束后不能续聊；要再做一次就在对话里重新调用该技能。')).toBeTruthy()
})

it('页里孙代的行读根会话目录里它自己的状态；点开是孙代的过程页（同一父会话）', async () => {
  seed(
    [
      state({ id: 'c1', status: 'running', startedAt: 1 }),
      state({ id: 'g1', name: 'scout', type: 'explore', description: '找入口', depth: 2, status: 'running', startedAt: 1 })
    ],
    { g1: { turn: 3, tool: { name: 'grep', summary: 'grep(entry)' } } }
  )
  engineRequest.mockImplementation((method) => Promise.resolve(method === 'session.subagentMessages' ? { messages: MESSAGES } : {}))
  render(<SubagentTab tab={tab('c1', 'reviewer')} active />)
  await within(content()).findByText('找入口')
  expect(screen.getByText('第 4 轮 · 正在执行 grep')).toBeTruthy()
  // 终态回合的过程条目收在折叠体里（与对话流同一配方）：行在 DOM 里，展开后才可见、可点
  fireEvent.click(within(content()).getByRole('button', { name: /打开子智能体 scout/, hidden: true }))
  const scope = useWorkspaceStore.getState().scopes['scope-1']
  expect(scope.tabs).toHaveLength(1)
  expect(scope.tabs[0]).toMatchObject({ kind: 'subagent', sessionId: SESSION, subagentId: 'g1', title: 'scout' })
})
