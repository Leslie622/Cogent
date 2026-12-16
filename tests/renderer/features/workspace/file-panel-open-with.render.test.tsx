/** 文件菜单与 zcode 的条目合同一致；系统应用预取，直显 3 项，其余进子菜单。 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileKind } from '@shared/files'
import type { FileApplicationInfo } from '@shared/file-view-methods'
import { FilePanel, FileToolbar } from '@/features/files/FilePanel'
import { useFilePreviewStore, type Preview } from '@/stores/file-preview'
import { useWorkspaceStore } from '@/stores/workspace'

vi.mock('@/features/files/PdfPreview', () => ({ default: () => null }))
vi.mock('@/features/files/visual/DocumentMarkdown', () => ({ default: ({ content }: { content: string }) => <div data-doc-markdown>{content}</div> }))
vi.mock('@/features/files/TextPreview', () => ({ default: ({ active }: { active: boolean }) => <div data-text-preview={String(active)} /> }))

const { toastSuccess } = vi.hoisted(() => ({
  toastSuccess: vi.fn<(message: string, options?: unknown) => string | number>()
}))
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/components/ui/sonner', () => ({ showErrorToast: vi.fn() }))

const apps: FileApplicationInfo[] = [
  { id: 'file-app:' + '1'.repeat(64), name: 'Visual Studio Code', isDefault: true, iconDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' },
  { id: 'file-app:' + '2'.repeat(64), name: 'WorkBuddy', isDefault: false },
  { id: 'file-app:' + '3'.repeat(64), name: 'ima', isDefault: false },
  { id: 'file-app:' + '4'.repeat(64), name: 'Typora', isDefault: false }
]

function seed(kind: FileKind, name: string, text: string | null = null): string {
  const scope = { sessionId: 'open-with-session', refs: [] }
  const tabId = useWorkspaceStore.getState().openFile({ scope, target: `C:/项目/${name}` }, 'open-with-session')
  const preview: Preview = {
    tabId, leaseId: `lease-${tabId}`, scope, rawTarget: `C:/项目/${name}`, operationId: `operation-${tabId}`,
    generation: 1, descriptor: { fileId: tabId, serviceId: 'service', path: `C:/项目/${name}`, name, kind, mime: kind === 'image' ? 'image/png' : 'text/plain', size: 20, version: 'v1', source: 'saved' },
    loading: false, error: null, text, encoding: null, url: `blob:${tabId}`, document: null, bytes: 20, touchedAt: 0, evicted: false
  }
  useFilePreviewStore.setState((state) => ({ byTab: { ...state.byTab, [tabId]: preview }, current: preview }))
  return tabId
}

const request = vi.fn()
beforeEach(() => {
  request.mockReset()
  request.mockResolvedValue({ apps })
  window.cogent = { fileViewsRequest: request, configureFileEditor: vi.fn() } as unknown as typeof window.cogent
  URL.revokeObjectURL = vi.fn()
  useFilePreviewStore.getState().resetAll()
  useWorkspaceStore.getState().reset()
  useWorkspaceStore.getState().setScope('open-with-session')
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640)
})
afterEach(() => {
  cleanup()
  useFilePreviewStore.getState().resetAll()
  useWorkspaceStore.getState().reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function openMenu(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '文件操作' }))
  await screen.findByRole('menu')
}

describe('文件打开方式菜单', () => {
  it('标签激活即预取关联，菜单直接复用；默认应用置顶标「在 … 中打开」，其余三项进更多子菜单', async () => {
    const tabId = seed('text', 'notes.md', 'body')
    render(<FilePanel tabId={tabId} active />)
    // 不打开菜单也应已查询：这是 zcode 的「目标变化时查询」，菜单打开不再等 PowerShell。
    await waitFor(() => expect(request).toHaveBeenCalledWith('fileViews.openWithApps', { leaseId: `lease-${tabId}` }))
    expect(screen.queryByRole('menu')).toBeNull()
    await openMenu()
    expect(await screen.findByRole('menuitem', { name: '在 Visual Studio Code 中打开' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'WorkBuddy' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'ima' })).toBeInTheDocument()
    // 第 4 个候选只出现在「更多打开方式」里，主菜单不继续变长。
    expect(screen.queryByRole('menuitem', { name: 'Typora' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: '更多打开方式' })).toBeInTheDocument()
  })

  it('点击应用派发 openWith 与不透明 id，不传路径', async () => {
    const tabId = seed('text', 'notes.md', 'body')
    render(<FilePanel tabId={tabId} active />)
    await openMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'WorkBuddy' }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('fileViews.action', { leaseId: `lease-${tabId}`, action: 'openWith', appId: 'file-app:' + '2'.repeat(64) }))
  })

  it('查询失败或没有关联时不造条目，菜单其余动作仍可用', async () => {
    request.mockImplementation((method: string) => method === 'fileViews.openWithApps' ? Promise.reject(new Error('no powershell')) : Promise.resolve({ canceled: false }))
    const tabId = seed('text', 'notes.md', 'body')
    render(<FilePanel tabId={tabId} active />)
    await openMenu()
    await waitFor(() => expect(request).toHaveBeenCalledWith('fileViews.openWithApps', { leaseId: `lease-${tabId}` }))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('menuitem', { name: '更多打开方式' })).toBeNull()
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['在资源管理器中打开', '另存为…', '复制绝对路径', '复制相对路径'])
    expect(document.querySelector('[data-slot=dropdown-menu-separator]')).toBeNull()
  })

  it('首次查询未返回时用同尺寸骨架行占位，不出文字；结果到达后替换为应用', async () => {
    let resolve: (value: unknown) => void = () => {}
    request.mockImplementation((method: string) => method === 'fileViews.openWithApps' ? new Promise((done) => { resolve = done }) : Promise.resolve({ canceled: false }))
    const tabId = seed('text', 'notes.md', 'body')
    render(<FilePanel tabId={tabId} active />)
    await openMenu()
    // data-slot 写在 Item 根上（Base UI 透传 data-*），骨架行自身就是 menuitem。
    const skeletons = await screen.findAllByRole('menuitem', { hidden: true, name: '' })
    expect(skeletons).toHaveLength(3)
    expect(skeletons[0]?.dataset.slot).toBe('menu-skeleton')
    expect(skeletons[0]?.querySelectorAll('.animate-pulse')).toHaveLength(2)
    expect(screen.queryByText('正在读取打开方式…')).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '更多打开方式' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: '另存为…' })).toBeInTheDocument()
    await act(async () => { resolve({ apps }); await Promise.resolve() })
    expect(await screen.findByRole('menuitem', { name: '在 Visual Studio Code 中打开' })).toBeInTheDocument()
    expect(document.querySelectorAll('[data-slot="menu-skeleton"]')).toHaveLength(0)
  })

  it('上次查询失败时，重新打开菜单会重试而不显示加载文案', async () => {
    request.mockImplementationOnce(() => Promise.reject(new Error('powershell busy')))
    const tabId = seed('text', 'notes.md', 'body')
    render(<FilePanel tabId={tabId} active />)
    await waitFor(() => expect(request).toHaveBeenCalledWith('fileViews.openWithApps', { leaseId: `lease-${tabId}` }))
    await act(async () => { await Promise.resolve() })
    request.mockResolvedValueOnce({ apps })
    await openMenu()
    expect(await screen.findByRole('menuitem', { name: '在 Visual Studio Code 中打开' })).toBeInTheDocument()
    expect(screen.queryByText('正在读取打开方式…')).toBeNull()
  })

  it('已打开文件的菜单只列 zcode 的应用与四项文件动作；无相对锚点时复制相对路径禁用', async () => {
    const tabId = seed('text', 'notes.md', 'body')
    render(<FileToolbar tabId={tabId} active onChooseFile={vi.fn()} />)
    await openMenu()
    await screen.findByRole('menuitem', { name: '在 Visual Studio Code 中打开' })
    const labels = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)
    expect(labels).toEqual(['在 Visual Studio Code 中打开', 'WorkBuddy', 'ima', '更多打开方式', '在资源管理器中打开', '另存为…', '复制绝对路径', '复制相对路径'])
    expect(document.querySelectorAll('[data-slot=dropdown-menu-separator]')).toHaveLength(1)
    expect(screen.getByRole('menuitem', { name: '复制相对路径' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('menuitem', { name: '在文件管理器中定位' })).toBeNull()
  })

  it('相对路径只在来源锚点可算时可点，点击复制相对路径', async () => {
    const tabId = seed('text', 'notes.md', 'body')
    const preview = useFilePreviewStore.getState().byTab[tabId]
    useFilePreviewStore.setState(state => ({ byTab: { ...state.byTab, [tabId]: { ...preview, scope: { ...preview.scope, relativeTo: 'C:/项目' } } } }))
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    render(<FilePanel tabId={tabId} active />)
    await openMenu()
    const item = await screen.findByRole('menuitem', { name: '复制相对路径' })
    fireEvent.click(item)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('notes.md'))
    expect(toastSuccess).toHaveBeenCalledWith('已复制相对路径')
  })

  it('同租约切走再切回复用已有应用列表，不重复查询系统关联', async () => {
    const tabId = seed('text', 'notes.md', 'body')
    const view = render(<FilePanel tabId={tabId} active />)
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    view.rerender(<FilePanel tabId={tabId} active={false} />)
    view.rerender(<FilePanel tabId={tabId} active />)
    await new Promise(done => setTimeout(done, 200))
    expect(request).toHaveBeenCalledTimes(1)
  })
})
