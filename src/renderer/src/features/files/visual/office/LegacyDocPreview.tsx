/** 旧 .doc 沿用 Zcode 的现成 WASM/editor 查看链；解析器拒绝的文件明确失败，不另建转换服务。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DocxEditorViewer, setWasmSource, useDocxEditor, useDocxModel, type DocModel, type DocxPageVirtualizationOptions } from '@extend-ai/react-docx'
import wasmUrl from '@extend-ai/react-docx/docx_wasm_bg.wasm?url'
import { ZoomIn, ZoomOut } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Separator } from '@/components/ui/separator'
import { useFileViewStateStore, type FileViewState } from '@/stores/file-view-state'
import { installDocumentLinks } from '../links'
import { randomVisualId } from '../opaque-id'
import { useVisualScroll } from '../use-visual-scroll'
import { OfficeLoadingState } from './OfficeLoadingState'
import type { VisualPreviewProps } from '../types'

// WASM 源是一次性全局配置：挪到首次渲染 .doc 时执行（静态引入后模块顶层调用会先于
// 测试异步 mock 工厂解析，实测拿到真实现导致断言空转）；真实路径同样只在首个旧文档前置一次。
let wasmConfigured = false
function ensureWasmSource(): void {
  if (wasmConfigured) return
  wasmConfigured = true
  setWasmSource(wasmUrl)
}

export default function LegacyDocPreview(props: VisualPreviewProps) {
  // useDocxModel 自己取消旧 worker；新 buffer 仍须换掉只读取初始 starterModel 的 editor controller。
  const sourceKey = useMemo(() => randomVisualId(), [props.buffer])
  return <LegacyParser key={sourceKey} {...props} />
}

function LegacyParser(props: VisualPreviewProps) {
  ensureWasmSource()
  const [started, setStarted] = useState(props.active)
  useEffect(() => { if (props.active) setStarted(true) }, [props.active])
  const { model, error, isLoading } = useDocxModel(started ? props.buffer : undefined)
  if (error !== undefined) return <p role="alert" className="break-words p-3 text-sm">无法预览 {props.name}：{error.message}</p>
  if (model === undefined || isLoading) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-muted/30 p-2" data-visual-doc aria-busy="true">
        <OfficeLoadingState name={props.name} scopeKey={props.tabId} initialElapsedMs={props.loadingElapsed} label="正在解析文档" className="min-h-0 flex-1" />
      </div>
    )
  }
  return <LegacyDocument {...props} model={model} />
}

function LegacyDocument({ model, ...props }: VisualPreviewProps & { model: DocModel }) {
  const { active, name, tabId } = props
  const editor = useDocxEditor({ starterModel: model, initialFileName: name, initialDocumentTheme: 'light' })
  const saved = useFileViewStateStore((state): FileViewState | undefined => state.views[tabId])
  const zoom = saved?.zoom ?? null
  const scroll = useVisualScroll(tabId, active, true)
  const content = useRef<HTMLDivElement>(null)
  const latest = useRef(props); latest.current = props
  const [natural, setNatural] = useState({ width: 0, height: 0, available: 0 })
  const [pageCount, setPageCount] = useState(0)
  const fit = natural.width > 0 && natural.available > 0 ? Math.min(1, natural.available / natural.width) : 1
  const scale = zoom ?? fit
  // transform 不会改变原始布局坐标；必须把同一倍率交给虚拟列表，才能正确挂载末页。
  const pageVirtualization = useMemo<DocxPageVirtualizationOptions>(() => ({ zoomScale: scale }), [scale])
  useLayoutEffect(() => installDocumentLinks(content.current!, url => latest.current.onOpenUrl(url)), [])
  useLayoutEffect(() => {
    if (!active) return
    let current = true
    const viewport = scroll.ref.current!, paper = content.current!
    const measure = (): void => {
      if (!current || viewport.clientWidth === 0 || paper.offsetWidth === 0 || paper.offsetHeight === 0) return
      const next = { width: paper.offsetWidth, height: paper.offsetHeight, available: viewport.clientWidth - 24 }
      setNatural(previous => previous.width === next.width && previous.height === next.height && previous.available === next.available ? previous : next)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(viewport); observer.observe(paper)
    measure()
    const fonts = (document as Partial<Pick<Document, 'fonts'>>).fonts
    if (fonts !== undefined) void fonts.ready.then(measure, measure)
    return () => { current = false; observer.disconnect() }
  }, [active, scroll.ref])
  useLayoutEffect(() => { if (active) scroll.restore() }, [active, scale, pageCount, natural.height, scroll.restore])
  const onScroll = (): void => {
    scroll.onScroll()
    if (!active) return
    const viewport = scroll.ref.current!
    const top = viewport.getBoundingClientRect().top
    const first = [...content.current!.querySelectorAll<HTMLElement>('[data-docx-page-wrapper][data-docx-page-index]')]
      .find(page => page.getBoundingClientRect().bottom > top + 1)
    if (first !== undefined) useFileViewStateStore.getState().setView(tabId, { page: Number(first.dataset.docxPageIndex) + 1 })
  }
  const setZoom = (value: number | null): void => useFileViewStateStore.getState().setView(tabId, { zoom: value })
  return <div className="flex h-full min-h-0 min-w-0 flex-col gap-2 bg-muted/30 p-2" data-visual-doc aria-label={name}>
    <div ref={scroll.ref} onScroll={onScroll} className="scrollbar-native min-h-0 min-w-0 flex-1 overflow-auto rounded-lg p-3">
      <div className="relative mx-auto" data-doc-scaled-frame style={natural.width > 0 ? { width: natural.width * scale, height: natural.height * scale } : undefined}>
        <div ref={content} className="w-max select-text" data-doc-content style={natural.width > 0 ? { position: 'absolute', left: 0, top: 0, transform: `scale(${scale})`, transformOrigin: 'top left' } : undefined}>
          <DocxEditorViewer editor={editor} mode="read-only" pageGapBackgroundColor="transparent" pageVirtualization={pageVirtualization} onPageCountChange={setPageCount} />
        </div>
      </div>
    </div>
    <div className="flex h-11 shrink-0 flex-nowrap items-center justify-center gap-1.5 overflow-x-auto rounded-lg border border-border bg-card px-3 py-1 text-sm shadow-xs" aria-label="文档控件">
      <span className="shrink-0 px-1 text-sm whitespace-nowrap tabular-nums text-muted-foreground" aria-label="文档页码">{saved?.page ?? 1} / {pageCount || '…'}</span>
      <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />
      <div className="flex shrink-0 flex-nowrap items-center gap-1">
        <Hint tip="缩小"><Button variant="ghost" size="icon" aria-label="缩小" onClick={() => setZoom(Math.max(0.1, scale - 0.25))}><ZoomOut className="size-4.5" /></Button></Hint>
        <Hint tip="适配"><Button variant="ghost" size="default" aria-label="适配" onClick={() => setZoom(null)}><span className="min-w-11 text-center text-sm tabular-nums">{Math.round(scale * 100)}%</span></Button></Hint>
        <Hint tip="放大"><Button variant="ghost" size="icon" aria-label="放大" onClick={() => setZoom(Math.min(4, scale + 0.25))}><ZoomIn className="size-4.5" /></Button></Hint>
      </div>
    </div>
  </div>
}
