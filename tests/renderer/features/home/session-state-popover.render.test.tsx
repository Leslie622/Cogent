/**
 * 会话状态浮窗（子会话座）：子智能体与待办两组、运行中优先的排序、停止钮与来源。
 * 数据直接来自活动会话桶；浮窗经 portal 渲染，查询走 screen。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_WORKSPACE, useWorkspaceStore } from '@/stores/workspace'
import { useProjectStore } from '@/stores/project'
import { useEngineStore } from '@/stores/engine'
import { bindEngineEvents, emptyBucket, useChatStore } from '@/stores/chat'
import { SessionStatePopover } from '@/features/home/SessionStatePopover'
import type { EngineEvent, SubagentState, TodoItem } from '@/env.d'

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
  useEngineStore.setState({ loaded: true, engineError: null })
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

describe('会话状态浮窗后台 Shell 同步', () => {
  const sampleJob = {
    sessionId: SESSION,
    jobId: 'j1',
    status: 'running' as const,
    commandSummary: 'marker',
    cwd: 'C:/ws',
    startedAt: 1,
    totalBytes: 0,
    truncated: false
  }

  it('仅有 Shell 作业时可打开并按 ID 停止，旧列表晚到不覆盖新事件，断连清理运行态，终态最多留 20 条', async () => {
    let emit: ((event: EngineEvent) => void) | undefined
    let resolveStaleList: ((value: unknown) => void) | undefined
    const req = vi.fn((method: string) => {
      if (method === 'shell.list') {
        return new Promise((resolve) => { resolveStaleList = resolve })
      }
      return Promise.resolve({ job: { ...sampleJob, status: 'stopped' } })
    })
    vi.stubGlobal('cogent', {
      engineRequest: req,
      onEngineEvent: (cb: (event: EngineEvent) => void) => {
        emit = cb
        return () => {}
      }
    })
    useChatStore.setState({ activeSessionId: SESSION, bySession: { [SESSION]: emptyBucket() } })
    const off = bindEngineEvents()
    try {
      render(<SessionStatePopover />)
      act(() => emit?.({ method: 'shell.updated', params: { sessionId: SESSION, job: sampleJob } }))
      expect(screen.getByRole('button', { name: '会话状态' })).toBeTruthy()

      // 旧的空 shell.list 晚于 shell.updated 返回时，不应抹掉运行中的作业
      await act(async () => {
        resolveStaleList?.({ jobs: [] })
        await Promise.resolve()
      })
      expect(screen.queryByRole('button', { name: '会话状态' })).not.toBeNull()
      expect(useChatStore.getState().bySession[SESSION]?.shellJobs).toHaveLength(1)

      fireEvent.click(screen.getByRole('button', { name: '会话状态' }))
      fireEvent.click(screen.getByRole('button', { name: '停止 marker' }))
      expect(req).toHaveBeenCalledWith('shell.stop', { sessionId: SESSION, jobId: 'j1' })

      // Host 断连后不应继续展示运行中的纯内存作业，且断连前在途的旧 shell.list 晚到也不能恢复它
      act(() => emit?.({ method: 'host.disconnected', params: { message: 'gone' } }))
      expect(useChatStore.getState().bySession[SESSION]?.shellJobs ?? []).toHaveLength(0)

      let resolvePreDisconnectList: ((value: unknown) => void) | undefined
      req.mockImplementationOnce(() => new Promise((resolve) => { resolvePreDisconnectList = resolve }))
      act(() => { useEngineStore.setState({ loaded: true, engineError: null }) })
      act(() => { useChatStore.setState({ activeSessionId: 'other' }) })
      act(() => { useChatStore.setState({ activeSessionId: SESSION }) })
      expect(resolvePreDisconnectList).toBeDefined()
      act(() => emit?.({ method: 'host.disconnected', params: { message: 'gone again' } }))
      await act(async () => {
        resolvePreDisconnectList?.({ jobs: [sampleJob] })
        await Promise.resolve()
      })
      expect(useChatStore.getState().bySession[SESSION]?.shellJobs ?? []).toHaveLength(0)

      // 连续推送 27 条终态记录后，前端最多保留 20 条
      for (let i = 0; i < 27; i++) {
        act(() => emit?.({
          method: 'shell.updated',
          params: { sessionId: SESSION, job: { ...sampleJob, jobId: `j-${i}`, status: 'exited', endedAt: i + 1 } }
        }))
      }
      expect(useChatStore.getState().bySession[SESSION]?.shellJobs).toHaveLength(20)
    } finally {
      off()
    }
  })

  it('停止按钮防双击、仅成功回执可更新且不覆盖更新事件、失败显式报错，清理异常与失联状态分离展示', async () => {
    // 1. 防双击：在途 shell.stop 期间重复点击只发一次 RPC，并显示停止中。
    let resolveStop!: (value: unknown) => void
    const req1 = vi.fn((method: string) =>
      method === 'shell.list'
        ? Promise.resolve({ jobs: [sampleJob] })
        : new Promise((resolve) => { resolveStop = resolve })
    )
    vi.stubGlobal('cogent', { engineRequest: req1, onEngineEvent: () => () => {} })
    useChatStore.setState({ activeSessionId: SESSION, bySession: { [SESSION]: emptyBucket() } })
    const { unmount } = render(<SessionStatePopover />)
    fireEvent.click(await screen.findByRole('button', { name: '会话状态' }))
    const stopBtn = await screen.findByRole('button', { name: '停止 marker' })
    fireEvent.click(stopBtn)
    fireEvent.click(stopBtn)
    expect(req1.mock.calls.filter(([m]) => m === 'shell.stop')).toHaveLength(1)
    expect(screen.getByText('停止中 1')).toBeTruthy()
    // 仅收到 shell.stop 成功回执（无 shell.updated 事件）也能更新状态到 stopped。
    await act(async () => {
      resolveStop({ job: { ...sampleJob, status: 'stopped' } })
      await Promise.resolve()
    })
    expect(useChatStore.getState().bySession[SESSION]?.shellJobs?.[0]?.status).toBe('stopped')
    unmount()

    // 2. shell.stop 拒绝时渲染可见报错。
    const req2 = vi.fn((method: string) =>
      method === 'shell.list'
        ? Promise.resolve({ jobs: [sampleJob] })
        : Promise.reject(new Error('stop RPC unavailable'))
    )
    vi.stubGlobal('cogent', { engineRequest: req2, onEngineEvent: () => () => {} })
    useChatStore.setState({ activeSessionId: SESSION, bySession: { [SESSION]: emptyBucket() } })
    const view2 = render(<SessionStatePopover />)
    fireEvent.click(await screen.findByRole('button', { name: '会话状态' }))
    const stopBtn2 = await screen.findByRole('button', { name: '停止 marker' })
    await act(async () => {
      fireEvent.click(stopBtn2)
      await Promise.resolve()
    })
    expect(screen.getByText(/停止失败：stop RPC unavailable/)).toBeTruthy()
    view2.unmount()

    // 3. cleanup_failed 不计为运行中；controlLost 时显示清理失联并隐藏重试按钮。
    const req3 = vi.fn((method: string) =>
      method === 'shell.list'
        ? Promise.resolve({
            jobs: [
              { ...sampleJob, jobId: 'cf-retry', commandSummary: 'retryable', status: 'cleanup_failed' as const },
              { ...sampleJob, jobId: 'cf-lost', commandSummary: 'lost-job', status: 'cleanup_failed' as const, controlLost: true, cleanupError: '监督进程已失联' }
            ]
          })
        : Promise.resolve({})
    )
    vi.stubGlobal('cogent', { engineRequest: req3, onEngineEvent: () => () => {} })
    useChatStore.setState({ activeSessionId: SESSION, bySession: { [SESSION]: emptyBucket() } })
    const view3 = render(<SessionStatePopover />)
    fireEvent.click(await screen.findByRole('button', { name: '会话状态' }))
    expect(await screen.findByText('清理异常 2')).toBeTruthy()
    expect(screen.queryByText(/运行中/)).toBeNull()
    expect(screen.getByRole('button', { name: '停止 retryable' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '停止 lost-job' })).toBeNull()
    expect(screen.getByText(/清理失联/)).toBeTruthy()
    view3.unmount()
  })

  it('项目换根事件清空归属会话的旧 Shell 作业并拒绝过时列表，仅重命名时保留', async () => {
    let emit: ((event: EngineEvent) => void) | undefined
    let resolveStaleList: ((value: unknown) => void) | undefined
    const req = vi.fn((method: string) => {
      if (method === 'shell.list') {
        return new Promise((resolve) => { resolveStaleList = resolve })
      }
      return Promise.resolve({})
    })
    vi.stubGlobal('cogent', {
      engineRequest: req,
      onEngineEvent: (cb: (event: EngineEvent) => void) => {
        emit = cb
        return () => {}
      }
    })
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'Demo', cwds: ['C:/root-a'], createdAt: 1 }] })
    useChatStore.setState({
      activeSessionId: SESSION,
      sessions: [{ id: SESSION, title: 's', projectId: 'p1', createdAt: 1, updatedAt: 1, permissionMode: 'auto' } as never],
      bySession: { [SESSION]: { ...emptyBucket(), shellJobs: [{ ...sampleJob, status: 'exited', endedAt: 10 }] } }
    })
    const off = bindEngineEvents()
    try {
      render(<SessionStatePopover />)
      // 仅重命名（cwds 不变）保留现有作业。
      act(() => emit?.({
        method: 'project.changed',
        params: { projectId: 'p1', summary: { id: 'p1', name: 'Demo Renamed', cwds: ['C:/root-a'], createdAt: 1 } }
      }))
      expect(useChatStore.getState().bySession[SESSION]?.shellJobs).toHaveLength(1)

      // 更换根目录清空旧作业，且换根前已发出的旧 shell.list 晚到也不能恢复旧记录。
      act(() => emit?.({
        method: 'project.changed',
        params: { projectId: 'p1', summary: { id: 'p1', name: 'Demo Renamed', cwds: ['C:/root-b'], createdAt: 1 } }
      }))
      expect(useChatStore.getState().bySession[SESSION]?.shellJobs).toEqual([])
      await act(async () => {
        resolveStaleList?.({ jobs: [{ ...sampleJob, status: 'exited', endedAt: 10 }] })
        await Promise.resolve()
      })
      expect(useChatStore.getState().bySession[SESSION]?.shellJobs).toEqual([])
    } finally {
      off()
    }
  })

  it('停止回执与事件乱序：旧列表不回退运行中、中间 stopping 不挡终态回执、较新终态事件胜过旧回执', async () => {
    const runScenario = async (opts: { holdList: boolean; midEvent?: 'stopping' | 'failed'; expected: 'stopped' | 'failed' }) => {
      let emit: ((event: EngineEvent) => void) | undefined
      let releaseList!: (value: unknown) => void
      let finishStop!: (value: unknown) => void
      let lists = 0
      const req = vi.fn((method: string) => {
        if (method === 'shell.list') {
          lists++
          if (lists === 2 && opts.holdList) return new Promise((resolve) => { releaseList = resolve })
          return Promise.resolve({ jobs: [{ ...sampleJob, status: lists > 2 ? 'stopped' : 'running' }] })
        }
        return new Promise((resolve) => { finishStop = resolve })
      })
      vi.stubGlobal('cogent', {
        engineRequest: req,
        onEngineEvent: (cb: (event: EngineEvent) => void) => {
          emit = cb
          return () => {}
        }
      })
      useChatStore.setState({ activeSessionId: SESSION, bySession: { [SESSION]: emptyBucket() } })
      const off = bindEngineEvents()
      const view = render(<SessionStatePopover />)
      try {
        fireEvent.click(await screen.findByRole('button', { name: '会话状态' }))
        const stopBtn = await screen.findByRole('button', { name: '停止 marker' })
        await waitFor(() => expect(lists).toBe(2))
        fireEvent.click(stopBtn)
        if (opts.midEvent !== undefined) {
          act(() => emit?.({ method: 'shell.updated', params: { sessionId: SESSION, job: { ...sampleJob, status: opts.midEvent! } } }))
        }
        await act(async () => {
          finishStop({ job: { ...sampleJob, status: 'stopped' } })
          await Promise.resolve()
        })
        if (opts.holdList) {
          await act(async () => {
            releaseList({ jobs: [{ ...sampleJob, status: 'running' }] })
            await Promise.resolve()
          })
        }
        expect(useChatStore.getState().bySession[SESSION]?.shellJobs?.[0]?.status).toBe(opts.expected)
      } finally {
        view.unmount()
        off()
      }
    }

    await runScenario({ holdList: true, expected: 'stopped' })
    await runScenario({ holdList: false, midEvent: 'stopping', expected: 'stopped' })
    await runScenario({ holdList: false, midEvent: 'failed', expected: 'failed' })
  })
})
