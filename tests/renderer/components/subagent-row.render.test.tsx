/**
 * 对话里的子智能体行（子会话座）：一行（脸谱 + 类型 + 任务概要 + 状态），状态跟随**子会话**——
 * 后台形态下工具调用早已返回，行仍显示运行到第几轮；点击打开该子会话的过程页。
 * 脸谱（素材库 agent-faces）随子会话状态更新。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { SubagentRow } from '@/components/agent/subagent/subagent-row'
import { SUBAGENT_FACE_TILE, defaultAgentColor } from '@/lib/subagents'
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

it('运行中：行尾是子会话的状态（第几轮、当前工具），不跟工具调用的执行态；General 显示搭扣', () => {
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动', color: 'purple',
    status: 'running', depth: 1, fork: false, background: true, activations: 1, createdAt: 1, startedAt: 1
  }, { turn: 0, tool: { name: 'grep' } })
  const view = render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(screen.getByText('General')).toBeTruthy()
  expect(screen.getByText('审查改动')).toBeTruthy()
  expect(screen.getByText('第 1 轮 · 正在执行 grep')).toBeTruthy()
  const face = document.querySelector('[data-agent-face="running"] img')
  expect(face?.getAttribute('src')).toContain('/mascots/buckle-loading.png')
  view.unmount()
  // 等你裁决：眼睛回到静态的等待态
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'running', waitingFor: 'approval', depth: 1, fork: false, background: true, activations: 1, createdAt: 1, startedAt: 1
  })
  render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(document.querySelector('[data-agent-face="waiting"]')).not.toBeNull()
})

it('结束态跟随快照（完成/失败/失联），目录里没有记录时退回「已结束」', () => {
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1
  })
  const view = render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(screen.getByText('已完成')).toBeTruthy()
  // 完成的搭扣默认静帧（悬停时覆动图），右下角叠绿勾徽标
  const completedImages = [...document.querySelectorAll('[data-agent-face="completed"] img')]
  expect(completedImages[0]?.getAttribute('src')).toContain('/mascots/buckle-still.png')
  expect(completedImages.some((img) => img.getAttribute('src')?.includes('badge-completed.svg'))).toBe(true)
  view.unmount()
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'reviewer', type: 'general', description: '审查改动',
    status: 'lost', stopReason: 'host_restart', depth: 1, fork: false, background: true, activations: 1, createdAt: 1
  })
  const lost = render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(screen.getByText(/^已失联/)).toBeTruthy()
  expect(document.querySelector('[data-agent-face="stopped"]')).not.toBeNull()
  lost.unmount()
  seed(undefined)
  render(<SubagentRow record={RECORD} sessionId={SESSION} />)
  expect(screen.getByText('已结束')).toBeTruthy()
})

it('技能 fork：类型显示成「技能 <技能名>」，脸谱按它的类型取缺省色；目录里没有记录时按调用记录上的类型判断', () => {
  const record = { childSessionId: 'c1', name: 'skill-1', type: 'skill:review' }
  seed({
    id: 'c1', parentSessionId: SESSION, name: 'skill-1', type: 'skill:review', skill: 'review', description: '分叉审查',
    status: 'completed', depth: 1, fork: false, background: false, activations: 1, createdAt: 1
  })
  const view = render(<SubagentRow record={record} sessionId={SESSION} />)
  expect(screen.getByText('技能 review')).toBeTruthy()
  expect(document.querySelector('.lucide-bot')).toBeNull()
  expect(document.querySelector('[data-agent-face="completed"]')?.className).toContain(SUBAGENT_FACE_TILE[defaultAgentColor('skill:review')])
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
  // 无障碍名称与标签标题都取任务概要，不是模型面的名字 reviewer
  fireEvent.click(screen.getByRole('button', { name: '打开子智能体 审查改动 的过程页' }))
  fireEvent.click(screen.getByRole('button', { name: '打开子智能体 审查改动 的过程页' }))
  const scope = useWorkspaceStore.getState().scopes['scope-1']
  expect(scope.tabs).toHaveLength(1)
  expect(scope.tabs[0]).toMatchObject({ kind: 'subagent', sessionId: SESSION, subagentId: 'c1', title: '审查改动' })
})
