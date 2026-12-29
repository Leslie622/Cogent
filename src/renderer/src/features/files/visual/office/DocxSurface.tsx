/** DOCX 以独立 Shadow DOM 根排版后提交；第三方解析不可取消，旧代次始终只能清理自己的 DOM。 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { renderAsync, type Options } from 'docx-preview'
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react'
import { IconQuote } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Separator } from '@/components/ui/separator'
import { useFileViewStateStore, type FileViewState } from '@/stores/file-view-state'
import { installDocumentLinks } from '../links'
import { randomVisualId } from '../opaque-id'
import { sanitizeDocxStyles } from './docx-style-guard'
import { useOfficeTextReference } from '../../references/office/use-office-text'
import { useVisualScroll } from '../use-visual-scroll'
import LegacyDocPreview from './LegacyDocPreview'
import { OfficeLoadingState } from './OfficeLoadingState'
import type { VisualPreviewProps } from '../types'
const DOCX_OPTIONS = {
  breakPages: true, experimental: true,
  ignoreFonts: false, ignoreHeight: false, ignoreWidth: false,
  // 0.4.0 的此默认值保留独立 section 及其 pgMar，不能为了额外分页合并同尺寸页面。
  ignoreLastRenderedPageBreak: true,
  inWrapper: true, renderAltChunks: false, renderChanges: false, renderComments: false,
  renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true,
  useBase64URL: true, debug: false,
} satisfies Partial<Options>
interface RenderedDocument { buffer: ArrayBuffer; pages: HTMLElement[] }
interface NaturalSize { width: number; height: number; available: number }

const BASE_SHADOW_CSS = [
  ':where(a[href]) { color: inherit; text-decoration: none; }',
  ':where(a[href]:not([href^="#"]):not([href=""])) { text-decoration: underline; text-decoration-thickness: 0.06em; text-underline-offset: 0.14em; }',
  'span[class$="-tab-stop"] { white-space: nowrap; }'
].join('\n')

function reconcileDocxTabStops(shadow: ShadowRoot, paper: HTMLElement | null): void {
  if (paper === null) return
  const tabs = [...shadow.querySelectorAll<HTMLElement>('span[class$="-tab-stop"]')]
  if (tabs.length === 0) return

  const prevTransform = paper.style.transform
  paper.style.transform = 'none'
  try {
    const probe = document.createElement('div')
    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;width:100pt;height:0'
    shadow.append(probe)
    const probePx = probe.getBoundingClientRect().width
    probe.remove()
    // JSDOM 无真实布局盒时跳过宽度重算，避免写入无效的 0pt。
    if (!(probePx > 0)) return
    const ptPerPx = 100 / probePx

    const paragraphs = new Set<HTMLElement>()
    for (const tab of tabs) {
      const p = tab.closest('p')
      if (p !== null) paragraphs.add(p)
      if (!tab.dataset.cogentLeader) {
        if (tab.style.textDecorationStyle === 'dotted') tab.dataset.cogentLeader = 'dotted'
        else if (tab.style.textDecoration.includes('underline')) tab.dataset.cogentLeader = 'solid'
      }
      if (!tab.dataset.cogentTabSeen && tab.style.wordSpacing && tab.style.wordSpacing !== 'normal') {
        tab.dataset.cogentTabSeen = '1'
      }
    }

    for (const p of paragraphs) {
      const pRect = p.getBoundingClientRect()
      if (!(pRect.width > 0)) continue
      const pTabs = [...p.querySelectorAll<HTMLElement>('span[class$="-tab-stop"]')]
      if (pTabs.length === 0) continue

      const pCs = getComputedStyle(p)
      const contentRight = pRect.right - parseFloat(pCs.paddingRight || '0') - parseFloat(pCs.borderRightWidth || '0')
      const last = pTabs[pTabs.length - 1]
      const isToc = p.querySelector('a[href^="#_Toc"], a[href^="#"]') !== null && /^\s*(?:\d+|[ivxlcdm]+)\s*$/i.test((last.nextSibling?.textContent ?? p.lastChild?.textContent ?? '').trim())

      for (const tab of pTabs) {
        tab.style.wordSpacing = 'normal'
        tab.style.display = 'inline-block'
        tab.style.width = '0px'
        tab.textContent = '\u00a0'
      }

      for (let i = 0; i < pTabs.length; i++) {
        const tab = pTabs[i]
        const tabRect = tab.getBoundingClientRect()
        if (i < pTabs.length - 1) {
          tab.style.width = '12pt'
          tab.style.borderBottom = ''
          continue
        }
        const range = document.createRange()
        if (p.lastChild !== null) {
          range.setStartAfter(tab)
          range.setEndAfter(p.lastChild)
        }
        const trailRect = p.lastChild !== null ? range.getBoundingClientRect() : tabRect
        range.detach()
        const trailText = (p.lastChild !== null ? (tab.parentElement === p ? (tab.nextSibling?.textContent ?? '') : (tab.nextSibling?.textContent ?? p.lastChild.textContent ?? '')) : '').trim()
        const looksRightAligned = isToc || Boolean(tab.dataset.cogentLeader) || /TOC/i.test(p.className) || (pTabs.length === 1 && trailText.length > 0 && trailText.length <= 10)
        const availPx = Math.floor(contentRight - tabRect.left - trailRect.width - 3)
        if (looksRightAligned) {
          const widthPx = Math.max(4, availPx)
          tab.style.width = `${(widthPx * ptPerPx).toFixed(2)}pt`
          tab.style.verticalAlign = 'baseline'
          const leader = tab.dataset.cogentLeader || (isToc ? 'dotted' : '')
          if (leader === 'dotted') {
            tab.style.textDecoration = 'none'
            tab.style.borderBottom = '1px dotted currentColor'
            tab.style.height = '0.85em'
          } else if (leader === 'solid') {
            tab.style.textDecoration = 'none'
            tab.style.borderBottom = '1px solid currentColor'
            tab.style.height = '0.85em'
          } else {
            tab.style.borderBottom = ''
          }
        } else {
          const cappedPx = Math.max(4, Math.min(24, availPx))
          tab.style.width = `${(cappedPx * ptPerPx).toFixed(2)}pt`
          tab.style.borderBottom = ''
        }
      }
    }
  } finally {
    paper.style.transform = prevTransform
  }
}

export default function DocxPreview(props: VisualPreviewProps) {
  return /\.doc$/i.test(props.name)
    ? <LegacyDocPreview {...props} />
    : <ModernDocxPreview {...props} />
}

function ModernDocxPreview(props: VisualPreviewProps) {
  const { buffer, name, tabId, active, referenceControls, onReferenceAction } = props
  const latest = useRef(props); latest.current = props
  const [requested, setRequested] = useState<ArrayBuffer | null>(active ? buffer : null)
  const [rendered, setRendered] = useState<RenderedDocument | null>(null)
  const [failure, setFailure] = useState<{ buffer: ArrayBuffer; message: string } | null>(null)
  const [natural, setNatural] = useState<NaturalSize>({ width: 0, height: 0, available: 0 })
  const host = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const scaledFrame = useRef<HTMLDivElement>(null)
  const zoomLabel = useRef<HTMLSpanElement>(null)
  const ready = rendered?.buffer === buffer
  useOfficeTextReference(props.referenceView, active, 'office-text', () => {
    const node = host.current?.firstElementChild?.shadowRoot?.lastElementChild
    return ready && node instanceof HTMLElement ? { node, page: 1, paragraph: true } : undefined
  })
  const saved = useFileViewStateStore((state): FileViewState | undefined => state.views[tabId])
  const zoom = saved?.zoom ?? null
  const fit = natural.width > 0 && natural.available > 0 ? Math.min(1, natural.available / natural.width) : 1
  const scale = zoom ?? fit
  const scroll = useVisualScroll(tabId, active, ready)
  const runtime = useRef({ rendered, scale, zoom, natural }); runtime.current = { rendered, scale, zoom, natural }

  useEffect(() => { if (active) setRequested(buffer) }, [active, buffer])
  useEffect(() => {
    if (requested === null) return
    let current = true
    let removeLinks: (() => void) | undefined
    const container = host.current!
    const root = document.createElement('div')
    const styles = document.createElement('div'), body = document.createElement('div')
    const className = 'cogent-docx-' + randomVisualId()
    root.dataset.docxDocument = className
    // 文档样式只作用于本树：docx-preview 把文档属性原样拼进 CSS，`}` 能逃出选择器；Shadow DOM 让逃逸出的
    // body/:root 等规则匹配不到任何节点。用 open 模式：CSS 隔离与 closed 等价，closed 只是藏起 element.shadowRoot，
    // 文档内容没有脚本能力，藏起来只会让产品探针与 DevTools 看不到正文。
    const shadow = root.attachShadow({ mode: 'open' })
    shadow.append(styles, body)
    const clear = (): void => { body.replaceChildren(); styles.replaceChildren(); root.replaceChildren(); root.remove() }
    container.replaceChildren()
    setRendered(null); setFailure(null)
    void renderAsync(requested, body, styles, { ...DOCX_OPTIONS, className }).then(() => {
      if (!current || latest.current.buffer !== requested) { clear(); return }
      // Shadow DOM 拦不住 CSS 自己发起的请求：去掉 @import 与非 data: 的 url()，图片与嵌入字体均为 data:。
      sanitizeDocxStyles(shadow)
      const baseStyle = document.createElement('style')
      baseStyle.dataset.cogentDocxBase = '1'
      baseStyle.textContent = BASE_SHADOW_CSS
      styles.prepend(baseStyle)
      const wrapper = body.querySelector<HTMLElement>('.' + className + '-wrapper')
      if (wrapper !== null) {
        wrapper.style.padding = '0'
        wrapper.style.background = 'transparent'
        wrapper.style.width = 'max-content'
      }
      removeLinks = installDocumentLinks(shadow, url => latest.current.onOpenUrl(url))
      container.replaceChildren(root)
      reconcileDocxTabStops(shadow, content.current)
      setRendered({ buffer: requested, pages: [...body.querySelectorAll<HTMLElement>('section.' + className)] })
    }).catch((error: unknown) => {
      clear()
      if (current && latest.current.buffer === requested) {
        setFailure({ buffer: requested, message: error instanceof Error ? error.message : String(error) })
      }
    })
    return () => {
      current = false
      removeLinks?.()
      clear()
    }
  }, [requested])

  useLayoutEffect(() => {
    if (!active || !ready) return
    let current = true
    let viewportTimer: ReturnType<typeof setTimeout> | null = null
    const viewport = scroll.ref.current!, paper = content.current!
    const shadow = host.current?.firstElementChild?.shadowRoot ?? null
    let syncingTabs = false
    const syncTabs = (): void => {
      if (!current || syncingTabs || shadow === null) return
      syncingTabs = true
      try { reconcileDocxTabStops(shadow, paper) }
      finally { observerTabs?.takeRecords(); syncingTabs = false }
    }
    const measurePaper = (): void => {
      syncTabs()
      if (!current || viewport.clientWidth === 0 || paper.offsetWidth === 0 || paper.offsetHeight === 0) return
      const next = { width: paper.offsetWidth, height: paper.offsetHeight, available: viewport.clientWidth - 24 }
      setNatural(previous => previous.width === next.width && previous.height === next.height && previous.available === next.available ? previous : next)
    }
    // 视口宽度变化（拖拽面板/侧栏）不改变文档纸张本身几何，严禁在此重跑 reconcileDocxTabStops；
    // 适配模式下直接写缩放容器样式并防抖回写 state，做到拖拽 0 次 React 重渲染与 0 次制表位回流。
    const measureViewport = (): void => {
      if (!current || viewport.clientWidth === 0) return
      const available = viewport.clientWidth - 24
      const state = runtime.current
      if (state.natural.width === 0 || state.natural.available === 0) {
        if (paper.offsetWidth === 0 || paper.offsetHeight === 0) return
        const next = { width: paper.offsetWidth, height: paper.offsetHeight, available }
        setNatural(previous => previous.width === next.width && previous.height === next.height && previous.available === next.available ? previous : next)
        return
      }
      if (state.zoom === null) {
        const liveScale = Math.min(1, available / state.natural.width)
        if (scaledFrame.current !== null) {
          scaledFrame.current.style.width = `${state.natural.width * liveScale}px`
          scaledFrame.current.style.height = `${state.natural.height * liveScale}px`
        }
        paper.style.transform = `scale(${liveScale})`
        if (zoomLabel.current !== null) zoomLabel.current.textContent = `${Math.round(liveScale * 100)}%`
      }
      if (viewportTimer !== null) clearTimeout(viewportTimer)
      viewportTimer = setTimeout(() => {
        viewportTimer = null
        if (!current || viewport.clientWidth === 0) return
        const latestAvailable = viewport.clientWidth - 24
        setNatural(previous => previous.available === latestAvailable ? previous : { ...previous, available: latestAvailable })
      }, 150)
    }
    const observerTabs = shadow === null ? null : new MutationObserver(() => {
      if (!syncingTabs) syncTabs()
    })
    if (observerTabs !== null && shadow !== null) observerTabs.observe(shadow, { subtree: true, attributes: true, attributeFilter: ['style'] })
    measurePaper()
    const observer = new ResizeObserver(entries => {
      const paperChanged = entries.length === 0 || entries.some(entry => entry.target === paper)
      if (paperChanged) measurePaper()
      else measureViewport()
    })
    observer.observe(viewport); observer.observe(paper)
    // 嵌入字体被样式加入后才会开始加载；字体就绪须按真实尺寸重新适配，而非沿用占位字体宽度。
    const fonts = (document as Partial<Pick<Document, 'fonts'>>).fonts
    if (fonts !== undefined) void fonts.ready.then(measurePaper, measurePaper)
    return () => {
      current = false
      if (viewportTimer !== null) clearTimeout(viewportTimer)
      observer.disconnect()
      observerTabs?.disconnect()
    }
  }, [active, ready, rendered, scroll.ref])

  useLayoutEffect(() => {
    if (!active || !ready) return
    scroll.restore()
  }, [active, ready, zoom, natural.height, scroll.restore])

  const saveScroll = (): void => {
    scroll.onScroll()
    const state = runtime.current
    if (!active || state.rendered?.buffer !== buffer) return
    const viewport = scroll.ref.current!
    const top = viewport.getBoundingClientRect().top
    const pages = state.rendered.pages
    const index = pages.findIndex(page => page.getBoundingClientRect().bottom > top + 1)
    if (index >= 0) useFileViewStateStore.getState().setView(tabId, { page: index + 1 })
  }
  const pageCount = ready ? rendered.pages.length : 0
  const page = Math.min(Math.max(1, saved?.page ?? 1), Math.max(1, pageCount))
  const navigate = (target: number): void => {
    const viewport = scroll.ref.current!, paper = rendered!.pages[target - 1]
    viewport.scrollTop += paper.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    useFileViewStateStore.getState().setView(tabId, { page: target })
    scroll.onScroll()
  }
  const setZoom = (value: number | null): void => useFileViewStateStore.getState().setView(tabId, { zoom: value })
  const error = failure?.buffer === buffer ? failure.message : null
  return <div className="relative flex h-full min-h-0 min-w-0 flex-col gap-2 bg-muted/30 p-2" data-visual-docx aria-label={name} aria-busy={!ready && error === null}>
    {!ready && error === null && (
      <OfficeLoadingState name={name} scopeKey={tabId} initialElapsedMs={props.loadingElapsed} label="正在渲染文档" className="pointer-events-none absolute inset-0 z-20" />
    )}
    {error !== null && <p role="alert" className="break-words p-3 text-sm">无法预览 {name}：{error}</p>}
    <div ref={scroll.ref} onScroll={saveScroll} className="scrollbar-native min-h-0 min-w-0 flex-1 overflow-auto rounded-lg p-3" aria-hidden={!ready}>
      <div ref={scaledFrame} className="relative mx-auto" data-docx-scaled-frame style={ready && natural.width > 0 ? { width: natural.width * scale, height: natural.height * scale } : undefined}>
        <div ref={content} data-docx-content className="w-max select-text" style={ready && natural.width > 0 ? { position: 'absolute', left: 0, top: 0, transform: `scale(${scale})`, transformOrigin: 'top left' } : undefined}>
          <div ref={host} />
        </div>
      </div>
    </div>
    <div className="flex h-11 shrink-0 flex-nowrap items-center justify-center gap-1.5 overflow-x-auto rounded-lg border border-border bg-card px-3 py-1 text-sm shadow-xs" aria-label="文档控件">
      <div className="flex shrink-0 flex-nowrap items-center gap-1">
        <Hint tip="上一页"><Button variant="ghost" size="icon" aria-label="上一页" disabled={!ready || page <= 1} onClick={() => navigate(page - 1)}><ChevronLeft className="size-4.5" /></Button></Hint>
        <span className="shrink-0 px-1 text-sm whitespace-nowrap tabular-nums text-muted-foreground" aria-label="文档页码">{page} / {pageCount || '…'}</span>
        <Hint tip="下一页"><Button variant="ghost" size="icon" aria-label="下一页" disabled={!ready || page >= pageCount} onClick={() => navigate(page + 1)}><ChevronRight className="size-4.5" /></Button></Hint>
      </div>
      <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />
      <div className="flex shrink-0 flex-nowrap items-center gap-1">
        <Hint tip="缩小"><Button variant="ghost" size="icon" aria-label="缩小" onClick={() => setZoom(Math.max(0.1, scale - 0.25))}><ZoomOut className="size-4.5" /></Button></Hint>
        <Hint tip="适配"><Button variant="ghost" size="default" aria-label="适配" onClick={() => setZoom(null)}><span ref={zoomLabel} className="min-w-11 text-center text-sm tabular-nums">{Math.round(scale * 100)}%</span></Button></Hint>
        <Hint tip="放大"><Button variant="ghost" size="icon" aria-label="放大" onClick={() => setZoom(Math.min(4, scale + 0.25))}><ZoomIn className="size-4.5" /></Button></Hint>
      </div>
      {referenceControls?.quote?.enabled && <>
        <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />
        <Hint tip={referenceControls.quote.label}>
          <Button variant="ghost" size="icon" aria-label={referenceControls.quote.label} disabled={referenceControls.quote.busy} onPointerDown={event => event.preventDefault()} onClick={() => onReferenceAction?.('quote')}>
            <IconQuote className="size-4.5" />
          </Button>
        </Hint>
      </>}
    </div>
  </div>
}
