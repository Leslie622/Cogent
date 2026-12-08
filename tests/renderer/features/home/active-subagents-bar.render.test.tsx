/**
 * 输入框上方活跃子智能体状态条（ActiveSubagentsBar）组件测试：
 * - 无活跃子智能体 / 无 sessionId 时不挂载 DOM；
 * - running / queued / 等待确认与回答按优先级选中主状态项并逐 100ms 更新计时（活计时最多 1 位小数）；
 * - 条是无边框的浅底卡片，左侧是主子智能体的脸谱（运行中即左右看的动画态），不再是通用 spinner；
 * - 点击「详情」打开对应过程页，点击「停止」触发 session.subagentInterrupt；全部落定后自动收起。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActiveSubagentsBar } from '@/features/home/ActiveSubagentsBar'
import { SUBAGENT_FACE_TILE } from '@/lib/subagents'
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

it('用时过一分钟只到整秒；等待裁决时脸谱是静态的等待态', () => {
  vi.setSystemTime(80_000)
  useChatStore.setState({
    bySession: {
      [SESSION]: {
        ...emptyBucket(),
        subagents: [subagent('c1', 'running', { description: '环境侦察', startedAt: 9_750, waitingFor: 'approval' })]
      }
    }
  })
  render(<ActiveSubagentsBar sessionId={SESSION} />)
  const bar = document.querySelector('[data-active-subagents-bar]')
  expect(bar?.textContent).toContain('等待确认 · 环境侦察')
  // 「1 分 10.25 秒」回归：分秒档不带秒位小数
  expect(bar?.textContent).toContain('1 分 10 秒')
  expect(bar?.textContent).not.toContain('10.25')
  expect(bar?.querySelector('[data-agent-face="waiting"]')).not.toBeNull()
})

it('展示运行中子智能体与计数、实时走字；可点详情与停止并随终态消失', async () => {
  useChatStore.setState({
    bySession: {
      [SESSION]: {
        ...emptyBucket(),
        subagents: [
          subagent('c1', 'queued', { name: 'worker-queued', createdAt: 8_000 }),
          subagent('c2', 'running', { name: 'disk-audit', description: '磁盘审计', color: 'purple', startedAt: 5_000 })
        ]
      }
    }
  })
  render(<ActiveSubagentsBar sessionId={SESSION} />)

  const bar = document.querySelector('[data-active-subagents-bar]')
  expect(bar).not.toBeNull()
  // 无边框的浅底卡片；左侧是主子智能体的脸谱（运行态、取身份色），不再用通用 spinner
  expect(bar?.className).toContain('bg-muted/60')
  expect(bar?.className).not.toMatch(/\bborder/)
  const face = bar?.querySelector<HTMLElement>('[data-agent-face="running"]')
  expect(face).not.toBeNull()
  expect(face?.className).toContain(SUBAGENT_FACE_TILE.purple)
  expect(bar?.querySelector('.working-spinner')).toBeNull()
  // 标题是任务概要，不是模型面的名字
  expect(bar?.textContent).toContain('运行中 · 磁盘审计')
  expect(bar?.textContent).not.toContain('disk-audit')
  expect(bar?.textContent).toContain('等 2 个')
  expect(bar?.textContent).toContain('5.0 秒')

  // 计时器与工作行同一个 100ms 挂钟钩子，活计时展示到 0.1 秒，不因 50Hz 高频跳动
  act(() => { vi.advanceTimersByTime(20) })
  expect(bar?.textContent).toContain('5.0 秒')
  act(() => { vi.advanceTimersByTime(80) })
  expect(bar?.textContent).toContain('5.1 秒')
  act(() => { vi.advanceTimersByTime(1_900) })
  expect(bar?.textContent).toContain('7.0 秒')

  fireEvent.click(screen.getByRole('button', { name: '详情' }))
  expect(useWorkspaceStore.getState().scopes[SESSION].tabs[0]).toMatchObject({
    kind: 'subagent',
    sessionId: SESSION,
    subagentId: 'c2',
    title: '磁盘审计'
  })

  // 切到等待确认与停止操作：真实 timer/Promise 配合 flush
  vi.useRealTimers()
  fireEvent.click(screen.getByRole('button', { name: '停止 磁盘审计' }))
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
