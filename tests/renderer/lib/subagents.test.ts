/** 子会话呈现辅助（子会话座）：缺省身份色求值、脸谱状态映射、状态与类型文案、机身色板。纯函数直测。 */
import { describe, expect, it } from 'vitest'
import { AGENT_COLORS } from '@shared/renderer-contracts'
import type { SubagentState } from '@/env.d'
import {
  defaultAgentColor,
  isSkillForkType,
  SUBAGENT_FACE_INK,
  SUBAGENT_FACE_TILE,
  SUBAGENT_TURN_SURFACE,
  subagentFaceState,
  subagentStatusText,
  subagentTypeLabel
} from '@/lib/subagents'

const state = (overrides: Partial<SubagentState>): SubagentState => ({
  id: 'c1', parentSessionId: 's1', name: 'reviewer', type: 'general', description: '',
  status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1, ...overrides
})

describe('defaultAgentColor（定义没声明颜色时的身份色）', () => {
  it('内置类型固定：探索青、通用蓝', () => {
    expect(defaultAgentColor('explore')).toBe('cyan')
    expect(defaultAgentColor('general')).toBe('blue')
  })

  it('其余定义按名字哈希取色：同名同色、落在八色预设内、不同的名字散得开', () => {
    const names = ['reviewer', 'planner', 'scout', 'coder', 'tester', 'writer', 'skill:review', 'plugin:a', 'plugin:b', 'x', 'y', 'z']
    for (const name of names) {
      expect(AGENT_COLORS, name).toContain(defaultAgentColor(name))
      expect(defaultAgentColor(name), name).toBe(defaultAgentColor(name))
    }
    expect(new Set(names.map((name) => defaultAgentColor(name))).size).toBeGreaterThan(3)
  })
})

describe('subagentFaceState（子会话状态 → 脸谱）', () => {
  it.each([
    ['排队中', { status: 'queued' }, 'waiting'],
    ['运行中', { status: 'running' }, 'running'],
    ['运行中等你审批', { status: 'running', waitingFor: 'approval' }, 'waiting'],
    ['运行中等你回答', { status: 'running', waitingFor: 'question' }, 'waiting'],
    ['已完成', { status: 'completed' }, 'completed'],
    ['失败', { status: 'failed', stopReason: 'error' }, 'failed'],
    ['已中止', { status: 'interrupted', stopReason: 'cancelled' }, 'stopped'],
    ['达轮数上限', { status: 'max_turns', stopReason: 'max_turns' }, 'stopped'],
    ['已失联', { status: 'lost', stopReason: 'host_restart' }, 'stopped']
  ] as const)('%s → %s', (_title, overrides, face) => {
    expect(subagentFaceState(state(overrides))).toBe(face)
  })
})

describe('脸谱机身色板', () => {
  it('八种身份色都有机身底色、浅底档的眼睛色与最淡对话块底色', () => {
    for (const color of AGENT_COLORS) {
      expect(SUBAGENT_FACE_TILE[color], color).toMatch(/^bg-/)
      expect(SUBAGENT_FACE_INK[color], color).toMatch(/^bg-/)
      expect(SUBAGENT_TURN_SURFACE[color], color).toMatch(/^bg-/)
    }
  })
})

describe('状态与类型文案', () => {
  it('类型名：技能 fork 显示成「技能 <技能名>」', () => {
    expect(isSkillForkType('skill:review')).toBe(true)
    expect(subagentTypeLabel('skill:review')).toBe('技能 review')
    expect(subagentTypeLabel('explore')).toBe('explore')
  })

  it('一行状态：运行中给轮次与当前工具（实时镜像优先），等待裁决点明在等什么，结束给原因与用时', () => {
    const running = state({ status: 'running' })
    expect(subagentStatusText(running, { turn: 2, tool: { name: 'grep', summary: 'grep(a)' } }, 0)).toBe('第 3 轮 · 正在执行 grep')
    expect(subagentStatusText(running, undefined, 0)).toBe('第 1 轮')
    expect(subagentStatusText(state({ status: 'running', waitingFor: 'approval' }), undefined, 0)).toBe('等待你审批')
    expect(subagentStatusText(state({ status: 'completed', startedAt: 0, endedAt: 5000 }), undefined, 9000)).toBe('已完成 · 用时 5 秒')
    expect(subagentStatusText(state({ status: 'completed', startedAt: 0, endedAt: 15_990 }), undefined, 20_000, 2)).toBe('已完成 · 用时 15.99 秒')
    expect(subagentStatusText(state({ status: 'failed', startedAt: 0, endedAt: 5000, activations: 2 }), undefined, 9000)).toBe('失败 · 用时 5 秒 · 2 次激活')
    expect(subagentStatusText(state({ status: 'queued' }), undefined, 0)).toBe('排队中，等执行闸门')
  })
})
