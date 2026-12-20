/** PPTX只在独立leaf里交第三方绘制；隐藏释放页资源，懒页模型与本tab阅读状态继续保留。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react'
import { IconCrop, IconQuote } from '@tabler/icons-react'
import { renderSlide, searchPresentation } from '@aiden0z/pptx-renderer/browser'
import type { PresentationData, SlideHandle } from '@aiden0z/pptx-renderer'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { useFileViewStateStore, type FileViewState } from '@/stores/file-view-state'
import { documentUrl, installDocumentLinks } from './links'
import { disposePptxSlide, openPptxPresentation, PPTX_MAX_ZOOM, PPTX_MIN_ZOOM, PPTX_ZOOM_STEP } from './pptx-engine'
import type { VisualPreviewProps } from './types'
import { useVisualScroll } from './use-visual-scroll'
import { waitForReferenceView } from '@/lib/wait-for-view'
import { useOfficeTextReference } from '../references/office/use-office-text'
import type { OfficeReferenceView } from '../references/office/channel'
import { intersection } from '../references/region-geometry'

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export default function PptxPreview({ buffer, name, tabId, active, onOpenUrl, referenceView, referenceControls, onReferenceAction }: VisualPreviewProps) {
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
    const measure = () => { if (element.clientWidth > 0 && element.clientHeight > 0) setSize({ width: element.clientWidth, height: element.clientHeight }) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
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
        pdfjs: {
          moduleUrl: new URL(import.meta.env.BASE_URL + 'pdfjs/pdf.min.mjs', window.location.href).href,
          workerUrl: new URL(import.meta.env.BASE_URL + 'pdfjs/pdf.worker.min.mjs', window.location.href).href
        },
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
  return <div className="relative flex h-full min-h-0 flex-col" tabIndex={0} onKeyDown={onKeyDown} aria-label={'PPTX 幻灯片：' + name} data-pptx-preview data-pptx-ready={active && ready}>
    {referenceView !== undefined && <style>{highlight}</style>}
    {error !== null && <p role="alert" className="shrink-0 px-3 py-2 text-sm text-destructive">无法预览幻灯片：{error}</p>}
    {warning !== null && <p role="status" className="shrink-0 px-3 py-2 text-xs text-muted-foreground">部分内容未能呈现：{warning}</p>}
    <div ref={viewport} onScroll={onScroll} className="scroll-fade-xy scroll-fade-edges min-h-0 flex-1 overflow-auto" data-pptx-viewport>
      {presentation === null ? error === null && <p role="status" className="p-3 text-sm text-muted-foreground">正在解析幻灯片…</p> : pageCount === 0 ? <p className="p-3 text-sm text-muted-foreground">此演示文稿没有幻灯片</p> : <div className="grid min-h-full min-w-full place-items-center p-4 pb-16">
        <div className="relative shrink-0 overflow-hidden bg-white [&_*]:[scrollbar-width:none] [&_*::-webkit-scrollbar]:hidden" style={{ width: presentation.width * scale, height: presentation.height * scale }} data-pptx-slide data-pptx-page={page} data-pptx-scale={scale}>
          <div className="absolute top-0 left-0 origin-top-left" style={{ width: presentation.width, height: presentation.height, transform: `scale(${scale})` }}><div ref={mount} data-pptx-surface /></div>
        </div>
      </div>}
    </div>
    <div className="popover-glass absolute inset-x-3 bottom-3 z-10 flex flex-nowrap items-center gap-1 overflow-hidden rounded-xl bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10" aria-label="幻灯片控件">
      <div className="flex min-w-0 flex-nowrap items-center gap-1">
        <Hint tip="上一张幻灯片"><Button variant="ghost" size="icon-sm" aria-label="上一张幻灯片" disabled={pageCount === 0 || page <= 1} onClick={() => goToPage(page - 1)}><ChevronLeft /></Button></Hint>
        <Input size="xs" className="h-7 w-10 shrink-0 px-1 text-center tabular-nums" aria-label="幻灯片页码" inputMode="numeric" value={pageInput} disabled={pageCount === 0} onChange={event => setPageInput(event.target.value)} onBlur={commitPage} onKeyDown={event => { if (event.key === 'Enter') { commitPage(); event.currentTarget.blur() } }} />
        <span className="shrink-0 text-xs whitespace-nowrap tabular-nums text-muted-foreground">/ {pageCount}</span>
        <Hint tip="下一张幻灯片"><Button variant="ghost" size="icon-sm" aria-label="下一张幻灯片" disabled={pageCount === 0 || page >= pageCount} onClick={() => goToPage(page + 1)}><ChevronRight /></Button></Hint>
      </div>
      <Separator orientation="vertical" className="my-1.5" />
      <div className="flex min-w-0 flex-nowrap items-center gap-1">
        <Hint tip="缩小幻灯片"><Button variant="ghost" size="icon-sm" aria-label="缩小幻灯片" disabled={pageCount === 0 || zoomPercent <= PPTX_MIN_ZOOM} onClick={() => setZoom(zoomPercent - PPTX_ZOOM_STEP)}><ZoomOut /></Button></Hint>
        <Hint tip="适配幻灯片"><Button variant="ghost" size="sm" aria-label="适配幻灯片" disabled={pageCount === 0} onClick={() => setZoom(100)}><span className="min-w-10 text-center tabular-nums">{zoomPercent}%</span></Button></Hint>
        <Hint tip="放大幻灯片"><Button variant="ghost" size="icon-sm" aria-label="放大幻灯片" disabled={pageCount === 0 || zoomPercent >= PPTX_MAX_ZOOM} onClick={() => setZoom(zoomPercent + PPTX_ZOOM_STEP)}><ZoomIn /></Button></Hint>
      </div>
      {(referenceControls?.quote?.enabled || referenceControls?.region?.enabled) && (
        <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-1">
          {referenceControls.quote?.enabled && (
            <Hint tip={referenceControls.quote.label}>
              <Button variant="ghost" size="icon-sm" aria-label={referenceControls.quote.label} disabled={referenceControls.quote.busy} onClick={() => onReferenceAction?.('quote')}>
                <IconQuote />
              </Button>
            </Hint>
          )}
          {referenceControls.region?.enabled && (
            <Hint tip={referenceControls.region.label}>
              <Button variant="ghost" size="icon-sm" aria-label={referenceControls.region.label} disabled={referenceControls.region.busy || referenceControls.region.picking} onClick={() => onReferenceAction?.('region')}>
                <IconCrop />
              </Button>
            </Hint>
          )}
        </div>
      )}
    </div>
  </div>
}
