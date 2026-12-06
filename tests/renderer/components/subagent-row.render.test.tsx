/**
 * 对话里的子智能体行（子会话座）：一行（类型 + 任务概要 + 状态），状态跟随**子会话**——
 * 后台形态下工具调用早已返回，行仍显示运行到第几轮；点击打开该子会话的过程页。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { SubagentRow, SubagentTurnNote } from '@/components/agent/subagent-row'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { EMPTY_WORKSPACE, useWorkspaceStore } from '@/stores/workspace'
import type { SubagentState } from '@/env.d'

const SESSION = 's1'
const RECORD = { childSessionId: 'c1', name: 'reviewer', type: 'general' }

function seed(state: SubagentState | undefined, activity: { turn: number; tool?: { name: string } } | undefined = undefined): void {
  useChatStore.setState({
    activeSessionId: SESSION,
    bySession: {
      [SESSION]: {
        ...emptyBucket(),
        subagents: state === undefined ? [] : [state],
        subagentActivity: state !== undefined && activity !== undefined ? { [state.id]: activity } : {}
      }
    }
  })
}

beforeEach(() => {
  vi.stubGlobal('cogent', { engineRequest: () => Promise.resolve({}), onEngineEvent: () => () => {} })
  useChatStore.setState({ activeSessionId: null, bySession: {} })
  useWorkspaceStore.setState({ activeScopeId: 'scope-1', scopes: { 'scope-1': { ...EMPTY_WORKSPACE } } })
})

it('运行中：行尾是子会话的状态（第几轮、当前工具），不跟工具调用的执行态', () => {
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'running', depth: 1, fork: false, background: true, activations: 1, createdAt: 1, startedAt: 1
  }, { turn: 0, tool: { name: 'grep' } })
  render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(screen.getByText('general')).toBeTruthy()
  expect(screen.getByText('审查改动')).toBeTruthy()
  expect(screen.getByText('第 1 轮 · 正在执行 grep')).toBeTruthy()
})

it('结束态跟随快照（完成/失败/失联），目录里没有记录时退回「已结束」', () => {
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1
  })
  const view = render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(screen.getByText('已完成')).toBeTruthy()
  view.unmount()
  seed(undefined)
  render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(screen.getByText('已结束')).toBeTruthy()
})

it('技能 fork：类型显示成「技能 <技能名>」、图标换成技能的；目录里没有记录时按调用记录上的类型判断', () => {
  const record = { childSessionId: 'c1', name: 'skill-1', type: 'skill:review' }
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'skill-1', type: 'skill:review', skill: 'review', description: '分叉审查',
    status: 'completed', depth: 1, fork: false, background: false, activations: 1, createdAt: 1
  })
  const view = render(<SubagentRow record={record} sessionId={SESSION} />)
  expect(screen.getByText('技能 review')).toBeTruthy()
  expect(document.querySelector('.lucide-wand-sparkles')).not.toBeNull()
  expect(document.querySelector('.lucide-bot')).toBeNull()
  view.unmount()
  seed(undefined)
  render(<SubagentRow record={record} sessionId={SESSION} />)
  expect(screen.getByText('技能 review')).toBeTruthy()
  expect(screen.getByText('已结束')).toBeTruthy()
})

it('点击打开过程页标签；同键重复打开只聚焦已有标签', () => {
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1
  })
  render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  fireEvent.click(screen.getByRole('button', { name: /打开子智能体 reviewer/ }))
  fireEvent.click(screen.getByRole('button', { name: /打开子智能体 reviewer/ }))
  const scope = useWorkspaceStore.getState().scopes['scope-1']
  expect(scope.tabs).toHaveLength(1)
  expect(scope.tabs[0]).toMatchObject({ kind: 'subagent', sessionId: SESSION, subagentId: 'c1', title: 'reviewer' })
})

it('合成回合标注：说明来源与触发它的子会话', () => {
  render(<SubagentTurnNote origin={{ kind: 'subagent', names: ['reviewer', 'planner'] }} />)
  expect(screen.getByText('由子智能体结果触发')).toBeTruthy()
  expect(screen.getByText('reviewer、planner')).toBeTruthy()
})
