/** PPTX只在独立leaf里交第三方绘制；隐藏释放页资源，懒页模型与本tab阅读状态继续保留。 */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react'
import { IconCrop, IconQuote } from '@tabler/icons-react'
import { renderSlide, searchPresentation } from '@aiden0z/pptx-renderer/browser'
import type { PresentationData, SlideHandle } from '@aiden0z/pptx-renderer'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { useFileViewStateStore, type FileViewState } from '@/stores/file-view-state'
import { documentUrl, installDocumentLinks } from '../links'
import { disposePptxSlide, openPptxPresentation, PPTX_MAX_ZOOM, PPTX_MIN_ZOOM, PPTX_ZOOM_STEP } from './pptx-engine'
import type { VisualPreviewProps } from '../types'
import { useVisualScroll } from '../use-visual-scroll'
import { waitForReferenceView } from '@/lib/wait-for-view'
import { useOfficeTextReference } from '../../references/office/use-office-text'
import type { OfficeReferenceView } from '../../references/office/channel'
import { intersection } from '../../references/region-geometry'
import { OfficeLoadingState } from './OfficeLoadingState'

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const pdfjsOptions = () => ({
  moduleUrl: new URL(import.meta.env.BASE_URL + 'pdfjs/pdf.min.mjs', window.location.href).href,
  workerUrl: new URL(import.meta.env.BASE_URL + 'pdfjs/pdf.worker.min.mjs', window.location.href).href
})

const PptxThumbnail = memo(function PptxThumbnail({ presentation, pageIndex, selected, active, scrollRoot, onSelectPage }: {
  presentation: PresentationData
  pageIndex: number
  selected: boolean
  active: boolean
  scrollRoot: HTMLElement | null
  onSelectPage: (pageNumber: number) => void
}) {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const mountRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [width, setWidth] = useState(0)

  useEffect(() => {
    const button = buttonRef.current
    if (button === null || scrollRoot === null || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => setVisible(entries.some(entry => entry.isIntersecting)),
      { root: scrollRoot, rootMargin: '200px 0px' }
    )
    observer.observe(button)
    return () => observer.disconnect()
  }, [scrollRoot])

  useEffect(() => {
    const button = buttonRef.current
    if (button === null) return
    const measure = () => setWidth(Math.max(0, button.clientWidth - 12))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(button)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const button = buttonRef.current
    if (selected && active && button !== null && typeof button.scrollIntoView === 'function') button.scrollIntoView({ block: 'nearest' })
  }, [selected, active])

  const scale = width > 0 ? width / presentation.width : 0
  const hasScale = scale > 0
  // scale 仅用于外层 CSS transform，缩略图列宽变化不应销毁并重建幻灯片 DOM。
  useEffect(() => {
    const mount = mountRef.current
    if (!active || !visible || !hasScale || mount === null) return
    let handle: SlideHandle | undefined
    try {
      handle = renderSlide(presentation, presentation.slides[pageIndex], { pdfjs: pdfjsOptions() })
      mount.append(handle.element)
      void handle.ready.catch(() => { /* 缩略图单页失败不打断主画布阅读。 */ })
    } catch { /* 缩略图异常保持占位框。 */ }
    return () => {
      if (handle !== undefined) disposePptxSlide(handle)
      mount.replaceChildren()
    }
  }, [active, visible, presentation, pageIndex, hasScale])

  return (
    <button
      ref={buttonRef}
      type="button"
      aria-current={selected ? 'page' : undefined}
      aria-label={`第 ${pageIndex + 1} 张幻灯片`}
      data-pptx-thumbnail={pageIndex + 1}
      className={selected
        ? 'flex w-full flex-col items-center gap-1 rounded-lg border border-border bg-muted p-1.5 text-xs text-foreground outline-none transition-colors'
        : 'flex w-full flex-col items-center gap-1 rounded-lg border border-transparent p-1.5 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted/60 hover:text-foreground'}
      onClick={() => onSelectPage(pageIndex + 1)}
    >
      <div
        className="relative w-full overflow-hidden rounded-xs bg-white shadow-xs ring-1 ring-black/5"
        style={{ aspectRatio: `${presentation.width} / ${presentation.height}` }}
      >
        <div
          className="pointer-events-none absolute top-0 left-0 origin-top-left select-none [&_*]:[scrollbar-width:none] [&_*::-webkit-scrollbar]:hidden"
          style={{ width: presentation.width, height: presentation.height, transform: `scale(${scale})` }}
        >
          <div ref={mountRef} />
        </div>
      </div>
      <span className="tabular-nums">{pageIndex + 1}</span>
    </button>
  )
})

export default function PptxPreview({ buffer, name, tabId, active, loadingElapsed, onOpenUrl, referenceView, referenceControls, onReferenceAction }: VisualPreviewProps) {
  const saved = useFileViewStateStore<FileViewState | undefined>(state => state.views[tabId])
  const [loaded, setLoaded] = useState<{ buffer: ArrayBuffer; presentation: PresentationData } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [renderError, setRenderError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [revision, setRevision] = useState(0)
  const [pageInput, setPageInput] = useState(String(saved?.page ?? 1))
  const [size, setSize] = useState({ width: 0, height: 0 })
  const mount = useRef<HTMLDivElement>(null)
  const slideFrameRef = useRef<HTMLDivElement>(null)
  const slideTransformRef = useRef<HTMLDivElement>(null)
  const [thumbnailRoot, setThumbnailRoot] = useState<HTMLElement | null>(null)
  const drawn = useRef<{ presentation: PresentationData; page: number; element: HTMLElement } | null>(null)
  const currentOpenUrl = useRef(onOpenUrl); currentOpenUrl.current = onOpenUrl
  const { ref: viewport, onScroll, restore } = useVisualScroll(tabId, active, ready)
  const presentation = loaded?.buffer === buffer ? loaded.presentation : null
  const pageCount = presentation?.slides.length ?? 0
  const page = Math.min(Math.max(1, saved?.page ?? 1), Math.max(1, pageCount))
  // views.zoom与图片/PDF共用倍率语义；PPTX的100%表示Zcode的适配比例。
  const zoomPercent = Math.min(PPTX_MAX_ZOOM, Math.max(PPTX_MIN_ZOOM, Math.round((saved?.zoom ?? 1) * 100)))
  const measurable = size.width > 0 && size.height > 0
  const scale = presentation === null || !measurable ? 1 : Math.min(Math.max(1, size.width - 32) / presentation.width, Math.max(1, size.height - 32) / presentation.height) * zoomPercent / 100
  const scaleContextRef = useRef({ presentation, zoomPercent, measurable })
  scaleContextRef.current = { presentation, zoomPercent, measurable }

  useEffect(() => {
    let cancelled = false
    setLoaded(null)
    setLoadError(null)
    setRenderError(null)
    setWarning(null)
    setReady(false)
    void openPptxPresentation(buffer).then(presentation => {
      if (!cancelled) setLoaded({ buffer, presentation })
    }, error => { if (!cancelled) setLoadError(message(error)) })
    // ZIP解析没有公开取消API；迟到模型只能解除引用，不能提交到下一份buffer。
    return () => { cancelled = true }
  }, [buffer])

  useLayoutEffect(() => {
    if (!active) return
    const element = viewport.current!
    let timer: ReturnType<typeof setTimeout> | null = null
    const measure = () => {
      const width = element.clientWidth, height = element.clientHeight
      if (width <= 0 || height <= 0) return
      const current = scaleContextRef.current
      if (!current.measurable) {
        setSize(previous => previous.width === width && previous.height === height ? previous : { width, height })
        return
      }
      // 拖拽分栏宽度时直写幻灯片舞台的尺寸与 CSS transform，停顿后再同步 state，避免逐帧重渲染主组件与缩略图列表。
      if (current.presentation !== null) {
        const liveScale = Math.min(Math.max(1, width - 32) / current.presentation.width, Math.max(1, height - 32) / current.presentation.height) * current.zoomPercent / 100
        if (slideFrameRef.current !== null) {
          slideFrameRef.current.style.width = `${current.presentation.width * liveScale}px`
          slideFrameRef.current.style.height = `${current.presentation.height * liveScale}px`
          slideFrameRef.current.dataset.pptxScale = String(liveScale)
        }
        if (slideTransformRef.current !== null) {
          slideTransformRef.current.style.transform = `scale(${liveScale})`
        }
      }
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        const latestW = element.clientWidth, latestH = element.clientHeight
        if (latestW > 0 && latestH > 0) {
          setSize(previous => previous.width === latestW && previous.height === latestH ? previous : { width: latestW, height: latestH })
        }
      }, 150)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      if (timer !== null) clearTimeout(timer)
      observer.disconnect()
    }
  }, [active, viewport])

  const goToPage = useCallback((target: number) => {
    const next = Math.min(Math.max(1, Math.round(target)), Math.max(1, pageCount))
    useFileViewStateStore.getState().setView(tabId, { page: next, scrollTop: 0, scrollLeft: 0 })
    setPageInput(String(next))
  }, [pageCount, tabId])
  useEffect(() => { setPageInput(String(page)) }, [page])

  useEffect(() => {
    setReady(false)
    if (!active || presentation === null || pageCount === 0 || !measurable) return
    const element = mount.current!
    let cancelled = false
    let handle: SlideHandle | undefined
    const showError = (error: unknown) => { if (!cancelled) setRenderError(message(error)) }
    const showWarning = (error: unknown) => { if (!cancelled) setWarning(message(error)) }
    const onResourceError = (event: Event) => {
      if (event.target instanceof Element && ['img', 'image', 'audio', 'video'].includes(event.target.tagName.toLowerCase())) showWarning('部分图片或媒体未能加载')
    }
    const resetInternalScroll = (event: Event) => {
      if (event.target instanceof HTMLElement && event.target !== element && (event.target.scrollTop !== 0 || event.target.scrollLeft !== 0)) { event.target.scrollTop = 0; event.target.scrollLeft = 0 }
    }
    const offLinks = installDocumentLinks(element, url => currentOpenUrl.current(url))
    element.addEventListener('error', onResourceError, true)
    element.addEventListener('scroll', resetInternalScroll, true)
    setRenderError(null)
    setWarning(null)
    try {
      handle = renderSlide(presentation, presentation.slides[page - 1], {
        pdfjs: pdfjsOptions(),
        onNavigate: target => {
          if (cancelled) return
          if (target.slideIndex !== undefined) goToPage(target.slideIndex + 1)
          else if (target.url !== undefined) { const url = documentUrl(target.url); if (url !== null) currentOpenUrl.current(url) }
        },
        onNodeError: (_nodeId, error) => showWarning(error)
      })
      const slideElement = handle.element
      element.append(slideElement)
      void handle.ready.then(() => {
        if (cancelled) return
        drawn.current = { presentation, page, element: slideElement }
        setRevision(value => value + 1)
        setReady(true)
        return document.fonts.ready.then(() => { if (!cancelled) restore() })
      }).catch(showError)
    } catch (error) { showError(error) }
    return () => {
      cancelled = true
      drawn.current = null
      setReady(false)
      offLinks()
      element.removeEventListener('error', onResourceError, true)
      element.removeEventListener('scroll', resetInternalScroll, true)
      if (handle !== undefined) disposePptxSlide(handle)
      element.replaceChildren()
    }
  }, [active, presentation, page, pageCount, measurable, goToPage, restore])

  const rendered = drawn.current
  const isDrawn = ready && rendered !== null && rendered.presentation === presentation && rendered.page === page && rendered.element.isConnected
  const slide = useRef({ page, isDrawn, revision }); slide.current = { page, isDrawn, revision }
  const measure: NonNullable<OfficeReferenceView['measureSlide']> = async (signal, target) => {
    if (target !== undefined && target.page !== slide.current.page) {
      if (target.page > pageCount) throw new Error('原幻灯片页码不可用')
      goToPage(target.page)
    }
    const mounted = await waitForReferenceView(() => {
      const current = slide.current, node = mount.current?.closest<HTMLElement>('[data-pptx-slide]')
      if (current.isDrawn && node && (target === undefined || target.page === current.page) && node.getBoundingClientRect().width > 0)
        return { ...current, node }
    }, signal)
    if (target !== undefined && viewport.current !== null) {
      const scroll = viewport.current, bounds = scroll.getBoundingClientRect(), rect = mounted.node.getBoundingClientRect()
      scroll.scrollBy({ left: rect.left + (target.x + target.width / 2) * rect.width - bounds.left - bounds.width / 2,
        top: rect.top + (target.y + target.height / 2) * rect.height - bounds.top - bounds.height / 2 })
    }
    signal.throwIfAborted()
    if (!slide.current.isDrawn || slide.current.revision !== mounted.revision || !mounted.node.isConnected) throw new Error('幻灯片已变化')
    const { x, y, width, height } = mounted.node.getBoundingClientRect()
    const bounds = { x, y, width, height }
    const visible = viewport.current && intersection(bounds, viewport.current.getBoundingClientRect())
    if (!visible) throw new Error('请滚动到要引用的幻灯片区域')
    return { page: mounted.page, revision: mounted.revision, bounds, visible, width: innerWidth, height: innerHeight }
  }
  const objectAt = (range: Range, excerpt: string) => {
    if (!isDrawn) return
    const slideNode = mount.current?.closest<HTMLElement>('[data-pptx-slide]')
    const current = presentation.slides.at(page - 1)
    if (current === undefined || slideNode == null) return
    const bounds = slideNode.getBoundingClientRect(), selected = range.getBoundingClientRect()
    if (bounds.width === 0 || bounds.height === 0 || selected.width === 0 || selected.height === 0) return
    const xScale = bounds.width / presentation.width, yScale = bounds.height / presentation.height
    // 只索引当前页，避免把尚未浏览的幻灯片展开。实际选区须落在唯一对象内。
    const matches = searchPresentation({ ...presentation, slides: [current] }, excerpt, { matchCase: true }).filter(match => {
      const { x, y, w, h } = match.bounds
      return selected.left >= bounds.left + x * xScale - 1 && selected.right <= bounds.left + (x + w) * xScale + 1 &&
        selected.top >= bounds.top + y * yScale - 1 && selected.bottom <= bounds.top + (y + h) * yScale + 1
    })
    if (matches.length !== 1) return
    const match = matches[0]
    if (match.nodeId !== '' && match.nodePath.length <= 512) return match.nodePath
  }
  const highlight = useOfficeTextReference(referenceView, active, 'slide-text', () =>
    isDrawn && drawn.current !== null ? { node: drawn.current.element, page } : undefined, { goToPage, measure, objectAt })
  const commitPage = () => {
    const parsed = Number.parseInt(pageInput.trim(), 10)
    if (Number.isNaN(parsed)) setPageInput(String(page))
    else goToPage(parsed)
  }
  const setZoom = (percent: number) => useFileViewStateStore.getState().setView(tabId, { zoom: Math.min(PPTX_MAX_ZOOM, Math.max(PPTX_MIN_ZOOM, percent)) / 100 })
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLElement && (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA' || event.target.isContentEditable)) return
    if (pageCount === 0) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); goToPage(page + (event.key === 'ArrowLeft' ? -1 : 1)) }
  }
  const error = loadError ?? renderError
  return <div className="relative flex h-full min-h-0 gap-2 bg-muted/30 p-2" tabIndex={0} onKeyDown={onKeyDown} aria-label={'PPTX 幻灯片：' + name} data-pptx-preview data-pptx-ready={active && ready}>
    {referenceView !== undefined && <style>{highlight}</style>}
    {presentation === null && error === null && (
      <OfficeLoadingState name={name} scopeKey={tabId} initialElapsedMs={loadingElapsed} label="正在解析幻灯片" className="pointer-events-none absolute inset-0 z-20" />
    )}
    {presentation !== null && pageCount > 0 && (
      <aside ref={setThumbnailRoot} aria-label="幻灯片缩略图" data-pptx-thumbnails className="scrollbar-native w-24 shrink-0 overflow-y-auto rounded-lg border border-border bg-card p-2 shadow-xs sm:w-28">
        <div className="flex flex-col gap-2">
          {Array.from({ length: pageCount }, (_, index) => (
            <PptxThumbnail
              key={index}
              presentation={presentation}
              pageIndex={index}
              selected={index + 1 === page}
              active={active}
              scrollRoot={thumbnailRoot}
              onSelectPage={goToPage}
            />
          ))}
        </div>
      </aside>
    )}
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      {error !== null && <p role="alert" className="shrink-0 px-3 py-2 text-sm text-destructive">无法预览幻灯片：{error}</p>}
      {warning !== null && <p role="status" className="shrink-0 px-3 py-2 text-xs text-muted-foreground">部分内容未能呈现：{warning}</p>}
      <div ref={viewport} onScroll={onScroll} className="scrollbar-native min-h-0 flex-1 overflow-auto rounded-lg" data-pptx-viewport>
        {presentation === null ? null : pageCount === 0 ? <p className="p-3 text-sm text-muted-foreground">此演示文稿没有幻灯片</p> : <div className="grid min-h-full min-w-full place-items-center p-4">
          <div ref={slideFrameRef} className="relative shrink-0 overflow-hidden bg-white shadow-sm ring-1 ring-black/5 [&_*]:[scrollbar-width:none] [&_*::-webkit-scrollbar]:hidden" style={{ width: presentation.width * scale, height: presentation.height * scale }} data-pptx-slide data-pptx-page={page} data-pptx-scale={scale}>
            <div ref={slideTransformRef} className="absolute top-0 left-0 origin-top-left" style={{ width: presentation.width, height: presentation.height, transform: `scale(${scale})` }}><div ref={mount} data-pptx-surface className="select-text" /></div>
          </div>
        </div>}
      </div>
      <div className="flex h-11 shrink-0 flex-nowrap items-center justify-center gap-1.5 overflow-x-auto rounded-lg border border-border bg-card px-3 py-1 text-sm shadow-xs" aria-label="幻灯片控件">
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          <Hint tip="上一张幻灯片"><Button variant="ghost" size="icon" aria-label="上一张幻灯片" disabled={pageCount === 0 || page <= 1} onClick={() => goToPage(page - 1)}><ChevronLeft className="size-4.5" /></Button></Hint>
          <Input size="xs" className="h-7 w-9 shrink-0 rounded-md px-1 text-sm md:text-sm" aria-label="幻灯片页码" inputMode="numeric" value={pageInput} disabled={pageCount === 0} onChange={event => setPageInput(event.target.value)} onBlur={commitPage} onKeyDown={event => { if (event.key === 'Enter') { commitPage(); event.currentTarget.blur() } }} />
          <span className="shrink-0 px-0.5 text-sm whitespace-nowrap tabular-nums text-muted-foreground">/ {pageCount}</span>
          <Hint tip="下一张幻灯片"><Button variant="ghost" size="icon" aria-label="下一张幻灯片" disabled={pageCount === 0 || page >= pageCount} onClick={() => goToPage(page + 1)}><ChevronRight className="size-4.5" /></Button></Hint>
        </div>
        <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          <Hint tip="缩小幻灯片"><Button variant="ghost" size="icon" aria-label="缩小幻灯片" disabled={pageCount === 0 || zoomPercent <= PPTX_MIN_ZOOM} onClick={() => setZoom(zoomPercent - PPTX_ZOOM_STEP)}><ZoomOut className="size-4.5" /></Button></Hint>
          <Hint tip="适配幻灯片"><Button variant="ghost" size="default" aria-label="适配幻灯片" disabled={pageCount === 0} onClick={() => setZoom(100)}><span className="min-w-11 text-center text-sm tabular-nums">{zoomPercent}%</span></Button></Hint>
          <Hint tip="放大幻灯片"><Button variant="ghost" size="icon" aria-label="放大幻灯片" disabled={pageCount === 0 || zoomPercent >= PPTX_MAX_ZOOM} onClick={() => setZoom(zoomPercent + PPTX_ZOOM_STEP)}><ZoomIn className="size-4.5" /></Button></Hint>
        </div>
        {(referenceControls?.quote?.enabled || referenceControls?.region?.enabled) && <>
          <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />
          <div className="flex shrink-0 flex-nowrap items-center gap-1">
            {referenceControls.quote?.enabled && (
              <Hint tip={referenceControls.quote.label}>
                <Button variant="ghost" size="icon" aria-label={referenceControls.quote.label} disabled={referenceControls.quote.busy} onPointerDown={event => event.preventDefault()} onClick={() => onReferenceAction?.('quote')}>
                  <IconQuote className="size-4.5" />
                </Button>
              </Hint>
            )}
            {referenceControls.region?.enabled && (
              <Hint tip={referenceControls.region.label}>
                <Button variant="ghost" size="icon" aria-label={referenceControls.region.label} disabled={referenceControls.region.busy || referenceControls.region.picking} onClick={() => onReferenceAction?.('region')}>
                  <IconCrop className="size-4.5" />
                </Button>
              </Hint>
            )}
          </div>
        </>}
      </div>
    </div>
  </div>
}
