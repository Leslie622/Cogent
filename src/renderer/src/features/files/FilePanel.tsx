import { indexed } from '../../../../shared/indexed'
/** 每个文件标签显式消费自己的预览和查看状态；容器显隐不再拥有全局单槽。 */
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { WorkspaceAnimatingContext } from '@/lib/workspace-motion'
import { AppWindow, File, Image, FileText, FileSpreadsheet, FileX, Music, Video, Folder, ChevronDown, Globe, ExternalLink, X, FolderOpen, Eye, Code, WrapText } from 'lucide-react'
import { useFileApplications } from '@/components/files/open-with/use-file-applications'
import { FileApplicationIcon } from '@/components/files/open-with/file-application-icon'
import { FileActionMenuItems } from '@/components/files/FileActionMenuItems'
import { relativePathWithin } from '@/lib/files/relative-path'
import type { FileAction, FileKind } from '@shared/files'
import { formatFileSystemError } from '@shared/file-errors'
import { toast } from 'sonner'
import { showErrorToast } from '@/components/ui/sonner'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { FileLoadingState } from '@/components/FileLoadingState'
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Hint } from '@/components/Hint'
import { cn } from 'cn'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { FileLinkContext } from '@/components/files/FileLink'
import { useAppearanceStore } from '@/stores/appearance'
import { useFilePreviewStore, type Preview } from '@/stores/file-preview'
import { useWorkspaceStore } from '@/stores/workspace'
import { officeRouteFor, usePluginStore } from '@/stores/plugins'
import ImagePreview from './visual/image/ImagePreview'
import SvgPreview from './visual/image/SvgPreview'
import TextPreview from './TextPreview'
import PdfPreview from './PdfPreview'
import OfficePreview from './visual/office/OfficePreview'
import DocumentMarkdown from './visual/DocumentMarkdown'
import { FileReferenceContext } from './references/FileReferenceContext'
import { useFileReference } from './references/FileReferenceContext'
import { maskedPng } from './references/region-geometry'
import { FileReferenceAction } from './references/ReferenceAction'
import { waitForReferenceView } from '@/lib/files/reference-views'
import { hasViewMode, isDocxFile, readDocxViewMode, readViewMode, writeDocxViewMode, writeViewMode, type DocxViewMode, type FileViewMode } from './view-mode'
const ICONS = { text: FileText, markdown: FileText, image: Image, office: FileSpreadsheet, audio: Music, video: Video, directory: Folder, pdf: FileText, other: File } satisfies Record<FileKind, typeof File>

function useFileScroll(tabId: string, active: boolean, renderedMarkdown = false) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = ref.current
    if (element === null || !active) return
    const saved = indexed(useFilePreviewStore.getState().views, tabId)
    element.scrollTop = (renderedMarkdown ? saved?.renderScrollTop : saved?.scrollTop) ?? 0
    element.scrollLeft = (renderedMarkdown ? saved?.renderScrollLeft : saved?.scrollLeft) ?? 0
  }, [tabId, active, renderedMarkdown])
  const onScroll = (): void => {
    const element = ref.current!
    if (!active) return
    useFilePreviewStore.getState().setView(tabId, renderedMarkdown
      ? { renderScrollTop: element.scrollTop, renderScrollLeft: element.scrollLeft }
      : { scrollTop: element.scrollTop, scrollLeft: element.scrollLeft })
  }
  return { ref, onScroll }
}

function MediaPreview({ preview, active }: { preview: Preview; active: boolean }) {
  const media = useRef<HTMLMediaElement | null>(null)
  const [error, setError] = useState(false)
  const quote = useFileReference('time', active, async (target, signal) => {
    if (target.kind !== 'time') throw new Error('引用位置与媒体不匹配')
    const element = await waitForReferenceView(() => media.current?.readyState ? media.current : undefined, signal)
    const seconds = target.milliseconds / 1000
    if (!Number.isFinite(element.duration) || seconds > element.duration) throw new Error('原时间点已不可用')
    element.pause()
    element.currentTime = seconds
    await waitForReferenceView(() => {
      if (media.current !== element || element.error || !element.paused) throw new Error('媒体定位已取消')
      return !element.seeking && Math.abs(element.currentTime - seconds) <= 0.1 ? true : undefined
    }, signal)
    return 'exact'
  })
  const addTimestamp = (withFrame = false) => void quote.submit(async signal => {
    const element = media.current
    if (element === null || element.readyState < 1 || element.seeking || !Number.isFinite(element.currentTime))
      throw new Error('媒体时间尚未就绪')
    const target = { kind: 'time' as const, milliseconds: Math.round(element.currentTime * 1000) }
    if (!withFrame) return { target, excerpt: '' }
    if (!(element instanceof HTMLVideoElement) || element.readyState < 2 || element.videoWidth * element.videoHeight > 8_000_000)
      throw new Error('视频帧尚未就绪或画面尺寸超限')
    element.pause()
    const frame = document.createElement('canvas')
    frame.width = element.videoWidth
    frame.height = element.videoHeight
    const context = frame.getContext('2d')
    if (context === null) throw new Error('无法复制视频画面')
    context.drawImage(element, 0, 0)
    try {
      const picture = await maskedPng(frame, [])
      signal.throwIfAborted()
      return { target, excerpt: '', picture, check: () => {
        if (media.current !== element || element.seeking || !element.paused ||
          Math.round(element.currentTime * 1000) !== target.milliseconds) throw new Error('视频画面已变化')
      } }
    } finally { frame.width = 0; frame.height = 0 }
  })
  const time = (): void => {
    const element = media.current
    if (element !== null && Number.isFinite(element.currentTime)) useFilePreviewStore.getState().setView(preview.tabId, { mediaTime: element.currentTime }, preview.generation)
  }
  useEffect(() => {
    if (!active) { media.current!.pause(); time() }
  }, [active])
  useEffect(() => {
    const element = media.current!
    const flush = (): void => {
      if (Number.isFinite(element.currentTime)) useFilePreviewStore.getState().setView(preview.tabId, { mediaTime: element.currentTime }, preview.generation)
    }
    window.addEventListener('workspace:save-view-state', flush)
    return () => { flush(); window.removeEventListener('workspace:save-view-state', flush); element.pause() }
  }, [])
  const restoreTime = (): void => {
    const element = media.current!
    const savedTime = indexed(useFilePreviewStore.getState().views, preview.tabId)?.mediaTime ?? 0
    if (savedTime > 0) element.currentTime = Number.isFinite(element.duration) ? Math.min(savedTime, element.duration) : savedTime
    if (!active) element.pause()
  }
  const common = {
    controls: true, src: preview.url!, 'aria-label': preview.descriptor!.name,
    onError: () => setError(true), onTimeUpdate: time, onPause: time,
    onLoadedMetadata: restoreTime, ref: (element: HTMLMediaElement | null) => { media.current = element }
  }
  return <div className="scrollbar-native h-full overflow-auto p-3">
    <div className="mb-2 flex flex-wrap items-center gap-1.5">
      <FileReferenceAction {...quote} label="引用当前时间" add={() => addTimestamp()} />
      {preview.descriptor!.kind === 'video' && <FileReferenceAction {...quote} label="引用当前帧" add={() => addTimestamp(true)} />}
    </div>
    {preview.descriptor!.kind === 'audio' ? <audio {...common} className="w-full" /> : <video {...common} className="max-h-full w-full" />}
    {error && <p role="alert" className="text-sm">该媒体格式或编码无法解码，请用系统打开。</p>}
  </div>
}

function FileContent({ preview, active }: { preview: Preview; active: boolean }) {
  return <FileReferenceContext.Provider value={{ preview, active }}>
    <FileViewer preview={preview} active={active} />
  </FileReferenceContext.Provider>
}

function FileViewer({ preview, active }: { preview: Preview; active: boolean }) {
  const file = preview.descriptor!
  const saved = useFilePreviewStore((state) => indexed(state.views, preview.tabId))
  const workspaceScopeId = useWorkspaceStore((state) => Object.entries(state.scopes).find(([, scope]) => scope.tabs.some((tab) => tab.id === preview.tabId))?.[0])
  const openDocumentUrl = useCallback((url: string) => { useWorkspaceStore.getState().openBrowser(url, undefined, workspaceScopeId) }, [workspaceScopeId])
  const saveImage = useCallback(() => window.cogent.fileViewsRequest('fileViews.action', { leaseId: preview.leaseId!, action: 'save' }), [preview.leaseId])
  const mode = readViewMode(saved?.markdownMode, file.location !== undefined)
  // 未查看的另一页不抢首次解析/高亮；实际打开后保活，保留选区与滚动。
  const [sourceVisited, setSourceVisited] = useState(mode === 'source')
  const [renderVisited, setRenderVisited] = useState(mode === 'render')
  if (mode === 'source' && !sourceVisited) setSourceVisited(true)
  if (mode === 'render' && !renderVisited) setRenderVisited(true)
  const markdownScope = useMemo(() => {
    const { relativeTo: _relativeTo, parentSource: _parent, refs: _refs, ...origin } = preview.scope
    const parentSource = { scope: { ...origin, refs: [], workspaceScopeId }, target: file.path, outputTarget: preview.outputTarget }
    return { ...preview.scope, workspaceScopeId, refs: [], relativeTo: preview.leaseId!, parentSource, preview: true }
  }, [preview.scope, preview.leaseId, preview.outputTarget, file.path, workspaceScopeId])
  const scroll = useFileScroll(preview.tabId, active && mode === 'render', true)
  if (preview.text !== null) {
    if (/\.svg$/i.test(file.name)) return <SvgPreview text={preview.text} name={file.name} location={file.location} tabId={preview.tabId} active={active} onSave={saveImage} />
    const source = <TextPreview text={preview.text} name={file.name} location={file.location} tabId={preview.tabId} active={active && (file.kind !== 'markdown' || mode === 'source')} />
    if (file.kind !== 'markdown') return source
    // 首次使用才挂载，看过的页隐藏不卸载；切换钮在工具行。
    return <div className="flex h-full min-h-0 flex-col" data-markdown-mode={mode}>
      <div hidden={mode !== 'render'} {...scroll} className="scrollbar-native min-h-0 flex-1 overflow-auto p-3 text-sm">{renderVisited && <FileLinkContext.Provider value={markdownScope}><DocumentMarkdown content={preview.text} active={active && mode === 'render'} /></FileLinkContext.Provider>}</div>
      <div hidden={mode !== 'source'} className="min-h-0 flex-1">{sourceVisited && source}</div>
    </div>
  }
  if (preview.url !== null) {
    if (file.kind === 'image') return <ImagePreview url={preview.url} name={file.name} tabId={preview.tabId} active={active} onSave={saveImage} />
    if (file.kind === 'pdf') return <PdfPreview url={preview.url} name={file.name} tabId={preview.tabId} active={active} />
    if (file.kind === 'audio' || file.kind === 'video') return <MediaPreview preview={preview} active={active} />
    if (file.kind === 'office') return <OfficePreview url={preview.url} name={file.name} tabId={preview.tabId} active={active} leaseId={preview.leaseId ?? undefined} version={file.version} onOpenUrl={openDocumentUrl} />
  }
  return <p className="p-4 text-sm text-muted-foreground">{file.kind === 'directory' ? '目录可在文件管理器中打开。' : '此类型没有内嵌预览，请使用系统打开。'}</p>
}

/** 渲染/源码切换：只给同时有渲染页与源码页的文件（Markdown/SVG）。
 *  工具行单档图标形态（28px 轨道，同 TabsList 小一档），激活页用抬起的白底而不是文字加粗。 */
function ViewModeToggle({ tabId, mode }: { tabId: string; mode: FileViewMode }) {
  const button = (value: FileViewMode, label: string, icon: ReactNode): ReactNode => <Hint tip={label}>
    <Button variant="ghost" size="icon-xs" aria-label={label} aria-pressed={mode === value}
      className="text-muted-foreground transition-colors hover:bg-transparent hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm aria-pressed:hover:bg-background [&_svg:not([class*='size-'])]:size-3.5"
      onClick={() => writeViewMode(tabId, value)}>{icon}</Button>
  </Hint>
  return <div role="group" aria-label="查看模式" className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
    {button('render', '预览', <Eye />)}
    {button('source', '源码', <Code />)}
  </div>
}

/** DOCX 双模预览切换：默认 LibreOffice 同源保真分页 PDF，可切回网页流式沙箱。 */
function DocxModeToggle({ tabId, mode }: { tabId: string; mode: DocxViewMode }) {
  const button = (value: DocxViewMode, label: string, tip: string): ReactNode => <Hint tip={tip}>
    <Button variant="ghost" size="xs" aria-label={label} aria-pressed={mode === value}
      className="h-6 px-2 text-xs whitespace-nowrap text-muted-foreground transition-colors hover:bg-transparent hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm aria-pressed:hover:bg-background"
      onClick={() => writeDocxViewMode(tabId, value)}>{label}</Button>
  </Hint>
  return <div role="group" aria-label="DOCX预览模式" className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
    {button('pdf', '保真分页', '使用随包 LibreOffice 同源 PDF 分页预览')}
    {button('web', '网页流式', '使用隔离网页流式视图预览')}
  </div>
}

/** 组合文件工作面与独立查看器共用动作；导航不持有或改写文件租约。 */
export function FileToolbar({ tabId, active, leading, label, showClose = false, onChooseFile, choosingFile = false }: {
  tabId: string | null
  active: boolean
  leading?: ReactNode
  label?: ReactNode
  showClose?: boolean
  onChooseFile?: () => void
  choosingFile?: boolean
}) {
  const preview = useFilePreviewStore((state) => tabId === null ? undefined : indexed(state.byTab, tabId))
  const [menuOpen, setMenuOpen] = useState(false)
  // 复用工具行节点跨文件导航时同步收起旧菜单，无需靠 key 整块卸载重挂。
  useEffect(() => { setMenuOpen(false) }, [tabId, preview?.generation])
  // 「打开 + 文件操作」按钮组两钮之间的悬停滑动（同差异视图切换）
  const openSlide = useHoverSlide()
  const file = preview?.descriptor ?? null
  const canAct = file !== null && preview?.leaseId != null
  const scopeId = useWorkspaceStore(state => state.activeScopeId)
  const office = usePluginStore(state => active && canAct ? officeRouteFor(scopeId, file.name, state.routes) : undefined)
  // 首次激活时预取系统关联，同一租约切走再切回沿用已缓存结果，不反复拉起 PowerShell。
  const openWith = useFileApplications(preview?.leaseId ?? null, active)
  // 仅已知默认应用时在主按钮展示其图标（对齐 zcode DefaultFileApplicationLabel），不借用候选首项。
  const defaultApp = openWith.apps.find((app) => app.isDefault) ?? null
  // 阅读模式存本标签的阅读槽，工具行与正文读同一份；没有源码页的文件不出现切换钮。
  const savedMode = useFilePreviewStore((state) => tabId === null ? undefined : indexed(state.views, tabId)?.markdownMode)
  const savedDocxMode = useFilePreviewStore((state) => tabId === null ? undefined : indexed(state.views, tabId)?.docxMode)
  const mode = readViewMode(savedMode, file?.location !== undefined)
  const docxMode = readDocxViewMode(savedDocxMode)
  const showMode = tabId !== null && file !== null && hasViewMode(file, preview?.text ?? null)
  const showDocxMode = tabId !== null && file !== null && isDocxFile(file)
  const codeWrap = useAppearanceStore((s) => s.codeWrap)
  const setCodeWrap = useAppearanceStore((s) => s.setCodeWrap)
  const showWrapToggle = file !== null && preview?.text !== null && (file.kind === 'text' || (file.kind === 'markdown' && mode === 'source') || (/\.svg$/i.test(file.name) && mode === 'source'))
  const Icon = ICONS[file?.kind ?? 'other']
  // 工具行动作的结果统一走全局 toast；阅读面只留文件自身的加载/解码状态。
  const action = async (action: FileAction): Promise<void> => {
    try {
      await window.cogent.fileViewsRequest('fileViews.action', { leaseId: preview!.leaseId!, action, location: file!.location })
    } catch (error) { showErrorToast(formatFileSystemError(error, 'file'), '文件操作失败') }
  }
  const sourcePath = file?.delivery?.sourcePath ?? file?.path ?? ''
  const relativeTarget = file !== null && preview?.scope.relativeTo !== undefined ? relativePathWithin(preview.scope.relativeTo, sourcePath) : null
  const copy = async (): Promise<void> => {
    try { await navigator.clipboard.writeText(sourcePath); toast.success('已复制路径') }
    catch (error) { showErrorToast(formatFileSystemError(error, 'path'), '复制路径失败') }
  }
  const copyRelative = async (): Promise<void> => {
    if (relativeTarget === null) return
    try { await navigator.clipboard.writeText(relativeTarget); toast.success('已复制相对路径') }
    catch (error) { showErrorToast(formatFileSystemError(error, 'path'), '复制相对路径失败') }
  }
  const openWithApp = async (appId: string): Promise<void> => {
    try { await window.cogent.fileViewsRequest('fileViews.action', { leaseId: preview!.leaseId!, action: 'openWith', appId }) }
    catch (error) { showErrorToast(formatFileSystemError(error, 'file'), '打开方式失败') }
  }
  const html = file !== null && /\.html?$/i.test(file.name)
  const openOffice = (): void => {
    if (file === null || office === undefined || tabId === null || preview?.leaseId == null) return
    const workspace = useWorkspaceStore.getState()
    if (workspace.activeScopeId !== scopeId || !Object.hasOwn(workspace.scopes, scopeId)) return
    const tab = workspace.scopes[scopeId].tabs.find(item => item.id === tabId)
    if (tab?.kind !== 'file') return
    workspace.openMcpApp({ sessionId: scopeId, launchMode: 'file-route', serverName: office.surface.serverName,
      resourceUri: office.surface.resourceUri, title: file.name, pluginId: office.pluginId, surfaceId: office.surface.id,
      fileSource: tab.source }, scopeId)
  }
  const openHtml = (): void => {
    // 成功解析后使用当前 HTML 自身的来源，父 Markdown 标签可能早已关闭并归还租约。
    const { relativeTo: _relativeTo, parentSource: _parent, refs: _refs, ...origin } = preview!.scope
    const workspace = useWorkspaceStore.getState()
    const scopeId = Object.entries(workspace.scopes).find(([, scope]) => scope.tabs.some(tab => tab.id === tabId))![0]
    workspace.openPreview({ scope: { ...origin, refs: [], workspaceScopeId: scopeId }, target: file!.path, outputTarget: file!.delivery?.target })
  }
  return <>
    <header className="flex h-10 shrink-0 items-center gap-1 border-b px-2" data-file-toolbar>
      {leading}
      <div className="min-w-0 flex-1">{label ?? <span className="flex min-w-0 items-center gap-2 text-sm"><Icon className="size-4 shrink-0" /><Hint tip={<span className="break-all">{file?.path ?? preview?.rawTarget ?? '文件'}</span>}><span className="truncate">{file?.name ?? preview?.rawTarget ?? '文件'}</span></Hint></span>}</div>
      {html && <Hint tip="网页预览"><Button variant="ghost" size="icon-sm" aria-label="网页预览" onClick={openHtml}><Globe /></Button></Hint>}
      {showWrapToggle && <Hint tip={codeWrap ? '取消自动换行' : '长行自动换行'}><Button variant={codeWrap ? 'secondary' : 'ghost'} size="icon-sm" aria-label="切换自动换行" aria-pressed={codeWrap} onClick={() => setCodeWrap(!codeWrap)}><WrapText /></Button></Hint>}
      {office !== undefined && <Hint tip="打开协同审阅面板"><Button variant="ghost" size="icon-sm" aria-label="打开协同审阅" onClick={openOffice}><AppWindow /></Button></Hint>}
      {showMode && <ViewModeToggle tabId={tabId} mode={mode} />}
      {showDocxMode && <DocxModeToggle tabId={tabId} mode={docxMode} />}
      {(tabId !== null || onChooseFile !== undefined) && <ButtonGroup ref={openSlide.containerRef} aria-label="文件打开操作" className={cn(openSlide.containerClassName, 'shrink-0')}>
        {openSlide.pill}
        {tabId === null
          ? <Hint tip="打开本地文件"><Button variant="outline" size="sm" data-hover-slide aria-label="打开文件" disabled={choosingFile} onClick={onChooseFile}>打开</Button></Hint>
          : <Hint tip={defaultApp === null ? '用系统应用打开' : `在 ${defaultApp.name} 中打开`}><Button variant="outline" size="sm" data-hover-slide aria-label={defaultApp === null ? '系统打开' : `在 ${defaultApp.name} 中打开`} disabled={file === null || preview?.leaseId == null} onClick={() => void action('open')}>{defaultApp === null ? <ExternalLink /> : <FileApplicationIcon applicationId={defaultApp.id} iconDataUrl={defaultApp.iconDataUrl} className="size-3.5" />}打开</Button></Hint>}
        <DropdownMenu open={active && menuOpen} onOpenChange={(open) => { setMenuOpen(open); if (open) openWith.refresh() }}>
          <Hint tip="文件操作"><DropdownMenuTrigger render={<Button variant="outline" size="icon-sm" data-hover-slide aria-label="文件操作" disabled={tabId !== null && onChooseFile === undefined && (file === null || preview?.leaseId == null)} />}><ChevronDown /></DropdownMenuTrigger></Hint>
          {/* 骨架、应用列表与失败空态共用面板宽度，异步结果不能撑开或缩窄菜单。
              长应用名在行内省略，窄窗按浮层可用宽度收缩。 */}
          <DropdownMenuContent align="end" className="w-64 min-w-0 max-w-(--available-width)">
            {tabId === null && onChooseFile !== undefined && <DropdownMenuItem disabled={choosingFile} onClick={onChooseFile}><FolderOpen />打开本地文件…</DropdownMenuItem>}
            {tabId !== null && <>
              {/* 与 zcode OpenSplitButton 的文件菜单一致：应用列表 → 定位/另存/复制。 */}
              <FileActionMenuItems
                apps={openWith.apps}
                appsLoading={openWith.loading}
                canReveal={canAct}
                canSave={canAct && file.kind !== 'directory'}
                canCopy={file !== null}
                canCopyRelative={file !== null && relativeTarget !== null}
                onSelectApp={(application) => void openWithApp(application.id)}
                onReveal={() => void action('reveal')}
                onSave={() => void action('save')}
                onCopy={() => void copy()}
                onCopyRelative={() => void copyRelative()}
              />
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>}
      {tabId !== null && showClose && <Hint tip="关闭文件预览"><Button variant="ghost" size="icon-sm" aria-label="关闭文件预览" onClick={() => useFilePreviewStore.getState().close(tabId)}><X /></Button></Hint>}
    </header>
  </>
}

export const FilePanel = memo(function FilePanel({ tabId, active, showHeader = true }: { tabId: string; active: boolean; showHeader?: boolean }) {
  const preview = useFilePreviewStore((state) => indexed(state.byTab, tabId))
  const tabTitle = useWorkspaceStore((state) => {
    for (const scope of Object.values(state.scopes)) {
      const tab = scope.tabs.find((item) => item.id === tabId)
      if (tab !== undefined) return tab.title
    }
    return undefined
  })
  const animating = useContext(WorkspaceAnimatingContext)
  const [renderedOnce, setRenderedOnce] = useState(false)
  useEffect(() => {
    if (active && (preview === undefined || preview.evicted)) void useFilePreviewStore.getState().loadTab(tabId)
  }, [tabId, active, preview?.evicted])
  const readyToRender = preview !== undefined && preview.descriptor !== null && !preview.evicted && (!preview.loading || preview.document !== null) && preview.error === null
  const showContent = readyToRender && (renderedOnce || !animating)
  useEffect(() => {
    if (showContent && !renderedOnce) setRenderedOnce(true)
  }, [showContent, renderedOnce])
  const loadingPath = preview?.descriptor?.name ?? preview?.rawTarget ?? tabTitle ?? ''
  if (preview === undefined) {
    return (
      <aside className="flex h-full min-h-0 min-w-0 flex-col" aria-label="文件预览" data-file-preview data-file-tab-id={tabId}>
        {showHeader && <FileToolbar tabId={tabId} active={active} />}
        <FileLoadingState path={loadingPath} scopeKey={tabId} label="正在准备文件" className="min-h-0 flex-1" />
      </aside>
    )
  }
  const file = preview.descriptor
  return <aside className="flex h-full min-h-0 min-w-0 flex-col" aria-label="文件预览" data-file-preview data-file-tab-id={tabId} data-file-delivery={file?.delivery === undefined ? 'current' : 'saved'}>
    {showHeader && <FileToolbar tabId={tabId} active={active} />}
    {preview.error !== null && (
      <Empty role="alert" className="p-6">
        <EmptyHeader>
          <EmptyMedia variant="icon"><FileX aria-hidden="true" /></EmptyMedia>
          <EmptyTitle className="break-words">{preview.error}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" size="sm" onClick={() => void useFilePreviewStore.getState().loadTab(tabId, true)}>重新加载</Button>
        </EmptyContent>
      </Empty>
    )}
    {preview.loading && !showContent && (
      <FileLoadingState path={loadingPath} scopeKey={tabId} label="正在读取当前文件" className="min-h-0 flex-1" />
    )}
    {preview.evicted && !preview.loading && <div className="p-3 text-sm"><p>预览内容已回收，阅读位置仍保留。</p><Button variant="ghost" size="sm" onClick={() => void useFilePreviewStore.getState().loadTab(tabId)}>恢复预览</Button></div>}
    {preview.error === null && showContent && <div className="relative min-h-0 flex-1 overflow-hidden">
      <FileContent key={preview.generation} preview={preview} active={active} />
      {preview.loading && (
        <FileLoadingState path={loadingPath} scopeKey={tabId} label="正在读取当前文件" className="pointer-events-none absolute inset-0 z-20 bg-background/60" />
      )}
    </div>}
  </aside>
})
