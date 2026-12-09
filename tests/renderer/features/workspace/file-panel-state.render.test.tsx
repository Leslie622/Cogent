/** 查看器状态归真实工作区标签；覆盖媒体隐藏与退出保存。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileKind } from '@shared/files'
import { FilePanel } from '@/features/files/FilePanel'
import { useFilePreviewStore, type Preview } from '@/stores/file-preview'
import { useWorkspaceStore } from '@/stores/workspace'
import { acquireFile } from '@/lib/files/client'
import type { FileViewLease, FileViewSource } from '@shared/file-views'

// PdfPreview 改为静态引入后会在 jsdom 求值 react-pdf（顶层取 DOMMatrix，jsdom 没有）；
// 本文件不测 PDF 行为，mock 掉。真实版式与取消绘制由 Electron 验收覆盖。
vi.mock('@/features/files/PdfPreview', () => ({ default: () => null }))
// 文档渲染带数学/图表插件，本文件只测工具行与阅读模式接线，正文用替身。
vi.mock('@/features/files/visual/DocumentMarkdown', () => ({ default: ({ content }: { content: string }) => <div data-doc-markdown>{content}</div> }))
// 源码页宿主带 Pierre 虚拟行（jsdom 缺 IntersectionObserver）；本文件只看它是否保活与是否激活。
vi.mock('@/features/files/TextPreview', () => ({ default: ({ active }: { active: boolean }) => <div data-text-preview={String(active)} /> }))

const pause = vi.fn()

function seed(kind: FileKind, name: string, text: string | null = null) {
  const scope = { sessionId: 'view-session', refs: [] }
  const tabId = useWorkspaceStore.getState().openFile({ scope, target: `C:/项目/${name}` }, 'view-session')
  const preview: Preview = {
    tabId, leaseId: `lease-${tabId}`, scope, rawTarget: `C:/项目/${name}`, operationId: `operation-${tabId}`,
    generation: 1, descriptor: { fileId: tabId, serviceId: 'service', path: `C:/项目/${name}`, name, kind, mime: kind === 'image' ? 'image/png' : 'video/mp4', size: 20, version: 'v1', source: 'saved' },
    loading: false, error: null, text, encoding: null, url: `blob:${tabId}`, document: null, bytes: 20, touchedAt: 0, evicted: false
  }
  useFilePreviewStore.setState((state) => ({ byTab: { ...state.byTab, [tabId]: preview }, current: preview }))
  return tabId
}

beforeEach(() => {
  window.cogent = { fileViewsRequest: vi.fn().mockResolvedValue({ ok: true }) } as unknown as typeof window.cogent
  URL.revokeObjectURL = vi.fn()
  useFilePreviewStore.getState().resetAll()
  useWorkspaceStore.getState().reset()
  useWorkspaceStore.getState().setScope('view-session')
  pause.mockReset()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)

})
afterEach(() => {
  cleanup()
  useFilePreviewStore.getState().resetAll()
  useWorkspaceStore.getState().reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('每标签查看状态', () => {
  it('预览/源码切换在文件工具行：图标单档，两页都保活，没有源码页的文件不出现', () => {
    const markdown = seed('markdown', 'readme.md', '# 标题')
    const view = render(<FilePanel tabId={markdown} active />)
    expect(view.container.querySelector('[data-file-toolbar] [aria-label="查看模式"]')).not.toBeNull()
    const group = screen.getByRole('group', { name: '查看模式' })
    // 图标档：钮内没有文字，只有无障碍名
    expect(group.textContent).toBe('')
    const preview = within(group).getByRole('button', { name: '预览' }), source = within(group).getByRole('button', { name: '源码' })
    expect(preview).toHaveAttribute('aria-pressed', 'true')
    expect(source).toHaveAttribute('aria-pressed', 'false')
    const panel = view.container.querySelector<HTMLElement>('[data-markdown-mode]')!
    expect(panel.dataset.markdownMode).toBe('render')
    const [rendered, text] = [...panel.children] as HTMLElement[]
    expect(rendered).not.toHaveAttribute('hidden')
    expect(text).toHaveAttribute('hidden')
    // 首次预览不同时启动隐藏的源码高亮；实际查看过后再保活。
    expect(text.querySelector('[data-text-preview]')).toBeNull()
    fireEvent.click(source)
    expect(useFilePreviewStore.getState().views[markdown].markdownMode).toBe('source')
    expect(panel.dataset.markdownMode).toBe('source')
    expect(rendered).toHaveAttribute('hidden')
    expect(text).not.toHaveAttribute('hidden')
    expect(text.querySelector('[data-text-preview]')).toHaveAttribute('data-text-preview', 'true')
    const sourceNode = text.querySelector('[data-text-preview]')
    expect(source).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(preview)
    expect(useFilePreviewStore.getState().views[markdown].markdownMode).toBe('render')
    expect(text.querySelector('[data-text-preview]')).toBe(sourceNode)
    expect(sourceNode).toHaveAttribute('data-text-preview', 'false')
    // 纯文本只有源码页，图片/PDF/Office 没有源码页：都不给切换钮
    for (const [kind, name] of [['text', 'notes.txt'], ['image', 'photo.png'], ['pdf', 'doc.pdf'], ['office', 'sheet.xlsx']] as const) {
      view.rerender(<FilePanel tabId={seed(kind, name, kind === 'text' ? 'body' : null)} active />)
      expect(screen.queryByRole('group', { name: '查看模式' })).toBeNull()
    }
  })

  it('从源码模式打开时不渲染隐藏的 Markdown，查看预览后双方都保活', () => {
    const id = seed('markdown', 'source-first.md', '# 按需预览')
    useFilePreviewStore.getState().setView(id, { markdownMode: 'source' })
    const view = render(<FilePanel tabId={id} active />)
    const source = view.container.querySelector('[data-text-preview]')
    expect(source).toHaveAttribute('data-text-preview', 'true')
    expect(view.container.querySelector('[data-doc-markdown]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '预览' }))
    const markdown = view.container.querySelector('[data-doc-markdown]')
    expect(markdown).not.toBeNull()
    expect(view.container.querySelector('[data-text-preview]')).toBe(source)
    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    expect(view.container.querySelector('[data-doc-markdown]')).toBe(markdown)
  })

  it('相对 HTML 已打开后关闭父 Markdown，再网页预览使用自身稳定路径', async () => {
    const parent = seed('markdown', 'readme.md'), child = seed('text', 'child.html')
    const parentLease = useFilePreviewStore.getState().byTab[parent].leaseId!
    const childPreview = useFilePreviewStore.getState().byTab[child]
    useFilePreviewStore.setState(state => ({ byTab: { ...state.byTab, [child]: {
      ...childPreview,
      scope: { ...childPreview.scope, relativeTo: parentLease, parentSource: { scope: { sessionId: 'view-session', refs: [] }, target: 'C:/项目/readme.md' } },
      rawTarget: './child.html', url: null
    } } }))
    useWorkspaceStore.getState().remove(parent)
    expect(window.cogent.fileViewsRequest).toHaveBeenCalledWith('fileViews.release', { leaseId: parentLease })
    const acquired: FileViewLease = { leaseId: 'html-web-preview', canonicalKey: 'child-html', ownerId: 'view-session', descriptor: childPreview.descriptor! }
    const request = vi.fn((method: string, params: { source?: FileViewSource }) => {
      if (method === 'fileViews.acquire') {
        if (params.source?.kind !== 'session' || params.source.relativeTo !== undefined || params.source.rawTarget !== 'C:/项目/child.html') return Promise.reject(new Error('父租约已释放'))
        return Promise.resolve(acquired)
      }
      return Promise.resolve({ ok: true })
    })
    window.cogent = { fileViewsRequest: request } as unknown as typeof window.cogent
    render(<FilePanel tabId={child} active />)
    fireEvent.click(screen.getByRole('button', { name: '网页预览' }))
    const browser = useWorkspaceStore.getState().scopes['view-session'].tabs.find(tab => tab.kind === 'browser')!
    expect(browser.kind).toBe('browser')
    const source = browser.previewSource!
    expect(source).toEqual({ scope: { sessionId: 'view-session', refs: [], workspaceScopeId: 'view-session' }, target: 'C:/项目/child.html', outputTarget: undefined })
    await expect(acquireFile(source.scope, source.target, 'html-after-parent-close', source.outputTarget)).resolves.toEqual(acquired)
  })

  it('正文不叠来源说明，标签隐藏关闭自己的菜单', async () => {
    const id = seed('image', '本地.png')
    useFilePreviewStore.setState((state) => ({ byTab: { ...state.byTab, [id]: {
      ...state.byTab[id], scope: { contextId: 'local-context', refs: [] },
      descriptor: { ...state.byTab[id].descriptor!, source: 'current-workspace' }
    } } }))
    const view = render(<FilePanel tabId={id} active />)
    expect(screen.queryByText('本地文件 · 来自已授权目录')).toBeNull()
    expect(screen.queryByText(/此消息未保存历史来源/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '文件操作' }))
    await screen.findByRole('menu')
    expect(screen.queryByRole('menuitem', { name: '文件信息' })).toBeNull()
    view.rerender(<FilePanel tabId={id} active={false} />)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('图片缩放和滚动只写本标签，重挂后恢复', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    const a = seed('image', '甲.png'), b = seed('image', '乙.png')
    const view = render(<><FilePanel tabId={a} active /><FilePanel tabId={b} active={false} /></>)
    const panel = view.container.querySelector<HTMLElement>(`[data-file-tab-id="${a}"]`)!
    const image = within(panel).getByRole('img')
    Object.defineProperties(image, { naturalWidth: { configurable: true, value: 1024 }, naturalHeight: { configurable: true, value: 1024 } })
    fireEvent.load(image)
    fireEvent.click(within(panel).getByRole('button', { name: /图片缩放倍率/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '100%' }))
    fireEvent.click(within(panel).getByRole('button', { name: '放大图片' }))
    const scroller = panel.querySelector<HTMLElement>('[data-image-preview-viewport]')!
    scroller.scrollTop = 123
    fireEvent.scroll(scroller)
    expect(useFilePreviewStore.getState().views[a]).toMatchObject({ zoom: 1.25, scrollTop: 123 })
    expect(useFilePreviewStore.getState().views[b]).toBeUndefined()
    view.unmount()
    render(<FilePanel tabId={a} active />)
    const restored = screen.getByRole('img')
    Object.defineProperties(restored, { naturalWidth: { configurable: true, value: 1024 }, naturalHeight: { configurable: true, value: 1024 } })
    fireEvent.load(restored)
    expect(restored).toHaveStyle({ width: '1280px' })
    expect(document.querySelector<HTMLElement>('[data-image-preview-viewport]')!.scrollTop).toBe(123)
  })

  it('媒体隐藏即暂停，元数据与正常退出分别恢复/保存播放时间', () => {
    const id = seed('video', '演示.mp4')
    useFilePreviewStore.getState().setView(id, { mediaTime: 12 })
    const view = render(<FilePanel tabId={id} active />)
    const media = screen.getByLabelText<HTMLVideoElement>('演示.mp4')
    Object.defineProperty(media, 'duration', { configurable: true, value: 120 })
    fireEvent.loadedMetadata(media)
    expect(media.currentTime).toBe(12)
    media.currentTime = 32
    view.rerender(<FilePanel tabId={id} active={false} />)
    expect(pause).toHaveBeenCalled()
    expect(useFilePreviewStore.getState().views[id].mediaTime).toBe(32)
    media.currentTime = 33
    act(() => { window.dispatchEvent(new Event('workspace:save-view-state')) })
    expect(useFilePreviewStore.getState().views[id].mediaTime).toBe(33)
  })

  it('DOCX工具行显示保真分页与网页流式双模切换，非DOCX文件不显示且各自保状态', () => {
    URL.createObjectURL = vi.fn(() => 'blob:docx-pdf')
    const archiveBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(archiveBytes)))
    const req = vi.fn((method: string) => method === 'fileViews.renderOfficePdf'
      ? Promise.resolve({ ok: true, base64: btoa('%PDF-1.4\n'), bytes: 9, backend: 'libreoffice-uno' })
      : Promise.resolve({ ok: true }))
    window.cogent = { fileViewsRequest: req } as unknown as typeof window.cogent
    const docxTab = seed('office', 'report.docx')
    const view = render(<FilePanel tabId={docxTab} active />)
    const group = screen.getByRole('group', { name: 'DOCX预览模式' })
    const pdfBtn = within(group).getByRole('button', { name: '保真分页' })
    const webBtn = within(group).getByRole('button', { name: '网页流式' })
    expect(pdfBtn).toHaveAttribute('aria-pressed', 'true')
    expect(webBtn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(webBtn)
    expect(useFilePreviewStore.getState().views[docxTab].docxMode).toBe('web')
    expect(webBtn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(pdfBtn)
    expect(useFilePreviewStore.getState().views[docxTab].docxMode).toBe('pdf')
    // .xlsx / .doc / .md 不出现 DOCX 预览模式开关
    for (const [kind, name] of [['office', 'sheet.xlsx'], ['office', 'legacy.doc'], ['markdown', 'readme.md']] as const) {
      view.rerender(<FilePanel tabId={seed(kind, name, kind === 'markdown' ? '# Hi' : null)} active />)
      expect(screen.queryByRole('group', { name: 'DOCX预览模式' })).toBeNull()
    }
  })

})
