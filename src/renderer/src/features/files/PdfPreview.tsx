/** react-pdf与PDF.js同版；隐藏卸载活动Page，文档与文字层交由库管理。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Crop, ImageIcon, Quote, ZoomIn, ZoomOut } from 'lucide-react'
import { Document, Page, pdfjs } from 'react-pdf'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import 'react-pdf/dist/Page/TextLayer.css'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Hint } from '@/components/Hint'
import { useFilePreviewStore, type Preview } from '@/stores/file-preview'
import { useVisualScroll } from './visual/use-visual-scroll'
import { fileReferenceDigest } from '@/lib/files/reference-identity'
import { waitForReferenceView } from '@/lib/files/reference-views'
import { useFileReference } from './references/FileReferenceContext'
import { SelectionActionPill } from './references/SelectionActionPill'
import { readSurfaceSelection, readTextSurface } from './references/text/dom-text'
import { findQuotedText, selectedText } from './references/text/text-reference'
import { useTextHighlight } from './references/text/use-text-highlight'
import { RegionReference, type RegionReferenceHandle } from './references/RegionReference'
import { uniqueWordPage, uniqueWordRange } from './references/office/word-text'
import type { TextReferenceTarget } from '@shared/workspace-context'

pdfjs.GlobalWorkerOptions.workerSrc = new URL(import.meta.env.BASE_URL + 'pdfjs/pdf.worker.min.mjs', window.location.href).href
const options = {
  enableXfa: false, isEvalSupported: false, useSystemFonts: true, maxImageSize: 40_000_000,
  cMapUrl: new URL(import.meta.env.BASE_URL + 'pdfjs/cmaps/', window.location.href).href,
  cMapPacked: true,
  standardFontDataUrl: new URL(import.meta.env.BASE_URL + 'pdfjs/standard_fonts/', window.location.href).href,
  wasmUrl: new URL(import.meta.env.BASE_URL + 'pdfjs/wasm/', window.location.href).href
}

function pagePosition(range: Range, canvas: HTMLCanvasElement) {
  const box = range.getBoundingClientRect(), page = canvas.getBoundingClientRect()
  if (box.width === 0 || page.width === 0 || page.height === 0) return
  const x = (box.left + box.width / 2 - page.left) / page.width
  const y = (box.top + box.height / 2 - page.top) / page.height
  if (x >= 0 && x <= 1 && y >= 0 && y <= 1) return { x, y }
}

function findPdfRange(layer: HTMLElement, canvas: HTMLCanvasElement, target: TextReferenceTarget, excerpt: string) {
  const surface = readTextSurface(layer), position = target.position
  const near = (range: Range) => {
    const actual = pagePosition(range, canvas)
    return actual !== undefined && position !== undefined &&
      Math.abs(actual.x - position.x) <= 0.03 && Math.abs(actual.y - position.y) <= 0.012
  }
  // 重建的文字层可能调整字距或节点分段，原文和页内位置必须同时对应。
  if (position === undefined || excerpt === '') return
  let match: Range | undefined, count = 0
  for (let from = surface.text.indexOf(excerpt); from !== -1; from = surface.text.indexOf(excerpt, from + 1)) {
    if (++count > 64) throw new Error('同页有过多相同文字，请重新选取')
    const range = surface.range(from, from + excerpt.length)
    if (range === undefined || !near(range)) continue
    if (match !== undefined) return
    match = range
  }
  return match
}

export default function PdfPreview({ url, tabId, active = true, derived = false }: { url: string; tabId?: string; active?: boolean; derived?: boolean }) {
  // 换版文件拥有新的Document代次；旧文件异步完成不能写入新文件页数与尺寸。
  return <PdfDocumentPreview key={url} url={url} tabId={tabId} active={active} derived={derived} />
}

function PdfDocumentPreview({ url, tabId, active, derived }: { url: string; tabId?: string; active: boolean; derived: boolean }) {
  const generation = useRef(tabId === undefined ? undefined : (useFilePreviewStore.getState().byTab[tabId] as Preview | undefined)?.generation).current
  const saved = useFilePreviewStore(state => tabId === undefined ? undefined : state.views[tabId])
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null)
  const [localPage, setLocalPage] = useState(1)
  const [localZoom, setLocalZoom] = useState(1)
  const [width, setWidth] = useState(0)
  const [natural, setNatural] = useState<{ page: number; width: number; height: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const page = saved?.page ?? localPage, zoom = saved?.zoom ?? localZoom
  const [pageDraft, setPageDraft] = useState(String(page))
  useEffect(() => { setPageDraft(String(page)) }, [page])
  const setPage = (value: number) => { setLocalPage(value); if (tabId !== undefined) useFilePreviewStore.getState().setView(tabId, { page: value }, generation) }
  const setZoom = (value: number) => { setLocalZoom(value); if (tabId !== undefined) useFilePreviewStore.getState().setView(tabId, { zoom: value }, generation) }
  useEffect(() => {
    const node = viewport.current!
    const measure = () => { if (node.clientWidth > 0) setWidth(node.clientWidth) }
    const observer = new ResizeObserver(measure); observer.observe(node); measure()
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (document === null || !active) return
    let current = true
    setNatural(null); setError(null)
    void document.getPage(page).then(value => {
      if (current) { const size = value.getViewport({ scale: 1 }); setNatural({ page, width: size.width, height: size.height }) }
    }, (cause: unknown) => { if (current) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => { current = false }
  }, [document, page, active])
  const scale = natural === null ? 1 : Math.max(0.1, (width - 24) / natural.width) * zoom
  const pixels = natural === null ? 0 : natural.width * natural.height * scale ** 2 * window.devicePixelRatio ** 2
  const ready = active && width > 0 && natural?.page === page && pixels <= 40_000_000
  const renderGeneration = useMemo(() => crypto.randomUUID(), [page, scale, active])
  const latestRender = useRef(renderGeneration); latestRender.current = renderGeneration
  const [rendered, setRendered] = useState<string | null>(null)
  const [textRendered, setTextRendered] = useState<string | null>(null)
  // react-pdf 会在回调身份变化时重绘。普通父层刷新需要保留已核实的文本节点。
  const onPaint = useCallback(() => {
    if (latestRender.current === renderGeneration) setRendered(renderGeneration)
  }, [renderGeneration])
  const onPaintText = useCallback(() => {
    if (latestRender.current === renderGeneration) setTextRendered(renderGeneration)
  }, [renderGeneration])
  const [rendering, setRendering] = useState<string>()
  const canvas = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    if (!derived) return
    const controller = new AbortController()
    void fetch(url, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('无法核实保真分页画面')
      const digest = await fileReferenceDigest(await response.arrayBuffer())
      if (!controller.signal.aborted) setRendering(digest)
    }).catch(() => { /* 核验失败保留普通阅读。 */ })
    return () => controller.abort()
  }, [url, derived])
  // 元数据就绪并不等于Canvas已有高度；占位/隐藏/像素预算拒绝期间不能把旧滚动夹成0后保存。
  const scroll = useVisualScroll(tabId ?? '', active, ready && rendered === renderGeneration)
  const highlight = useTextHighlight(active)
  const currentPage = useRef({ page, rendered, textRendered, renderGeneration })
  currentPage.current = { page, rendered, textRendered, renderGeneration }
  const textLayer = () => {
    const state = currentPage.current
    return state.rendered === state.renderGeneration && state.textRendered === state.renderGeneration
      ? viewport.current?.querySelector<HTMLElement>('.react-pdf__Page__textContent') ?? undefined : undefined
  }
  const quote = useFileReference('pdf-text', active, async (target, signal, material) => {
    if (derived && target.kind === 'office-text' && target.uniqueWordText && material.alternateWordMode && material.sameContent) {
      if (document === null) throw new Error('保真分页尚未就绪')
      const matchPage = await uniqueWordPage(document, material.excerpt, signal)
      if (matchPage === undefined) throw new Error('保真分页无法核实唯一文字位置')
      if (currentPage.current.page !== matchPage) setPage(matchPage)
      let placed = false
      const range = await waitForReferenceView(() => {
        if (currentPage.current.page !== matchPage) return
        const layer = textLayer()
        if (layer?.closest('.react-pdf__Page')?.getAttribute('data-page-number') !== String(matchPage)) return
        const surface = readTextSurface(layer)
        const match = uniqueWordRange(surface.text, material.excerpt)
        if (match === undefined) throw new Error('保真分页文字层无法核实')
        const range = surface.range(match.from, match.to)
        const container = viewport.current
        if (range === undefined || container === null) return
        const position = range.getBoundingClientRect(), visible = container.getBoundingClientRect()
        if (position.width === 0 || position.height === 0) return
        if (!placed) {
          placed = true
          container.scrollBy({ top: position.top - visible.top - (visible.height - position.height) / 2,
            left: position.left - visible.left - (visible.width - position.width) / 2 })
          return
        }
        if (position.bottom > visible.top && position.top < visible.bottom && position.right > visible.left && position.left < visible.right)
          return range
      }, signal)
      signal.throwIfAborted()
      highlight.show(range, [], undefined, false)
      return 'exact'
    }
    if (target.kind !== 'pdf-text' || target.rendering !== rendering) throw new Error('原 PDF 版面无法核实')
    const pdf = document
    if (pdf === null || target.line > pdf.numPages) throw new Error('原 PDF 页码不可用')
    setPage(target.line)
    let lastRead = -Infinity
    const frame = await waitForReferenceView(() => {
      const layer = currentPage.current.page === target.line ? textLayer() : undefined
      const bitmap = canvas.current
      if (layer === undefined || bitmap === null || layer.closest('.react-pdf__Page')?.getAttribute('data-page-number') !== String(target.line)) return
      if (target.position === undefined) return { layer, bitmap, match: undefined }
      const now = performance.now()
      if (now - lastRead < 50) return
      lastRead = now
      const match = findPdfRange(layer, bitmap, target, material.excerpt)
      if (match !== undefined) return { layer, bitmap, match }
    }, signal)
    let selected = frame.match
    if (selected === undefined) {
      const surface = readTextSurface(frame.layer)
      const range = await findQuotedText(surface.text, target, material.excerpt, true, signal)
      selected = surface.range(range.from, range.to)
    }
    if (selected === undefined || !frame.layer.isConnected || textLayer() !== frame.layer || frame.bitmap !== canvas.current)
      throw new Error('PDF 文字层已变化')
    const others = material.together?.others.flatMap(peer => {
      if (peer.target.kind !== 'pdf-text') return []
      return findPdfRange(frame.layer, frame.bitmap, peer.target, peer.excerpt) ?? []
    })
    highlight.show(selected, others, material.together?.lifetime)
    return 'exact'
  })
  const [pillAnchor, setPillAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  const regionRef = useRef<RegionReferenceHandle | null>(null)
  const [regionState, setRegionState] = useState<{ enabled: boolean; busy: boolean; picking: boolean; error?: string }>({ enabled: false, busy: false, picking: false })
  const addText = () => void quote.submit(async signal => {
    const layer = textLayer(), selection = layer && readSurfaceSelection(layer)
    if (!selection) throw new Error('请在本页选择文字，扫描件可框选区域')
    const position = canvas.current === null ? undefined : pagePosition(selection.range, canvas.current)
    const { target, excerpt } = await selectedText(selection.text, selection.start, selection.end, 'pdf-text', page, page)
    const uniqueWordText = derived && rendering !== undefined && document !== null &&
      await uniqueWordPage(document, excerpt, signal).catch(() => undefined) === page
    signal.throwIfAborted()
    return { target: { ...target, position, ...(rendering !== undefined && { rendering }), ...(uniqueWordText && { uniqueWordText: true as const }) }, excerpt, check: () => {
      if (currentPage.current.page !== page) throw new Error('PDF 页面已切换')
      // 文字层可能在同页重新排版。已固定的纯文字仍归这份文件，新的选区才使采集失效。
      const current = textLayer()
      const latest = current && readSurfaceSelection(current)
      if (latest && (latest.start !== selection.start || latest.end !== selection.end || latest.text !== selection.text))
        throw new Error('PDF 选区已变化')
    } }
  }).then(ok => { if (ok) setPillAnchor(null) })
  const measureTextSelection = useCallback(() => {
    if (!active || !quote.enabled || (derived && rendering === undefined) || regionState.picking) { setPillAnchor(null); return }
    const layer = textLayer(), selection = layer && readSurfaceSelection(layer)
    if (!selection) { setPillAnchor(null); return }
    const rect = selection.range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) { setPillAnchor(null); return }
    setPillAnchor({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
  }, [active, derived, quote.enabled, regionState.picking, rendering])
  useEffect(() => {
    if (!active || regionState.picking) setPillAnchor(null)
  }, [active, page, regionState.picking])
  return <div className="relative flex h-full min-h-0 flex-col gap-2 bg-muted/30 p-2" onKeyDown={event => {
    if (!active || event.target instanceof HTMLInputElement) return
    if (event.key === 'ArrowLeft' && page > 1) { event.preventDefault(); setPage(page - 1) }
    if (event.key === 'ArrowRight' && document !== null && page < document.numPages) { event.preventDefault(); setPage(page + 1) }
  }}>
    {quote.enabled && <style>{highlight.css}</style>}
    <RegionReference active={active && (!derived || rendering !== undefined)} surface="pdf" hideTrigger handleRef={regionRef} onStateChange={setRegionState} readText={() => {
      const layer = textLayer(), selection = layer && readSurfaceSelection(layer)
      if (selection) return { excerpt: selection.text.slice(selection.start, selection.end), rects: Array.from(selection.range.getClientRects()) }
    }} showPage={number => {
      if (document === null || number > document.numPages) throw new Error('原 PDF 页码不可用')
      setPage(number)
    }} getFrame={() => {
      if (!ready || rendered !== renderGeneration || canvas.current === null || viewport.current === null) return
      return { source: canvas.current, viewport: viewport.current, page, revision: renderGeneration, rendering }
    }} />
    {error !== null && <p role="alert" className="p-3 text-sm text-destructive">{error}</p>}
    {regionState.error !== undefined && <p role="alert" className="px-3 py-1 text-xs text-destructive">{regionState.error}</p>}
    {pixels > 40_000_000 && <p role="alert" className="p-3 text-sm">页面像素超过预览预算，请缩小倍率或用系统打开。</p>}
    {/* 预留滚动条位置，避免 Canvas/加载占位交替改变 clientWidth，再反向触发缩放重绘。 */}
    <div ref={node => { viewport.current = node; scroll.ref.current = node }}
      onScroll={() => { scroll.onScroll(); if (pillAnchor !== null) setPillAnchor(null) }}
      onPointerUp={() => requestAnimationFrame(measureTextSelection)}
      onKeyUp={() => requestAnimationFrame(measureTextSelection)}
      className="scrollbar-native scrollbar-gutter-stable min-h-0 flex-1 overflow-auto rounded-lg p-3 select-text" data-pdf-viewport>
      <Document file={url} options={options} onLoadSuccess={value => { setDocument(value); if (page > value.numPages) setPage(value.numPages) }} onLoadError={cause => setError(cause.message)} loading={<p role="status" className="text-sm">正在加载PDF…</p>}>
        {ready && <Page key={page} pageNumber={page} scale={scale} canvasRef={canvas} renderAnnotationLayer={false} renderTextLayer loading={<p role="status" className="text-sm">正在加载页面…</p>}
          onRenderSuccess={onPaint}
          onRenderTextLayerSuccess={onPaintText}
          onRenderError={cause => setError(cause.message)} />}
      </Document>
    </div>
    <div className="flex h-11 shrink-0 flex-nowrap items-center justify-center gap-1.5 overflow-x-auto rounded-lg border border-border bg-card px-3 py-1 text-sm shadow-xs" data-pdf-toolbar>
      <div role="group" aria-label="PDF页面与缩放" className="flex shrink-0 flex-nowrap items-center gap-1">
        <Hint tip="上一页"><Button variant="ghost" size="icon" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft className="size-4.5" /></Button></Hint>
        <Input size="xs" aria-label="PDF页码" className="h-7 w-9 shrink-0 rounded-md px-1 text-sm md:text-sm" type="number" min={1} max={document?.numPages ?? 1} value={pageDraft} onBlur={() => setPageDraft(String(page))} onChange={event => {
          setPageDraft(event.target.value)
          const value = Number(event.target.value)
          if (Number.isInteger(value) && value >= 1 && document !== null && value <= document.numPages) setPage(value)
        }} />
        <span className="shrink-0 px-0.5 text-sm whitespace-nowrap tabular-nums text-muted-foreground">/ {document?.numPages ?? '…'}</span>
        <Hint tip="下一页"><Button variant="ghost" size="icon" aria-label="下一页" disabled={document === null || page >= document.numPages} onClick={() => setPage(page + 1)}><ChevronRight className="size-4.5" /></Button></Hint>
        <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />
        <Hint tip="缩小"><Button variant="ghost" size="icon" aria-label="缩小" disabled={zoom <= 0.25} onClick={() => setZoom(Math.max(0.25, zoom - 0.25))}><ZoomOut className="size-4.5" /></Button></Hint>
        <Hint tip="相对适配宽度的倍率，点击恢复100%"><Button variant="ghost" size="default" aria-label="适配" onClick={() => setZoom(1)}><span className="min-w-11 text-center text-sm tabular-nums">{Math.round(zoom * 100)}%</span></Button></Hint>
        <Hint tip="放大"><Button variant="ghost" size="icon" aria-label="放大" disabled={zoom >= 3} onClick={() => setZoom(Math.min(3, zoom + 0.25))}><ZoomIn className="size-4.5" /></Button></Hint>
        {regionState.enabled && <>
          <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />
          <Hint tip="框选引用">
            <Button variant="ghost" size="icon" aria-label="框选引用" disabled={regionState.busy || regionState.picking || (derived && rendering === undefined)}
              onClick={() => { setPillAnchor(null); regionRef.current?.start() }}>
              <Crop className="size-4.5" />
            </Button>
          </Hint>
        </>}
      </div>
    </div>
    {active && quote.enabled && (
      <SelectionActionPill
        anchor={pillAnchor}
        error={quote.error}
        actions={[
          { key: 'quote-text', label: '引用', icon: <Quote className="size-3.5" />, disabled: quote.busy || (derived && rendering === undefined), onClick: addText },
          { key: 'quote-pic', label: '引用并配图', icon: <ImageIcon className="size-3.5" />, disabled: regionState.busy || regionState.picking || (derived && rendering === undefined), onClick: () => { setPillAnchor(null); regionRef.current?.textPicture() } }
        ]}
      />
    )}
  </div>
}
