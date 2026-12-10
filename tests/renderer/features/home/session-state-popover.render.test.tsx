/**
 * 会话状态浮窗（子会话座）：子智能体与待办两组、运行中优先的排序、停止钮与来源。
 * 数据直接来自活动会话桶；浮窗经 portal 渲染，查询走 screen。
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_WORKSPACE, useWorkspaceStore } from '@/stores/workspace'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { SessionStatePopover } from '@/features/home/SessionStatePopover'
import type { SubagentState, TodoItem } from '@/env.d'

const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>(() => Promise.resolve({ ok: true }))
const SESSION = 's1'

function subagent(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'running', depth: 1, fork: false, background: true, activations: 1, createdAt: 1,
    startedAt: 1, ...overrides
  }
}

function seed(subagents: SubagentState[], todos: TodoItem[] = []): void {
  useChatStore.setState((state) => ({
    activeSessionId: SESSION,
    bySession: {
      ...state.bySession,
      [SESSION]: {
        ...emptyBucket(),
        subagents,
        subagentActivity: Object.fromEntries(subagents.filter((entry) => entry.status === 'running').map((entry) => [entry.id, { turn: 2, tool: { name: 'grep', summary: 'grep(src)' } }])),
        todos
      }
    }
  }))
}

beforeEach(() => {
  vi.stubGlobal('cogent', {
    engineRequest,
    onEngineEvent: () => () => {}
  })
  useChatStore.setState({ activeSessionId: null, bySession: {} })
  useWorkspaceStore.setState({ activeScopeId: 'scope-1', scopes: { 'scope-1': { ...EMPTY_WORKSPACE } } })
})

describe('会话状态浮窗', () => {
  it('运行中的子智能体在首行，状态跟随回合与当前工具；停止钮走 session.subagentInterrupt', () => {
    seed([
      subagent({ id: 'c-done', name: 'planner', description: '制定计划', status: 'completed', endedAt: 8_001, activations: 2 }),
      subagent()
    ])
    render(<SessionStatePopover />)
    fireEvent.click(screen.getByRole('button', { name: '会话状态' }))
    const panel = screen.getByRole('dialog')
    expect(within(panel).getByText('子智能体')).toBeTruthy()
    expect(within(panel).getByText('运行中 1')).toBeTruthy()
    // 行标题是任务概要（类型名跟在旁边），模型面的名字不上界面；运行中优先：审查改动在制定计划之前
    const titles = within(panel).getAllByText(/^(审查改动|制定计划)$/).map((node) => node.textContent)
    expect(titles).toEqual(['审查改动', '制定计划'])
    expect(within(panel).getAllByText('General', { selector: 'span.truncate + span' })).toHaveLength(2)
    expect(within(panel).queryByText(/^(reviewer|planner)$/)).toBeNull()
    expect(within(panel).getByText('第 3 轮 · 正在执行 grep')).toBeTruthy()
    expect(within(panel).getByText('已完成 · 用时 8 秒')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: '停止 审查改动' }))
    expect(engineRequest).toHaveBeenCalledWith('session.subagentInterrupt', { sessionId: SESSION, subagentId: 'c1' })
  })

  it('待办组沿用清单配方；两组都空时不渲染触发钮', async () => {
    seed([], [
      { content: '读实现', status: 'completed' },
      { content: '写测试', status: 'in_progress' }
    ])
    render(<SessionStatePopover />)
    fireEvent.click(screen.getByRole('button', { name: '会话状态' }))
    const panel = screen.getByRole('dialog')
    expect(within(panel).getByText('待办')).toBeTruthy()
    expect(within(panel).getByText('1/2')).toBeTruthy()
    expect(within(panel).getByText('写测试')).toBeTruthy()

    useChatStore.setState({ activeSessionId: 'other', bySession: {} })
    await waitFor(() => expect(screen.queryByRole('button', { name: '会话状态' })).toBeNull())
  })

  it('新聊天（无会话）不渲染触发钮', () => {
    render(<SessionStatePopover />)
    expect(screen.queryByRole('button', { name: '会话状态' })).toBeNull()
  })

  it('超过 5 行才给展开入口；点击行打开（或聚焦）子会话标签', () => {
    seed(Array.from({ length: 7 }, (_, index) => subagent({ id: `c${index}`, name: `agent-${index}`, description: `任务 ${index}`, status: index === 0 ? 'running' : 'completed' })))
    render(<SessionStatePopover />)
    fireEvent.click(screen.getByRole('button', { name: '会话状态' }))
    const panel = screen.getByRole('dialog')
    expect(within(panel).getByText('展开其余 2 个')).toBeTruthy()
    fireEvent.click(within(panel).getByText('任务 1'))
    const scope = useWorkspaceStore.getState().scopes['scope-1']
    expect(scope.tabs).toHaveLength(1)
    expect(scope.tabs[0]).toMatchObject({ kind: 'subagent', sessionId: SESSION, subagentId: 'c1', title: '任务 1' })
    expect(scope.activeId).toBe(scope.tabs[0].id)
  })

  it('技能 fork 显示成「技能 <技能名>」；运行中的照常优先，已结束的排在已结束的子智能体之后', () => {
    seed([
      subagent({ id: 'c-skill-done', name: 'skill-2', type: 'skill:lint', skill: 'lint', description: '分叉检查', status: 'completed', endedAt: 9_000 }),
      subagent({ id: 'c-done', name: 'planner', status: 'completed', endedAt: 8_001 }),
      subagent({ id: 'c-skill-run', name: 'skill-1', type: 'skill:review', skill: 'review', description: '分叉审查' })
    ])
    render(<SessionStatePopover />)
    fireEvent.click(screen.getByRole('button', { name: '会话状态' }))
    const panel = screen.getByRole('dialog')
    // 行顺序按任务概要看：分叉审查（运行中的技能 fork）→ 审查改动 → 分叉检查
    const titles = within(panel).getAllByText(/^(分叉审查|审查改动|分叉检查)$/).map((node) => node.textContent)
    expect(titles).toEqual(['分叉审查', '审查改动', '分叉检查'])
    expect(within(panel).getByText('技能 review')).toBeTruthy()
  })
})
