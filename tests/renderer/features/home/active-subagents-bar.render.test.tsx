/**
 * 输入框上方活跃子智能体状态条（ActiveSubagentsBar）组件测试：
 * - 无活跃子智能体 / 无 sessionId 时不挂载 DOM；
 * - running / queued / 等待确认与回答按优先级选中主状态项并每秒更新计时；
 * - 点击「详情」打开对应过程页，点击「停止」触发 session.subagentInterrupt；全部落定后自动收起。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActiveSubagentsBar } from '@/features/home/ActiveSubagentsBar'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { EMPTY_WORKSPACE, useWorkspaceStore } from '@/stores/workspace'
import type { SubagentState } from '@/env.d'

const SESSION = 'parent-1'
const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>()

function subagent(id: string, status: SubagentState['status'], overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    id,
    parentSessionId: SESSION,
    name: id,
    type: 'general',
    description: '任务',
    status,
    depth: 1,
    fork: false,
    background: true,
    activations: 1,
    createdAt: 1_000,
    ...overrides
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  engineRequest.mockReset().mockResolvedValue({ ok: true })
  vi.stubGlobal('cogent', { engineRequest, onEngineEvent: () => () => {} })
  useChatStore.setState({ activeSessionId: SESSION, bySession: {} })
  useWorkspaceStore.setState({ activeScopeId: SESSION, scopes: { [SESSION]: { ...EMPTY_WORKSPACE } } })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('无会话或只有已结束子智能体时不渲染', () => {
  const { rerender } = render(<ActiveSubagentsBar sessionId={undefined} />)
  expect(document.querySelector('[data-active-subagents-bar]')).toBeNull()

  useChatStore.setState({ bySession: { [SESSION]: { ...emptyBucket(), subagents: [subagent('c1', 'completed', { endedAt: 9_000 })] } } })
  rerender(<ActiveSubagentsBar sessionId={SESSION} />)
  expect(document.querySelector('[data-active-subagents-bar]')).toBeNull()
})

it('展示运行中子智能体与计数、实时走字；可点详情与停止并随终态消失', async () => {
  useChatStore.setState({
    bySession: {
      [SESSION]: {
        ...emptyBucket(),
        subagents: [
          subagent('c1', 'queued', { name: 'worker-queued', createdAt: 8_000 }),
          subagent('c2', 'running', { name: 'disk-audit', startedAt: 5_000 })
        ]
      }
    }
  })
  render(<ActiveSubagentsBar sessionId={SESSION} />)

  const bar = document.querySelector('[data-active-subagents-bar]')
  expect(bar).not.toBeNull()
  expect(bar?.textContent).toContain('运行中 · disk-audit')
  expect(bar?.textContent).toContain('等 2 个')
  expect(bar?.textContent).toContain('5.00 秒')

  // 计时器按 100ms 亚秒粒度推进（带小数时与工作行同拍走字，不卡成整秒跳）
  act(() => { vi.advanceTimersByTime(100) })
  expect(bar?.textContent).toContain('5.10 秒')
  act(() => { vi.advanceTimersByTime(1_900) })
  expect(bar?.textContent).toContain('7.00 秒')

  fireEvent.click(screen.getByRole('button', { name: '详情' }))
  expect(useWorkspaceStore.getState().scopes[SESSION].tabs[0]).toMatchObject({
    kind: 'subagent',
    sessionId: SESSION,
    subagentId: 'c2',
    title: 'disk-audit'
  })

  // 切到等待确认与停止操作：真实 timer/Promise 配合 flush
  vi.useRealTimers()
  fireEvent.click(screen.getByRole('button', { name: '停止 disk-audit' }))
  await waitFor(() => expect(engineRequest).toHaveBeenCalledWith('session.subagentInterrupt', { sessionId: SESSION, subagentId: 'c2' }))

  act(() => {
    useChatStore.setState({
      bySession: {
        [SESSION]: {
          ...emptyBucket(),
          subagents: [
            subagent('c1', 'completed', { name: 'worker-queued', startedAt: 8_000, endedAt: 11_000 }),
            subagent('c2', 'interrupted', { name: 'disk-audit', startedAt: 5_000, endedAt: 12_000 })
          ]
        }
      }
    })
  })
  expect(document.querySelector('[data-active-subagents-bar]')).toBeNull()
})
