/** 本轮改动列表 UI 组件、store 事件与工作区 diff 标签打开测试。 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileLinkContext } from '@/components/files/FileLink'
import { TurnChangesBar } from '@/features/home/files/TurnChangesBar'
import DiffPreview from '@/features/files/DiffPreview'
import { useChatStore } from '@/stores/chat'
import { emptyBucket } from '@/stores/chat/store'
import { bindEngineEvents } from '@/stores/chat/events'
import { useWorkspaceStore } from '@/stores/workspace'
import type { EngineEvent } from '@/env.d'
import type { TurnChangesSummary, TurnFileDiff } from '@shared/changes'
import type { FileApplicationInfo } from '@shared/file-view-methods'

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn<(message: string) => unknown>() }))
const fileViewsMock = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>()
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/components/ui/sonner', () => ({ showErrorToast: vi.fn() }))

vi.mock('@pierre/diffs/react', () => ({
  Virtualizer: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div data-testid="pierre-virtualizer" className={className}>{children}</div>
  ),
  MultiFileDiff: ({ oldFile, newFile, options }: {
    oldFile: { name: string; contents: string }
    newFile: { name: string; contents: string }
    options: { diffStyle?: string }
  }) => (
    <div data-testid="pierre-multifile-diff" data-diff-style={options.diffStyle}>
      <span>{oldFile.contents}</span>
      <span>{newFile.contents}</span>
    </div>
  )
}))

vi.mock('@/stores/appearance', () => ({
  useIsDarkMode: () => false,
  useAppearanceStore: (selector: (s: { showLineNumbers: boolean; codeWrap: boolean; hoverSlide: boolean }) => unknown) =>
    selector({ showLineNumbers: true, codeWrap: false, hoverSlide: true })
}))

const sampleSummary: TurnChangesSummary = {
  version: 1,
  sessionId: 's1',
  turnId: 't1',
  revision: 1,
  state: 'ready',
  coverage: 'complete',
  totalAdded: 5,
  totalDeleted: 2,
  incompleteCount: 1,
  warnings: [],
  outcome: 'completed',
  items: [
    {
      changeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      path: 'src/app.ts',
      absolutePath: 'C:/ws/src/app.ts',
      kind: 'modified',
      added: 5,
      deleted: 2,
      source: 'tool'
    },
    {
      changeId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      path: 'assets/logo.png',
      absolutePath: 'C:/ws/assets/logo.png',
      kind: 'added',
      added: null,
      deleted: null,
      binary: true,
      source: 'workspace'
    }
  ]
}

describe('TurnChangesBar & DiffPreview', () => {
  let listeners: Array<(event: EngineEvent) => void> = []
  let engineRequestMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    listeners = []
    engineRequestMock = vi.fn()
    fileViewsMock.mockReset()
    vi.stubGlobal('cogent', {
      engineRequest: engineRequestMock,
      fileViewsRequest: fileViewsMock,
      onEngineEvent: (cb: (event: EngineEvent) => void) => {
        listeners.push(cb)
        return () => { listeners = listeners.filter((x) => x !== cb) }
      }
    })
    useWorkspaceStore.getState().reset()
    useChatStore.setState({
      sessions: [],
      activeSessionId: 's1',
      bySession: {
        s1: { ...emptyBucket(), changes: { t1: sampleSummary } }
      }
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('TurnChangesBar 展示净统计、展开文件列表、点击打开右侧 diff 标签', () => {
    render(
      <FileLinkContext.Provider value={{ sessionId: 's1', turnId: 't1', refs: [] }}>
        <TurnChangesBar />
      </FileLinkContext.Provider>
    )

    const trigger = screen.getByRole('button', { name: /2 个文件已更改/ })
    expect(within(trigger).getByText('2 个文件已更改')).toBeInTheDocument()
    expect(within(trigger).getByText('+5')).toBeInTheDocument()
    expect(within(trigger).getByText('-2')).toBeInTheDocument()
    expect(within(trigger).getByText('1 项未统计')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看差异' })).toBeNull()
    expect(screen.getByText('app.ts')).not.toBeVisible()

    // 展开文件条目：文件名主显，目录弱色跟随
    fireEvent.click(trigger)
    expect(screen.getByText('app.ts')).toBeVisible()
    expect(screen.getByText('src/')).toBeVisible()
    expect(screen.getByText('logo.png')).toBeVisible()
    expect(screen.getByText('assets/')).toBeVisible()
    expect(screen.getByText('—')).toBeVisible()
    expect(screen.getByRole('button', { name: /^app\.ts\s*src\/\s*修改/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^logo\.png\s*assets\/\s*新增/ })).toBeInTheDocument()

    // 点击条目在工作区打开 diff 标签并去重
    fireEvent.click(screen.getByRole('button', { name: /^app\.ts\s*src\// }))
    const scope = useWorkspaceStore.getState().scopes.s1
    expect(scope.collapsed).toBe(false)
    expect(scope.tabs).toHaveLength(1)
    expect(scope.tabs[0]).toMatchObject({ kind: 'diff', changeId: 'aaaaaaaaaaaaaaaaaaaaaaaa', path: 'src/app.ts' })

    fireEvent.click(screen.getByRole('button', { name: /^app\.ts\s*src\// }))
    expect(useWorkspaceStore.getState().scopes.s1.tabs).toHaveLength(1)

    // 新增二进制文件无文本差异可看，点击条目直接打开右侧原文件预览标签
    fireEvent.click(screen.getByRole('button', { name: /^logo\.png\s*assets\/\s*新增/ }))
    const updatedScope = useWorkspaceStore.getState().scopes.s1
    expect(updatedScope.tabs).toHaveLength(2)
    expect(updatedScope.tabs[1]).toMatchObject({ kind: 'file', source: { target: 'C:/ws/assets/logo.png' } })
  })

  it('TurnChangesBar 外部文件行展示文件名与弱色父目录', () => {
    const summary: TurnChangesSummary = {
      ...sampleSummary,
      items: [{
        changeId: 'e'.repeat(24),
        path: 'D:/Desktop/你好.txt',
        absolutePath: 'D:/Desktop/你好.txt',
        kind: 'added',
        added: 1,
        deleted: 0,
        source: 'workspace'
      }]
    }
    useChatStore.setState({
      sessions: [],
      activeSessionId: 's1',
      bySession: { s1: { ...emptyBucket(), changes: { t1: summary } } }
    })
    render(
      <FileLinkContext.Provider value={{ sessionId: 's1', turnId: 't1', refs: [] }}>
        <TurnChangesBar />
      </FileLinkContext.Provider>
    )
    fireEvent.click(screen.getByRole('button', { name: /1 个文件已更改/ }))
    expect(screen.getByText('你好.txt')).toBeVisible()
    const dir = screen.getByText('D:/Desktop/')
    expect(dir).toBeVisible()
    expect(dir).toHaveClass('text-xs', 'text-muted-foreground')
  })

  it('TurnChangesBar 文件行提供「打开」拆分钮，菜单复用应用分组与路径动作', async () => {
    const apps: FileApplicationInfo[] = [
      { id: 'file-app:' + '1'.repeat(64), name: '记事本', isDefault: true },
      { id: 'file-app:' + '2'.repeat(64), name: 'ZCode', isDefault: false },
      { id: 'file-app:' + '3'.repeat(64), name: 'ima', isDefault: false },
      { id: 'file-app:' + '4'.repeat(64), name: 'Typora', isDefault: false }
    ]
    let leaseSeq = 0
    fileViewsMock.mockImplementation((method) => {
      if (method === 'fileViews.acquire') return Promise.resolve({ leaseId: `lease-${++leaseSeq}` })
      if (method === 'fileViews.openWithApps') return Promise.resolve({ apps })
      if (method === 'fileViews.release') return Promise.resolve({ ok: true })
      if (method === 'fileViews.action') return Promise.resolve({ canceled: false })
      return Promise.reject(new Error(`unexpected ${method}`))
    })
    const actionParams = (action: string): Record<string, unknown> => {
      const call = fileViewsMock.mock.calls.find(([method, params]) => method === 'fileViews.action' && params?.action === action)
      expect(call).toBeDefined()
      expect(typeof call![1]?.leaseId).toBe('string')
      return call![1]!
    }
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })

    render(
      <FileLinkContext.Provider value={{ sessionId: 's1', turnId: 't1', refs: [] }}>
        <TurnChangesBar />
      </FileLinkContext.Provider>
    )
    fireEvent.click(screen.getByRole('button', { name: /2 个文件已更改/ }))

    fireEvent.click(screen.getByRole('button', { name: '打开原文件 src/app.ts' }))
    const opened = useWorkspaceStore.getState().scopes.s1.tabs.at(-1)
    expect(opened).toMatchObject({ kind: 'file', source: { target: 'C:/ws/src/app.ts' } })

    const trigger = screen.getByRole('button', { name: '更多打开操作 src/app.ts' })
    fireEvent.click(trigger)
    const menu = await screen.findByRole('menu')
    await screen.findByRole('menuitem', { name: '在 记事本 中打开' })
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual([
      '在 记事本 中打开', 'ZCode', 'ima', '更多打开方式', '在资源管理器中打开', '另存为…', '复制绝对路径', '复制相对路径'
    ])
    expect(fileViewsMock.mock.calls.some(([method, params]) => method === 'fileViews.openWithApps' && typeof params?.leaseId === 'string')).toBe(true)

    fireEvent.click(screen.getByRole('menuitem', { name: 'ZCode' }))
    await waitFor(() => expect(actionParams('openWith').appId).toBe('file-app:' + '2'.repeat(64)))

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: '在资源管理器中打开' }))
    await waitFor(() => expect(actionParams('reveal')).toBeDefined())

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: '另存为…' }))
    await waitFor(() => expect(actionParams('save')).toBeDefined())

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: '复制绝对路径' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('C:/ws/src/app.ts'))
    expect(toastSuccess).toHaveBeenCalledWith('已复制路径')

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: '复制相对路径' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('src/app.ts'))
    expect(toastSuccess).toHaveBeenCalledWith('已复制相对路径')
  })

  it('TurnChangesBar 在无净改动且非 partial 时隐藏，partial 或有告警时保留', () => {
    const emptyBase: TurnChangesSummary = {
      ...sampleSummary,
      totalAdded: 0,
      totalDeleted: 0,
      incompleteCount: 0,
      items: [],
      warnings: []
    }

    const renderWith = (turnId: string, summary: TurnChangesSummary) => {
      useChatStore.setState({
        sessions: [],
        activeSessionId: 's1',
        bySession: { s1: { ...emptyBucket(), changes: { [turnId]: summary } } }
      })
      return render(
        <FileLinkContext.Provider value={{ sessionId: 's1', turnId, refs: [] }}>
          <TurnChangesBar />
        </FileLinkContext.Provider>
      )
    }

    const completeView = renderWith('t-complete', { ...emptyBase, turnId: 't-complete', coverage: 'complete' })
    expect(completeView.container).toBeEmptyDOMElement()
    cleanup()

    const toolsOnlyView = renderWith('t-tools', { ...emptyBase, turnId: 't-tools', coverage: 'tools-only' })
    expect(toolsOnlyView.container).toBeEmptyDOMElement()
    cleanup()

    renderWith('t-partial', { ...emptyBase, turnId: 't-partial', coverage: 'partial' })
    expect(screen.getByText('本轮无净文件更改')).toBeInTheDocument()
    expect(screen.getByText('部分统计')).toBeInTheDocument()
    cleanup()

    renderWith('t-warn', { ...emptyBase, turnId: 't-warn', coverage: 'complete', warnings: ['工作区扫描超时或被取消，改动清单可能不完整'] })
    expect(screen.getByText('本轮无净文件更改')).toBeInTheDocument()
    expect(screen.getByText('工作区扫描超时或被取消，改动清单可能不完整')).toBeInTheDocument()
  })

  it('DiffPreview 加载冻结对比并支持统一/双栏切换及二进制降级', async () => {
    const textDiff: TurnFileDiff = {
      sessionId: 's1',
      turnId: 't1',
      revision: 1,
      changeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      path: 'src/app.ts',
      absolutePath: 'C:/ws/src/app.ts',
      kind: 'modified',
      added: 1,
      deleted: 1,
      status: 'text',
      beforeExists: true,
      afterExists: true,
      beforeText: 'const a = 1',
      afterText: 'const a = 2'
    }
    engineRequestMock.mockResolvedValueOnce(textDiff)

    useWorkspaceStore.getState().openDiff({
      sessionId: 's1',
      turnId: 't1',
      changeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      path: 'src/app.ts',
      absolutePath: 'C:/ws/src/app.ts',
      revision: 1
    })
    const tab = useWorkspaceStore.getState().scopes.s1.tabs[0]
    if (tab.kind !== 'diff') throw new Error('expected diff tab')

    render(<DiffPreview tab={tab} active />)
    await waitFor(() => expect(screen.getByTestId('pierre-multifile-diff')).toBeInTheDocument())
    expect(screen.getByTestId('pierre-multifile-diff')).toHaveAttribute('data-diff-style', 'unified')

    // 视图切换两钮之间的悬停滑动：胶囊居首、组容器 relative isolate、两钮都是行，
    // 当前档保留自己的底色类（悬停不改底色，胶囊不停上去）
    const toggle = screen.getByRole('group', { name: '差异视图模式' })
    expect(toggle).toHaveClass('relative', 'isolate')
    expect(toggle.firstElementChild).toHaveClass('hover-slide-pill')
    expect(toggle.querySelectorAll('[data-hover-slide]')).toHaveLength(2)
    expect(screen.getByRole('button', { name: '统一视图' })).toHaveAttribute('data-hover-slide')
    expect(screen.getByRole('button', { name: '统一视图' })).toHaveClass('bg-muted', 'hover:bg-muted')

    fireEvent.click(screen.getByRole('button', { name: '双栏对照' }))
    expect(screen.getByTestId('pierre-multifile-diff')).toHaveAttribute('data-diff-style', 'split')

    fireEvent.click(screen.getByRole('button', { name: /原文件/ }))
    expect(useWorkspaceStore.getState().scopes.s1.tabs.some((t) => t.kind === 'file')).toBe(true)
  })

  it('DiffPreview 非文本超大文件隐藏视图切换并展示紧凑大小比较', async () => {
    const oversizedDiff: TurnFileDiff = {
      sessionId: 's1',
      turnId: 't1',
      revision: 1,
      changeId: 'cccccccccccccccccccccccc',
      path: 'assets/big.bin',
      absolutePath: 'C:/ws/assets/big.bin',
      kind: 'added',
      added: null,
      deleted: null,
      status: 'oversized',
      beforeExists: false,
      afterExists: true,
      afterSize: 22_020_096
    }
    engineRequestMock.mockResolvedValueOnce(oversizedDiff)

    useWorkspaceStore.getState().openDiff({
      sessionId: 's1',
      turnId: 't1',
      changeId: 'cccccccccccccccccccccccc',
      path: 'assets/big.bin',
      absolutePath: 'C:/ws/assets/big.bin',
      revision: 1
    })
    const tab = useWorkspaceStore.getState().scopes.s1.tabs[0]
    if (tab.kind !== 'diff') throw new Error('expected diff tab')

    render(<DiffPreview tab={tab} active />)
    await waitFor(() => expect(screen.getByText('超出单文件大小上限')).toBeInTheDocument())
    expect(screen.queryByRole('group', { name: '差异视图模式' })).toBeNull()
    expect(screen.getByText('不存在')).toBeInTheDocument()
    expect(screen.getByText('21.0 MiB')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开文件预览' }))
    expect(useWorkspaceStore.getState().scopes.s1.tabs.some((t) => t.kind === 'file' && t.source.target === 'C:/ws/assets/big.bin')).toBe(true)
  })

  it('DiffPreview 二进制文件无可用 diff 时提供居中「打开文件预览」按钮', async () => {
    const binaryDiff: TurnFileDiff = {
      sessionId: 's1',
      turnId: 't1',
      revision: 1,
      changeId: 'dddddddddddddddddddddddd',
      path: 'output/report.docx',
      absolutePath: 'C:/ws/output/report.docx',
      kind: 'modified',
      added: null,
      deleted: null,
      status: 'binary',
      beforeExists: true,
      afterExists: true,
      beforeSize: 10_240,
      afterSize: 20_480
    }
    engineRequestMock.mockResolvedValueOnce(binaryDiff)

    useWorkspaceStore.getState().openDiff({
      sessionId: 's1',
      turnId: 't1',
      changeId: 'dddddddddddddddddddddddd',
      path: 'output/report.docx',
      absolutePath: 'C:/ws/output/report.docx',
      revision: 1
    })
    const tab = useWorkspaceStore.getState().scopes.s1.tabs[0]
    if (tab.kind !== 'diff') throw new Error('expected diff tab')

    render(<DiffPreview tab={tab} active />)
    await waitFor(() => expect(screen.getByText('二进制文件')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '打开文件预览' }))
    expect(useWorkspaceStore.getState().scopes.s1.tabs.some((t) => t.kind === 'file' && t.source.target === 'C:/ws/output/report.docx')).toBe(true)
  })

  it('events.ts 按 revision 单调合并 changes.updated 并记录 changes.error', () => {
    const unbind = bindEngineEvents()
    listeners.forEach((cb) => cb({ method: 'changes.updated', params: { ...sampleSummary, revision: 3 } }))
    expect(useChatStore.getState().bySession.s1?.changes.t1?.revision).toBe(3)

    // 乱序旧 revision 不覆盖
    listeners.forEach((cb) => cb({ method: 'changes.updated', params: { ...sampleSummary, revision: 2 } }))
    expect(useChatStore.getState().bySession.s1?.changes.t1?.revision).toBe(3)

    listeners.forEach((cb) => cb({ method: 'changes.error', params: { sessionId: 's1', turnId: 't2', message: '权限不足' } }))
    expect(useChatStore.getState().bySession.s1?.changeErrors.t2).toBe('权限不足')
    unbind()
  })
})
