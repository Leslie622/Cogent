/**
 * M2 后台 Shell 只读日志页与浮窗跳转回归：
 * 覆盖打开即读、慢请求不重叠、隐藏/切页暂停轮询、终态补读、offset 翻页、
 * 截断/清理提示、本地预览地址按钮、断连代次隔离与浮窗点击打开日志页。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_WORKSPACE, useWorkspaceStore } from '@/stores/workspace'
import { bindEngineEvents, emptyBucket, useChatStore } from '@/stores/chat'
import { useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'
import { ShellLogTab } from '@/features/workspace/ShellLogTab'
import { SessionStatePopover } from '@/features/home/SessionStatePopover'
import type { ShellJobSummary, ShellOutputResult } from '@/env.d'

const SESSION = 's-m2'
const JOB: ShellJobSummary = {
  sessionId: SESSION,
  jobId: 'job-1',
  status: 'running',
  commandSummary: 'npm run dev',
  cwd: 'C:/ws',
  startedAt: Date.now() - 2_000,
  totalBytes: 120,
  truncated: false,
  logBytes: 120,
  logAvailable: true
}

function makeTab() {
  return {
    id: 'tab-1',
    scopeId: SESSION,
    title: 'npm run dev',
    createdAt: 1,
    kind: 'shell' as const,
    sessionId: SESSION,
    jobId: 'job-1'
  }
}

beforeEach(() => {
  useEngineStore.setState({ loaded: true, engineError: null })
  useProjectStore.setState({ projects: [{ id: 'p-m2', name: 'p', cwds: ['C:/ws'] } as never] })
  useWorkspaceStore.setState({
    activeScopeId: SESSION,
    scopes: { [SESSION]: { ...EMPTY_WORKSPACE, tabs: [], activeId: null, collapsed: true } },
    recent: []
  })
  useChatStore.setState({
    activeSessionId: SESSION,
    sessions: [{ id: SESSION, projectId: 'p-m2' } as never],
    bySession: { [SESSION]: { ...emptyBucket(), historyLoaded: true, shellJobs: [JOB] } }
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
})

describe('ShellLogTab (M2)', () => {
  it('polls 1s after previous request finishes without overlapping, stops when hidden, and refetches once on terminal', async () => {
    vi.useFakeTimers()
    let resolveFirst!: (v: { output: ShellOutputResult }) => void
    const req = vi.fn(() => {
      if (req.mock.calls.length === 1) {
        return new Promise<{ output: ShellOutputResult }>((r) => { resolveFirst = r })
      }
      return Promise.resolve({
        output: {
          jobId: 'job-1',
          status: 'running',
          text: 'line-next\n',
          totalBytes: 20,
          truncated: false,
          source: 'memory',
          logBytes: 20,
          logAvailable: true,
          previewUrls: ['http://127.0.0.1:5173']
        }
      })
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: () => () => {} })

    const { rerender } = render(<ShellLogTab tab={makeTab()} active={true} />)
    expect(req).toHaveBeenCalledTimes(1)

    // 慢请求在途期间推进 3 秒也不应发出重叠请求。
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(req).toHaveBeenCalledTimes(1)

    // 首次返回后 1 秒才发第二次请求。
    await act(async () => {
      resolveFirst({
        output: {
          jobId: 'job-1',
          status: 'running',
          text: 'line-1\n',
          totalBytes: 7,
          truncated: false,
          source: 'memory',
          logBytes: 7,
          logAvailable: true
        }
      })
      await Promise.resolve()
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(900) })
    expect(req).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    expect(req).toHaveBeenCalledTimes(2)

    // 点击候选预览地址走工作区浏览器入口。
    const previewBtn = screen.getByRole('button', { name: 'http://127.0.0.1:5173' })
    fireEvent.click(previewBtn)
    expect(useWorkspaceStore.getState().scopes[SESSION].tabs.some((t) => t.kind === 'browser' && t.url === 'http://127.0.0.1:5173')).toBe(true)

    // 隐藏页面后停止轮询。
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(req).toHaveBeenCalledTimes(2)

    // 切回可见且作业变为终态时补读一次后停止。
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      useChatStore.setState((s) => ({
        bySession: {
          ...s.bySession,
          [SESSION]: { ...s.bySession[SESSION]!, shellJobs: [{ ...JOB, status: 'exited', exitCode: 0, endedAt: Date.now() }] }
        }
      }))
    })
    rerender(<ShellLogTab tab={makeTab()} active={true} />)
    await act(async () => { await Promise.resolve() })
    const afterTerminal = req.mock.calls.length
    expect(afterTerminal).toBeGreaterThanOrEqual(3)
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(req).toHaveBeenCalledTimes(afterTerminal)
  })

  it('supports offset paging, shows truncation/cleaned warnings, and discards stale responses after generation bump', async () => {
    let resolveStale: ((v: { output: ShellOutputResult }) => void) | undefined
    const req = vi.fn((_m: string, params: { offset?: number }) => {
      if (params.offset === 0) {
        return Promise.resolve({
          output: {
            jobId: 'job-1',
            status: 'exited',
            text: 'PAGE-1',
            totalBytes: 100,
            truncated: true,
            source: 'file',
            offset: 0,
            nextOffset: 6,
            logBytes: 12,
            logTruncated: true,
            logAvailable: true
          }
        })
      }
      if (params.offset === 6) {
        return Promise.resolve({
          output: {
            jobId: 'job-1',
            status: 'exited',
            text: 'PAGE-2',
            totalBytes: 100,
            truncated: false,
            source: 'file',
            offset: 6,
            nextOffset: 12,
            logBytes: 12,
            logAvailable: true
          }
        })
      }
      if (resolveStale === undefined) {
        return new Promise<{ output: ShellOutputResult }>((r) => { resolveStale = r })
      }
      return new Promise<{ output: ShellOutputResult }>(() => {})
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: () => () => {} })

    render(<ShellLogTab tab={makeTab()} active={true} />)
    // 连接代次变化前在途的旧响应应被丢弃。
    act(() => {
      useChatStore.setState((s) => ({
        bySession: {
          ...s.bySession,
          [SESSION]: { ...s.bySession[SESSION]!, shellConnectionGen: 1 }
        }
      }))
    })
    await act(async () => {
      resolveStale?.({
        output: {
          jobId: 'job-1',
          status: 'exited',
          text: 'STALE-RESPONSE',
          totalBytes: 10,
          truncated: false,
          source: 'memory'
        }
      })
      await Promise.resolve()
    })
    expect(screen.queryByText('STALE-RESPONSE')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '从头翻阅' }))
    expect(await screen.findByText('PAGE-1')).toBeTruthy()
    expect(screen.getByText(/16 MiB 上限/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(await screen.findByText('PAGE-2')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '上一页' }))
    expect(await screen.findByText('PAGE-1')).toBeTruthy()
  })

  it('opens read-only log tab from SessionStatePopover and renders lost jobs as read-only non-running', async () => {
    const lostJob: ShellJobSummary = {
      ...JOB,
      jobId: 'job-lost',
      commandSummary: 'old-server',
      status: 'lost',
      logAvailable: false,
      logError: '日志已清理'
    }
    const req = vi.fn((method: string) =>
      method === 'shell.list' ? Promise.resolve({ jobs: [lostJob] }) : Promise.resolve({})
    )
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: () => () => {} })
    render(<SessionStatePopover />)
    fireEvent.click(await screen.findByRole('button', { name: '会话状态' }))
    expect(await screen.findByText(/已失联/)).toBeTruthy()
    expect(screen.getByText(/日志已清理/)).toBeTruthy()
    expect(screen.queryByText(/运行中/)).toBeNull()
    expect(screen.queryByRole('button', { name: '停止 old-server' })).toBeNull()

    fireEvent.click(screen.getByText('old-server'))
    await waitFor(() => {
      const tabs = useWorkspaceStore.getState().scopes[SESSION].tabs
      expect(tabs.some((t) => t.kind === 'shell' && t.jobId === 'job-lost')).toBe(true)
    })
  })

  it('removes revoked shell jobs, open tabs, and recent entries on rewind and non-initiator session.rewound (G9)', async () => {
    const tab = makeTab()
    useWorkspaceStore.setState({
      activeScopeId: SESSION,
      scopes: { [SESSION]: { ...EMPTY_WORKSPACE, tabs: [tab], activeId: tab.id, collapsed: false } },
      recent: [tab]
    })
    let emit!: (e: unknown) => void
    let rewound = false
    const req = vi.fn((method: string) => {
      if (method === 'session.rewind') {
        rewound = true
        emit({ method: 'session.rewound', params: { sessionId: SESSION } })
        return Promise.resolve({ messages: [], subagents: [], runtime: { running: false }, restore: { text: '' } })
      }
      if (method === 'shell.list') return Promise.resolve({ jobs: rewound ? [] : [JOB] })
      if (rewound) return Promise.reject(new Error('未找到作业或无权访问'))
      return Promise.resolve({
        output: {
          jobId: 'job-1',
          status: 'failed',
          text: 'OLD_LOG_TEXT',
          totalBytes: 12,
          truncated: false,
          source: 'memory',
          logBytes: 12,
          logAvailable: true
        }
      })
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: (cb: (e: unknown) => void) => { emit = cb; return () => {} } })
    const off = bindEngineEvents()
    try {
      function Workspace() {
        const tabs = useWorkspaceStore((s) => s.scopes[SESSION].tabs)
        return <>{tabs.map((t) => t.kind === 'shell' ? <ShellLogTab key={t.id} tab={t} active={true} /> : null)}</>
      }
      render(<Workspace />)
      await screen.findByText('OLD_LOG_TEXT')
      await act(async () => { await useChatStore.getState().rewind(SESSION, 'entry-1') })
      expect(useWorkspaceStore.getState().scopes[SESSION].tabs).toHaveLength(0)
      expect(useWorkspaceStore.getState().recent).toHaveLength(0)
      expect(useChatStore.getState().bySession[SESSION]!.shellJobs).toEqual([])
      expect(screen.queryByText('OLD_LOG_TEXT')).toBeNull()

      // 非发起方收到 session.rewound 时同样清空作业列表并递增代次。
      const genBefore = useChatStore.getState().bySession[SESSION]!.shellConnectionGen ?? 0
      useChatStore.setState((s) => ({
        bySession: { ...s.bySession, [SESSION]: { ...s.bySession[SESSION]!, shellJobs: [JOB] } }
      }))
      act(() => { emit({ method: 'session.rewound', params: { sessionId: SESSION } }) })
      expect(useChatStore.getState().bySession[SESSION]!.shellJobs).toEqual([])
      expect(useChatStore.getState().bySession[SESSION]!.shellConnectionGen).toBe(genBefore + 1)
    } finally {
      off()
    }
  })

  it('issues one non-overlapping final fetch on terminal event and pauses reads while disconnected (G10/G11/G13)', async () => {
    let emit!: (e: unknown) => void
    let finishSecond!: () => void
    let live = 0
    let peak = 0
    let reads = 0
    let online = true
    const req = vi.fn((method: string) => {
      if (method === 'shell.output') {
        reads++
        if (!online) return Promise.reject(new Error('host closed'))
        if (reads === 1) {
          return Promise.resolve({
            output: { jobId: 'job-1', status: 'running', text: 'INITIAL', totalBytes: 7, truncated: false, source: 'memory', logBytes: 7, logAvailable: true }
          })
        }
        if (reads === 2) {
          live++
          peak = Math.max(peak, live)
          return new Promise((r) => {
            finishSecond = () => {
              live--
              r({ output: { jobId: 'job-1', status: 'failed', text: 'EXIT_7', totalBytes: 6, truncated: false, source: 'memory', logBytes: 6, logAvailable: true } })
            }
          })
        }
        return Promise.resolve({
          output: { jobId: 'job-1', status: 'failed', text: 'RESTORED', totalBytes: 8, truncated: false, source: 'memory', logBytes: 8, logAvailable: true }
        })
      }
      if (method === 'shell.list') return Promise.resolve({ jobs: [{ ...JOB, status: online && reads >= 2 ? 'failed' : 'running' }] })
      if (method === 'session.messages') return Promise.resolve({ messages: [], runtime: { running: false } })
      return Promise.resolve([])
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: (cb: (e: unknown) => void) => { emit = cb; return () => {} } })
    const off = bindEngineEvents()
    try {
      render(<ShellLogTab tab={makeTab()} active={true} />)
      await screen.findByText('INITIAL')
      act(() => { emit({ method: 'shell.updated', params: { sessionId: SESSION, job: { ...JOB, status: 'failed', endedAt: Date.now() } } }) })
      expect(reads).toBe(2)
      expect(peak).toBe(1)
      await act(async () => {
        finishSecond()
        await Promise.resolve()
      })
      await screen.findByText('EXIT_7')
      // G13: 终态回包隐藏停止按钮。
      expect(screen.queryByRole('button', { name: '停止作业' })).toBeNull()

      // G11: 断连期间停读，恢复后自动补拉。
      online = false
      act(() => { emit({ method: 'host.disconnected', params: { message: 'connection lost' } }) })
      expect(reads).toBe(2)
      online = true
      await act(async () => {
        useEngineStore.setState({ loaded: true, engineError: null })
        await useChatStore.getState().selectSession(SESSION)
      })
      await screen.findByText('RESTORED')
    } finally {
      off()
    }
  })

  it('syncs terminal status from output when store is stale and hides stop button (G13)', async () => {
    const req = vi.fn(() => Promise.resolve({
      output: { jobId: 'job-1', status: 'failed', text: 'FINAL_FAILURE', totalBytes: 13, truncated: false, source: 'memory', logBytes: 13, logAvailable: true }
    }))
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: () => () => {} })
    render(<ShellLogTab tab={makeTab()} active={true} />)
    await screen.findByText('FINAL_FAILURE')
    expect(screen.queryByRole('button', { name: '停止作业' })).toBeNull()
    expect(useChatStore.getState().bySession[SESSION]!.shellJobs?.[0]?.status).toBe('failed')
  })

  it('refreshes SessionStatePopover shell list after session hydration and keeps Stop keyboard-independent (G12/G14)', async () => {
    let releaseMessages!: () => void
    useChatStore.setState({ bySession: {}, activeSessionId: null })
    const req = vi.fn((method: string) => {
      if (method === 'session.messages') {
        return new Promise((r) => { releaseMessages = () => r({ messages: [], runtime: { running: false } }) })
      }
      if (method === 'shell.list') return Promise.resolve({ jobs: [{ ...JOB, commandSummary: 'build-marker', status: 'running' }] })
      if (method === 'shell.stop') return Promise.resolve({ job: { ...JOB, commandSummary: 'build-marker', status: 'stopped' } })
      return Promise.resolve([])
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: () => () => {} })
    render(<SessionStatePopover />)

    let hydrated!: Promise<void>
    act(() => { hydrated = useChatStore.getState().selectSession(SESSION) })
    await act(async () => { releaseMessages(); await hydrated })

    const trigger = await screen.findByRole('button', { name: '会话状态' })
    fireEvent.click(trigger)
    const stopBtn = await screen.findByRole('button', { name: '停止 build-marker' })
    stopBtn.focus()
    const allowed = fireEvent.keyDown(stopBtn, { key: 'Enter', code: 'Enter' })
    expect(allowed).toBe(true)
    fireEvent.click(stopBtn)
    await waitFor(() => {
      expect(req.mock.calls.filter((c) => c[0] === 'shell.stop')).toHaveLength(1)
    })
    expect(useWorkspaceStore.getState().scopes[SESSION].tabs).toHaveLength(0)
  })

  it('auto-scrolls to bottom while following and preserves scrollTop when paused (E1)', async () => {
    let reads = 0
    const req = vi.fn(() => {
      reads++
      return Promise.resolve({
        output: {
          jobId: 'job-1',
          status: 'running',
          text: `LINE_${reads}`,
          totalBytes: 10,
          truncated: false,
          source: 'memory',
          logBytes: 10,
          logAvailable: true
        }
      })
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: () => () => {} })
    const { container } = render(<ShellLogTab tab={makeTab()} active={true} />)
    await screen.findByText('LINE_1')
    const viewport = container.querySelector('pre')?.parentElement as HTMLDivElement
    expect(viewport).toBeTruthy()
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 })
    viewport.scrollTop = 0

    fireEvent.click(screen.getByRole('button', { name: '刷新日志' }))
    await screen.findByText('LINE_2')
    expect(viewport.scrollTop).toBe(1200)

    // 切换翻阅历史（暂停跟随）后刷新，不得强制拉回底部。
    fireEvent.click(screen.getByRole('button', { name: '从头翻阅' }))
    viewport.scrollTop = 200
    fireEvent.click(screen.getByRole('button', { name: '刷新日志' }))
    await screen.findByText('LINE_4')
    expect(viewport.scrollTop).toBe(200)
  })

  it.each(['remote-rewind', 'root-change', 'local-rewind'] as const)('clears withdrawn shell tabs and recent entries on %s (H6)', async (kind) => {
    const tab = makeTab()
    const retained = { kind: 'start' as const, id: 'start-1', scopeId: SESSION, createdAt: 0, title: 'other' }
    const recent = { ...tab, id: 'earlier', jobId: 'job-2', title: 'OLD_TITLE' }
    useWorkspaceStore.setState({
      activeScopeId: SESSION,
      recent: [recent],
      scopes: { [SESSION]: { ...EMPTY_WORKSPACE, tabs: [tab, retained], activeId: tab.id, collapsed: false } }
    })
    let emit!: (e: unknown) => void
    let revoked = false
    const req = vi.fn((method: string) => {
      if (method === 'session.rewind') {
        emit({ method: 'session.rewound', params: { sessionId: SESSION } })
        return Promise.resolve({ messages: [], runtime: { running: false }, restore: { text: 'old' } })
      }
      if (method === 'shell.list') return Promise.resolve({ jobs: revoked ? [] : [{ ...JOB, status: 'failed' }] })
      if (method === 'session.messages') return Promise.resolve({ messages: [], runtime: { running: false } })
      if (method === 'shell.output') {
        if (revoked) return Promise.reject(new Error('未找到作业或无权访问'))
        return Promise.resolve({
          output: { jobId: 'job-1', status: 'failed', text: 'LOG_SAMPLE', totalBytes: 10, truncated: false, source: 'memory', logBytes: 10, logAvailable: true }
        })
      }
      return Promise.resolve([])
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: (cb: (e: unknown) => void) => { emit = cb; return () => {} } })
    const off = bindEngineEvents()
    try {
      function Workspace() {
        const tabs = useWorkspaceStore((s) => s.scopes[SESSION].tabs)
        return <>{tabs.map((t) => t.kind === 'shell' ? <ShellLogTab key={t.id} tab={t} active={true} /> : null)}<SessionStatePopover /></>
      }
      render(<Workspace />)
      await screen.findByText('LOG_SAMPLE')
      revoked = true
      await act(async () => {
        if (kind === 'local-rewind') await useChatStore.getState().rewind(SESSION, 'entry-1')
        if (kind === 'remote-rewind') emit({ method: 'session.rewound', params: { sessionId: SESSION } })
        if (kind === 'root-change') emit({ method: 'project.changed', params: { projectId: 'p-m2', summary: { id: 'p-m2', name: 'p', cwds: ['C:/new'] } } })
      })
      const ws = useWorkspaceStore.getState()
      expect(ws.scopes[SESSION].tabs.map((t) => t.kind)).toEqual(['start'])
      expect(ws.recent).toEqual([])
      expect(useChatStore.getState().bySession[SESSION]!.shellJobs).toEqual([])
      expect(screen.queryByText('LOG_SAMPLE')).toBeNull()
      expect(screen.queryByText('未找到作业或无权访问')).toBeNull()
    } finally {
      off()
    }
  })

  it('ignores stale rewind shell.list arriving after root change (H7)', async () => {
    let emit!: (e: unknown) => void
    let releaseList!: (v: unknown) => void
    let markStarted!: () => void
    const listStarted = new Promise<void>((r) => { markStarted = r })
    const req = vi.fn((method: string) => {
      if (method === 'session.rewind') return Promise.resolve({ messages: [], runtime: { running: false }, restore: { text: 'xyz' } })
      if (method === 'shell.list') {
        markStarted()
        return new Promise((r) => { releaseList = r })
      }
      return Promise.resolve([])
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: (cb: (e: unknown) => void) => { emit = cb; return () => {} } })
    const off = bindEngineEvents()
    try {
      const work = useChatStore.getState().rewind(SESSION, 'entry-1')
      await listStarted
      act(() => { emit({ method: 'project.changed', params: { projectId: 'p-m2', summary: { id: 'p-m2', name: 'p', cwds: ['C:/new'] } } }) })
      expect(useChatStore.getState().bySession[SESSION]!.shellJobs).toEqual([])
      releaseList({ jobs: [{ ...JOB, status: 'failed' }] })
      await work
      expect(useChatStore.getState().bySession[SESSION]!.shellJobs).toEqual([])
    } finally {
      off()
    }
  })

  it('keeps terminal output status authoritative over earlier shell.list arriving late (H8)', async () => {
    let releaseList!: (v: unknown) => void
    const req = vi.fn((method: string) => {
      if (method === 'shell.output') {
        return Promise.resolve({
          output: { jobId: 'job-1', status: 'failed', text: 'DONE', totalBytes: 4, truncated: false, source: 'memory', logBytes: 4, logAvailable: true }
        })
      }
      if (method === 'shell.list') return new Promise((r) => { releaseList = r })
      return Promise.resolve([])
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: () => () => {} })
    render(<><SessionStatePopover /><ShellLogTab tab={makeTab()} active={true} /></>)
    await screen.findByText('DONE')
    expect(useChatStore.getState().bySession[SESSION]!.shellJobs?.[0]?.status).toBe('failed')
    await act(async () => {
      releaseList({ jobs: [JOB] })
      await Promise.resolve()
    })
    expect(useChatStore.getState().bySession[SESSION]!.shellJobs?.[0]?.status).toBe('failed')
  })

  it('issues only one final read when stop emits terminal event before RPC receipt (H9)', async () => {
    let emit!: (e: unknown) => void
    let outputCount = 0
    let stopReply!: (v: unknown) => void
    let live = 0
    let peak = 0
    const complete: Array<() => void> = []
    const req = vi.fn((method: string) => {
      if (method === 'shell.stop') return new Promise((r) => { stopReply = r })
      outputCount++
      if (outputCount === 1) {
        return Promise.resolve({
          output: { jobId: 'job-1', status: 'running', text: 'HELLO_OLD', totalBytes: 9, truncated: false, source: 'memory', logBytes: 9, logAvailable: true }
        })
      }
      live++
      peak = Math.max(peak, live)
      return new Promise((r) => {
        complete.push(() => {
          live--
          r({ output: { jobId: 'job-1', status: 'stopped', text: 'STOPPED', totalBytes: 7, truncated: false, source: 'memory', logBytes: 7, logAvailable: true } })
        })
      })
    })
    vi.stubGlobal('cogent', { engineRequest: req, onEngineEvent: (cb: (e: unknown) => void) => { emit = cb; return () => {} } })
    const off = bindEngineEvents()
    try {
      render(<ShellLogTab tab={makeTab()} active={true} />)
      await screen.findByText('HELLO_OLD')
      fireEvent.click(screen.getByRole('button', { name: '停止作业' }))
      act(() => { emit({ method: 'shell.updated', params: { sessionId: SESSION, job: { ...JOB, status: 'stopped', endedAt: 10 } } }) })
      await act(async () => {
        stopReply({ job: { ...JOB, status: 'stopped', endedAt: 10 } })
        await Promise.resolve()
      })
      await act(async () => {
        complete.forEach((fn) => fn())
        await Promise.resolve()
      })
      expect(outputCount).toBe(2)
      expect(peak).toBe(1)
    } finally {
      off()
    }
  })
})
