/** 真 Headless Tree/基础控件接线；虚拟几何只固定视口，真实滚动与焦点由 Electron 验。 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileNavigator, releaseFileNavigatorScope } from '@/features/workspace/FileNavigator'
import type { FileViewContext, FileViewDirectory, FileViewEntry } from '@shared/file-views'

const scopes: string[] = []
const root = { id: 'root', path: 'C:/项目', name: '项目', kind: 'directory' as const }
const entry: FileViewEntry = { id: 'readme', rootId: 'root', path: 'C:/项目/说明.md', relativePath: '说明.md', name: '说明.md', kind: 'file', symlink: false }
const context: FileViewContext = { contextId: 'context', generation: 1, roots: [root], selectedPaths: [], grantIds: [], canceled: false }
const page: FileViewDirectory = { entries: [entry], generation: 1, complete: true, truncated: false }

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(280)
})
afterEach(async () => {
  await Promise.all(scopes.splice(0).map(releaseFileNavigatorScope))
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('文件导航视图', () => {
  it('改选项目后原草稿目录保留独立打开入口，不成为项目树根', async () => {
    const scopeId = 'draft:retained-directory'; scopes.push(scopeId)
    const retained = { id: 'old-draft', path: 'C:/data/workspace/draft-a', name: 'draft-a', kind: 'directory' as const, navigation: false as const }
    const request = vi.fn((method: string) => Promise.resolve(method === 'fileViews.openContext'
      ? { ...context, roots: [root, retained] }
      : method === 'fileViews.listDirectory' ? page
        : method === 'fileViews.acquire' ? { leaseId: 'draft-lease' } : { ok: true }))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    render(<FileNavigator scopeId={scopeId} projectId="project" onOpen={vi.fn()} />)
    await screen.findByRole('treeitem', { name: '项目' })
    expect(screen.queryByRole('treeitem', { name: 'draft-a' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '更多文件操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '打开原草稿目录' }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('fileViews.action', { leaseId: 'draft-lease', action: 'reveal' }))
    expect(request).toHaveBeenCalledWith('fileViews.acquire', expect.objectContaining({ source: { kind: 'context', contextId: 'context', path: retained.path, relativeTo: undefined } }))
    expect(request).toHaveBeenCalledWith('fileViews.release', { leaseId: 'draft-lease' })
  })

  it('树保留ARIA语义，点击文件交回真实context与完整路径', async () => {
    const scopeId = 'render-file-tree'
    scopes.push(scopeId)
    const request = vi.fn((method: string) => Promise.resolve(method === 'fileViews.openContext' ? context : method === 'fileViews.listDirectory' ? page : { ok: true }))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    const onOpen = vi.fn()
    const view = render(<FileNavigator scopeId={scopeId} projectId="project" onOpen={onOpen} />)
    const file = await screen.findByRole('treeitem', { name: '说明.md' })
    expect(screen.getByRole('tree', { name: '项目文件' })).toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: '项目' })).toHaveAttribute('aria-expanded', 'true')
    const search = screen.getByRole('textbox', { name: '搜索项目文件' })
    const group = search.closest('[data-slot="input-group"]')!
    expect(group.querySelector('[data-align="inline-start"] svg')).not.toBeNull()
    expect(file).not.toHaveAttribute('title')
    expect(view.container.querySelector('[data-file-navigator] [title]')).toBeNull()
    fireEvent.click(file)
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('context', 'C:/项目/说明.md')
    expect(file).toHaveAttribute('tabindex', '0')
    fireEvent.click(screen.getByRole('treeitem', { name: '项目' }))
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: '说明.md' })).toBeNull())
    fireEvent.click(screen.getByRole('treeitem', { name: '项目' }))
    expect(await screen.findByRole('treeitem', { name: '说明.md' })).toBeInTheDocument()
  })

  it('普通会话保留PDF授权但不列为项目根，新会话为空且树头没有打开入口', async () => {
    const original = 'restore-local-pdf', fresh = 'fresh-local-files', grantId = 'selected-pdf'
    scopes.push(original, fresh)
    const pdf = { id: grantId, grantId, path: 'C:/手动选择/月报.pdf', name: '月报.pdf', kind: 'file' as const }
    const request = vi.fn((method: string, params: { scopeId?: string; grantIds?: string[]; pick?: string }) => Promise.resolve(method === 'fileViews.openContext'
      ? { ...context, contextId: 'context-' + params.scopeId, roots: params.grantIds!.includes(grantId) ? [pdf] : [], grantIds: params.grantIds, selectedPaths: params.pick === 'file' ? [pdf.path] : [] }
      : { ok: true }))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    const onOpen = vi.fn(), contextChanged = vi.fn()
    const view = render(<FileNavigator key={original} scopeId={original} sessionId={original} grantIds={[grantId]} onOpen={onOpen} onContextChange={contextChanged} />)
    await screen.findByText('当前目录为空')
    expect(contextChanged).toHaveBeenCalledWith({ contextId: 'context-' + original, grantIds: [grantId] })
    expect(screen.queryByRole('treeitem')).toBeNull()
    expect(screen.getByRole('textbox', { name: '搜索项目文件' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '添加目录' })).toBeNull()
    view.rerender(<FileNavigator key={fresh} scopeId={fresh} sessionId={fresh} grantIds={[]} onOpen={onOpen} />)
    await screen.findByText('当前目录为空')
    expect(screen.queryByRole('treeitem', { name: '月报.pdf' })).toBeNull()
    expect(request).toHaveBeenCalledWith('fileViews.openContext', { scopeId: fresh, sessionId: fresh, grantIds: [] })
    view.rerender(<FileNavigator key={original} scopeId={original} sessionId={original} grantIds={[grantId]} onOpen={onOpen} />)
    await screen.findByText('当前目录为空')
    expect(screen.queryByRole('button', { name: '打开文件' })).toBeNull()
    expect(onOpen).not.toHaveBeenCalled()
    expect(request.mock.calls.filter(([method]) => method === 'fileViews.openContext')).toHaveLength(2)
    expect(request.mock.calls.some(([method]) => method === 'fileViews.listDirectory' || method === 'fileViews.search')).toBe(false)
  })

  it('融合搜索框的清除按钮沿用owner查询状态', async () => {
    const scopeId = 'integrated-file-search'
    scopes.push(scopeId)
    window.cogent = { fileViewsRequest: vi.fn((method: string) => Promise.resolve(method === 'fileViews.openContext' ? context : method === 'fileViews.listDirectory' ? page : { ok: true })), onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    render(<FileNavigator scopeId={scopeId} projectId="project" onOpen={vi.fn()} />)
    await screen.findByRole('tree', { name: '项目文件' })
    const input = screen.getByRole('textbox', { name: '搜索项目文件' })
    fireEvent.change(input, { target: { value: '说明' } })
    const clear = screen.getByRole('button', { name: '清除文件搜索' })
    expect(clear.closest('[data-slot="input-group"]')).toBe(input.closest('[data-slot="input-group"]'))
    fireEvent.click(clear)
    expect(input).toHaveValue('')
    expect(screen.getByRole('treeitem', { name: '说明.md' })).toBeInTheDocument()
  })

  it('空草稿只显示简短空态，不调用聊天创建或提供树头打开按钮', async () => {
    const scopeId = 'render-empty-draft'
    scopes.push(scopeId)
    const request = vi.fn((method: string, params: { pick?: string }) => Promise.resolve(method === 'fileViews.openContext'
      ? params.pick === 'file' ? { ...context, selectedPaths: [entry.path], grantIds: ['selected-file'] } : { ...context, roots: [] }
      : method === 'fileViews.listDirectory' ? page : { ok: true }))
    const engineRequest = vi.fn()
    window.cogent = { fileViewsRequest: request, engineRequest, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    const onOpen = vi.fn()
    render(<FileNavigator scopeId={scopeId} onOpen={onOpen} />)
    await screen.findByText('当前目录为空')
    expect(screen.queryByText(/未绑定项目|打开文件可直接预览/)).toBeNull()
    expect(screen.queryByRole('button', { name: '打开文件' })).toBeNull()
    expect(onOpen).not.toHaveBeenCalled()
    expect(engineRequest).not.toHaveBeenCalled()
  })

  it('传入子目录 selectedPath 时自动展开父目录并激活高亮目标文件', async () => {
    const scopeId = 'reveal-nested-file'
    scopes.push(scopeId)
    const assetsDir: FileViewEntry = { id: 'dir-assets', rootId: 'root', path: 'C:/项目/assets', relativePath: 'assets', name: 'assets', kind: 'directory', symlink: false }
    const binFile: FileViewEntry = { id: 'file-big', rootId: 'root', path: 'C:/项目/assets/big.bin', relativePath: 'assets/big.bin', name: 'big.bin', kind: 'file', symlink: false }
    const request = vi.fn((method: string, params: { directoryId?: string }) => Promise.resolve(
      method === 'fileViews.openContext'
        ? context
        : method === 'fileViews.listDirectory'
          ? { entries: params.directoryId === 'dir-assets' ? [binFile] : [assetsDir], generation: 1, complete: true, truncated: false }
          : { ok: true }
    ))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    render(<FileNavigator scopeId={scopeId} projectId="project" selectedPath="c:\项目\assets\big.bin" onOpen={vi.fn()} />)
    const target = await screen.findByRole('treeitem', { name: 'big.bin' })
    expect(target).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('treeitem', { name: 'assets' })).toHaveAttribute('aria-expanded', 'true')
  })
  it('子目录读取中在父行名称右侧显示 spinner，不在下方插入「正在加载」行', async () => {
    const scopeId = 'render-directory-loading'
    scopes.push(scopeId)
    const assetsDir: FileViewEntry = { id: 'dir-assets', rootId: 'root', path: 'C:/项目/assets', relativePath: 'assets', name: 'assets', kind: 'directory', symlink: false }
    const binFile: FileViewEntry = { id: 'file-big', rootId: 'root', path: 'C:/项目/assets/big.bin', relativePath: 'assets/big.bin', name: 'big.bin', kind: 'file', symlink: false }
    let resolveAssets!: (value: FileViewDirectory) => void
    const pending = new Promise<FileViewDirectory>((resolve) => { resolveAssets = resolve })
    const request = vi.fn((method: string, params: { directoryId?: string }) => Promise.resolve(
      method === 'fileViews.openContext'
        ? context
        : method === 'fileViews.listDirectory'
          ? params.directoryId === 'dir-assets' ? pending : { entries: [assetsDir], generation: 1, complete: true, truncated: false }
          : { ok: true }
    ))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    const view = render(<FileNavigator scopeId={scopeId} projectId="project" onOpen={vi.fn()} />)
    await screen.findByRole('treeitem', { name: 'assets' })
    expect(view.container.querySelector('[data-file-navigator] [role="status"]')).toBeNull()
    fireEvent.click(screen.getByRole('treeitem', { name: 'assets' }))
    const spinner = await within(screen.getByRole('treeitem', { name: 'assets' })).findByRole('status')
    expect(spinner).toHaveAttribute('aria-label', '正在加载')
    expect(spinner).toHaveClass('ml-auto')
    expect(within(screen.getByRole('treeitem', { name: '项目' })).queryByRole('status')).toBeNull()
    expect(screen.queryByText('正在加载…')).toBeNull()
    expect(screen.getAllByRole('treeitem').map((item) => item.getAttribute('aria-label'))).toEqual(['项目', 'assets'])
    resolveAssets({ entries: [binFile], generation: 1, complete: true, truncated: false })
    await screen.findByRole('treeitem', { name: 'big.bin' })
    expect(within(screen.getByRole('treeitem', { name: 'assets' })).queryByRole('status')).toBeNull()
  })
  it('祖先与子目录同时读取时 spinner 只落在最深一层，深一层完成后才回到祖先', async () => {
    const scopeId = 'render-chained-loading'
    scopes.push(scopeId)
    const assetsDir: FileViewEntry = { id: 'dir-assets', rootId: 'root', path: 'C:/项目/assets', relativePath: 'assets', name: 'assets', kind: 'directory', symlink: false }
    const binFile: FileViewEntry = { id: 'file-big', rootId: 'root', path: 'C:/项目/assets/big.bin', relativePath: 'assets/big.bin', name: 'big.bin', kind: 'file', symlink: false }
    const notesFile: FileViewEntry = { id: 'file-notes', rootId: 'root', path: 'C:/项目/说明.md', relativePath: '说明.md', name: '说明.md', kind: 'file', symlink: false }
    let resolveAssets!: (value: FileViewDirectory) => void, resolveMore!: (value: FileViewDirectory) => void
    const assets = new Promise<FileViewDirectory>((resolve) => { resolveAssets = resolve })
    const more = new Promise<FileViewDirectory>((resolve) => { resolveMore = resolve })
    const request = vi.fn((method: string, params: { directoryId?: string; cursor?: string }) => Promise.resolve(
      method === 'fileViews.openContext'
        ? context
        : method === 'fileViews.listDirectory'
          ? params.directoryId === 'dir-assets' ? assets
            : params.cursor === undefined ? { entries: [assetsDir], generation: 1, complete: false, nextCursor: 'page-2', truncated: false }
              : more
          : { ok: true }
    ))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    render(<FileNavigator scopeId={scopeId} projectId="project" onOpen={vi.fn()} />)
    await screen.findByRole('treeitem', { name: /加载更多/ })
    fireEvent.click(screen.getByRole('treeitem', { name: 'assets' }))
    await within(screen.getByRole('treeitem', { name: 'assets' })).findByRole('status')
    fireEvent.click(screen.getByRole('treeitem', { name: /加载更多/ }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('fileViews.listDirectory', expect.objectContaining({ directoryId: 'root', cursor: 'page-2' })))
    expect(screen.getAllByRole('treeitem').map((item) => item.getAttribute('aria-label'))).toEqual(['项目', 'assets', '加载更多（已加载 1 项）'])
    expect(within(screen.getByRole('treeitem', { name: '项目' })).queryByRole('status')).toBeNull()
    expect(within(screen.getByRole('treeitem', { name: 'assets' })).getByRole('status')).toBeInTheDocument()
    resolveAssets({ entries: [binFile], generation: 1, complete: true, truncated: false })
    await screen.findByRole('treeitem', { name: 'big.bin' })
    expect(within(screen.getByRole('treeitem', { name: 'assets' })).queryByRole('status')).toBeNull()
    expect(within(screen.getByRole('treeitem', { name: '项目' })).getByRole('status')).toBeInTheDocument()
    resolveMore({ entries: [notesFile], generation: 1, complete: true, truncated: false })
    await screen.findByRole('treeitem', { name: '说明.md' })
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })
  it('树头更多菜单复制根路径，并在打开目录时走显式 lease', async () => {
    const scopeId = 'root-menu'
    scopes.push(scopeId)
    const request = vi.fn((method: string) => Promise.resolve(
      method === 'fileViews.openContext' ? context
        : method === 'fileViews.listDirectory' ? page
          : method === 'fileViews.acquire' ? { leaseId: 'root-lease', canonicalKey: root.path, ownerId: 'project' }
            : { ok: true }
    ))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { configurable: true, value: { writeText: write } } }))
    render(<FileNavigator scopeId={scopeId} projectId="project" onOpen={vi.fn()} />)
    await screen.findByRole('tree', { name: '项目文件' })
    expect(screen.getByRole('button', { name: '刷新文件' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '更多文件操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '复制路径' }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('C:/项目'))
    fireEvent.click(screen.getByRole('button', { name: '更多文件操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '在资源管理器中打开' }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('fileViews.action', { leaseId: 'root-lease', action: 'reveal' }))
    expect(request).toHaveBeenCalledWith('fileViews.acquire', { source: { kind: 'context', contextId: 'context', path: 'C:/项目', relativeTo: undefined }, operationId: expect.any(String) as string })
    expect(request).toHaveBeenCalledWith('fileViews.release', { leaseId: 'root-lease' })
  })
})

describe('文件导航悬停滑动装配', () => {
  it('树行都是行、胶囊挂在虚拟化容器上（焦点行 / 当前文件行自带底色，胶囊不停上去）', async () => {
    const scopeId = 'render-file-tree-slide'
    scopes.push(scopeId)
    const request = vi.fn((method: string) => Promise.resolve(method === 'fileViews.openContext' ? context : method === 'fileViews.listDirectory' ? page : { ok: true }))
    window.cogent = { fileViewsRequest: request, onEngineEvent: () => () => undefined } as unknown as typeof window.cogent
    render(<FileNavigator scopeId={scopeId} projectId="project" onOpen={vi.fn()} />)
    let tree = await screen.findByRole('tree', { name: '项目文件' })
    expect(tree).toHaveClass('relative', 'isolate')
    expect(tree.firstElementChild).toHaveClass('hover-slide-pill')
    await screen.findByRole('treeitem', { name: '说明.md' })
    tree = screen.getByRole('tree', { name: '项目文件' })
    const items = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')]
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((el) => el.hasAttribute('data-hover-slide'))).toBe(true)
    expect(items.every((el) => el.classList.contains('hover:bg-accent'))).toBe(true)
  })
})
