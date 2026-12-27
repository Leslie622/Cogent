/** Office沙箱的唯一父桥；MessagePort绑定本次frame/文件，外部文档不能调用主窗IPC或扩大读取范围。 */
import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFilePreviewStore, type FileViewState } from '@/stores/file-preview'
import { documentUrl } from '../links'
import type { OfficeReferenceControls, VisualPreviewProps } from '../types'
import { OfficeReferenceClient, officeMaterial, officeTarget } from '../../references/office/channel'
import { FileReferenceContext, useFileReference } from '../../references/FileReferenceContext'
import { SheetReferenceReview } from '../../references/office/sheet-review'
import { RegionReference, type RegionReferenceHandle } from '../../references/RegionReference'
import { measureSlideRegion } from '../../references/office/slide-capture'
import { waitForReferenceView } from '@/lib/wait-for-view'
import { readFileLoadingElapsed } from '@/components/FileLoadingIcon'
import { OfficeLoadingState } from './OfficeLoadingState'

export type OfficeKind = 'docx' | 'pptx' | 'xlsx'
/** 开发态也把查看器放到另一个 loopback 源：生产是 cogent-document://，不能因 DEV 与主窗同源而让文档摸到 window.cogent。 */
function devFrameSource(): string | null {
  const url = new URL('/office-preview.html', window.location.href)
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  else if (url.hostname === '127.0.0.1') url.hostname = 'localhost'
  else if (url.hostname === '::1' || url.hostname === '[::1]') url.hostname = '127.0.0.1'
  else return null
  return url.href
}
export function OfficeFrame(props: VisualPreviewProps & { kind: OfficeKind }) {
  const generation = useMemo(() => crypto.randomUUID(), [props.buffer])
  return <FrameDocument key={generation} {...props} />
}
/** 工作簿在独立来源中解析，模块 Worker 从相同的文档来源加载。 */
export function XlsxFrame(props: VisualPreviewProps) { return <OfficeFrame {...props} kind="xlsx" /> }
function FrameDocument(props: VisualPreviewProps & { kind: OfficeKind }) {
  const frame = useRef<HTMLIFrameElement>(null), port = useRef<MessagePort | null>(null)
  const readyPort = useRef<MessagePort | null>(null)
  const [client] = useState(() => new OfficeReferenceClient(() => port.current))
  const referenceContext = useContext(FileReferenceContext)
  const latest = useRef(props); latest.current = props
  const [failure, setFailure] = useState(false)
  const [frameReady, setFrameReady] = useState(false)
  const view = useFilePreviewStore.getState().views[props.tabId]
  const initial = useRef(view)
  const kind = props.kind === 'xlsx' ? 'cells' : props.kind === 'docx' ? 'office-text' : 'slide-text'
  const [officeReady, setOfficeReady] = useState(false)
  const regionRef = useRef<RegionReferenceHandle | null>(null)
  const sheetStartRef = useRef<(() => void) | null>(null)
  const [regionState, setRegionState] = useState<{ enabled: boolean; busy: boolean; picking: boolean; error?: string }>({ enabled: false, busy: false, picking: false })
  const [sheetState, setSheetState] = useState<{ enabled: boolean; busy: boolean }>({ enabled: false, busy: false })
  const quote = useFileReference(kind, props.active && !failure && officeReady, async (target, signal, material) => {
    await waitForReferenceView(() => port.current !== null && readyPort.current === port.current ? true : undefined, signal)
    if (kind === 'office-text' && target.kind === 'pdf-text' && target.uniqueWordText && material.alternateWordMode && material.sameContent) {
      await client.request({ method: 'reveal-word-text', excerpt: material.excerpt }, signal)
      return 'exact'
    }
    const value = officeTarget(target)
    if (value?.kind !== kind) throw new Error('文档选区类型不匹配')
    const excerpt = value.kind === 'cells' && value.displayLength !== undefined ? material.excerpt.slice(0, value.displayLength) : material.excerpt
    await client.request({ method: 'reveal', target: value, excerpt }, signal)
    return 'exact'
  })
  const add = () => void quote.submit(async signal => {
    const owner = port.current
    const material = officeMaterial(await client.request({ method: 'read' }, signal))
    if (material.target.kind !== kind) throw new Error('文档选区类型不匹配')
    return { ...material, check: () => {
      if (owner !== port.current) throw new Error('文档预览已变化')
    } }
  })
  const latestAdd = useRef(add); latestAdd.current = add
  const controlsPayload = useMemo<OfficeReferenceControls>(() => props.kind === 'xlsx'
    ? { quote: { enabled: sheetState.enabled, busy: sheetState.busy, label: '引用所选单元格' } }
    : {
      quote: { enabled: quote.enabled, busy: quote.busy, label: '引用所选文字' },
      ...(props.kind === 'pptx' ? { region: { enabled: regionState.enabled, busy: regionState.busy, picking: regionState.picking, label: '框选引用' } } : {})
    }, [props.kind, quote.busy, quote.enabled, regionState.busy, regionState.enabled, regionState.picking, sheetState.busy, sheetState.enabled])
  const latestControls = useRef(controlsPayload); latestControls.current = controlsPayload
  const source = import.meta.env.DEV ? devFrameSource() : 'cogent-document://preview/office-preview.html'
  useLayoutEffect(() => {
    const element = frame.current
    if (source === null || element === null) return
    let disposed = false
    const fail = (): void => {
      client.close(); port.current?.close(); port.current = null; readyPort.current = null
      if (!disposed) { setFailure(true); setOfficeReady(false) }
    }
    const deadline = window.setTimeout(fail, 15_000)
    const appearance = (): void => port.current?.postMessage({
      type: 'appearance',
      className: document.documentElement.className,
      style: document.documentElement.style.cssText,
      popoverGlass: document.documentElement.getAttribute('data-popover-glass')
    })
    const observer = new MutationObserver(appearance)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-popover-glass'] })
    let bridged = false
    const start = (): void => {
      if (disposed) return
      // 一次挂载只建一次桥；文档自行 reload 不能借新的 load 事件重取 MessagePort。
      if (bridged) { fail(); return }
      bridged = true
      port.current?.close()
      const channel = new MessageChannel()
      port.current = channel.port1
      let sent = false
      channel.port1.onmessage = event => {
        if (port.current !== channel.port1 || event.data === null || typeof event.data !== 'object') return
        const data = event.data as Record<string, unknown>
        if (data.type === 'ready' && !sent) {
          sent = true
          window.clearTimeout(deadline)
          appearance()
          const bytes = latest.current.buffer.slice(0)
          const loadingElapsed = readFileLoadingElapsed(latest.current.tabId, latest.current.name)
          channel.port1.postMessage({
            type: 'document',
            kind: latest.current.kind,
            name: latest.current.name,
            buffer: bytes,
            view: initial.current,
            active: latest.current.active,
            ...(loadingElapsed !== undefined ? { loadingElapsed } : {})
          }, [bytes])
          if (!disposed) setFrameReady(true)
        } else if (data.type === 'view' && data.view !== null && typeof data.view === 'object') {
          const patch: FileViewState = {}
          for (const [key, value] of Object.entries(data.view)) {
            if (key === 'sheet' || key === 'range') { if (typeof value === 'string' && value.length <= 256) Object.assign(patch, { [key]: value }); continue }
            if (!['page', 'zoom', 'scrollTop', 'scrollLeft', 'renderScrollTop', 'renderScrollLeft'].includes(key)) continue
            if (value === null && key === 'zoom') patch.zoom = null
            else if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9) Object.assign(patch, { [key]: value })
          }
          useFilePreviewStore.getState().setView(latest.current.tabId, patch)
        } else if (data.type === 'reference-ready' && sent) {
          readyPort.current = channel.port1
          setOfficeReady(true)
          channel.port1.postMessage({ type: 'reference-controls', ...latestControls.current })
        } else if (data.type === 'reference-action' && sent && latest.current.active) {
          if (data.action === 'quote') {
            if (latest.current.kind === 'xlsx') sheetStartRef.current?.()
            else latestAdd.current()
          } else if (data.action === 'region' && latest.current.kind === 'pptx') {
            regionRef.current?.start()
          }
        }
        else if (data.type === 'reference-result' && sent && latest.current.active) client.receive(data)
        else if (data.type === 'open' && typeof data.url === 'string') {
          const url = documentUrl(data.url)
          if (url !== null) latest.current.onOpenUrl(url)
        }
      }
      element.contentWindow!.postMessage({ type: 'cogent-office-connect' }, '*', [channel.port2])
    }
    element.addEventListener('load', start)
    const flush = (): void => port.current?.postMessage({ type: 'flush' })
    window.addEventListener('workspace:save-view-state', flush)
    return () => {
      disposed = true; client.close(); window.clearTimeout(deadline); observer.disconnect()
      element.removeEventListener('load', start); window.removeEventListener('workspace:save-view-state', flush)
      port.current?.close(); port.current = null; readyPort.current = null
    }
  }, [source, client, failure])
  useLayoutEffect(() => {
    if (!props.active) client.close()
    port.current?.postMessage({ type: 'active', active: props.active })
  }, [props.active, client])
  useLayoutEffect(() => {
    if (officeReady && readyPort.current !== null) {
      readyPort.current.postMessage({ type: 'reference-controls', ...controlsPayload })
    }
  }, [officeReady, controlsPayload])
  if (source === null) return <p role="alert" className="p-3 text-sm">开发模式下请使用 localhost 或 127.0.0.1 打开页面，文档预览需要独立源</p>
  const activeError = props.kind === 'xlsx' ? undefined : (quote.error ?? regionState.error)
  return <div className="relative flex h-full min-h-0 min-w-0 flex-col" data-office-sandbox>
    {props.kind === 'xlsx' && (
      <SheetReferenceReview quote={quote} preview={referenceContext?.preview} getPort={() => port.current} hideTrigger startRef={sheetStartRef} onStateChange={setSheetState} read={async signal =>
        officeMaterial(await client.request({ method: 'read' }, signal))} />
    )}
    {props.kind === 'pptx' && <RegionReference active={props.active && !failure && officeReady} surface="slide" hideTrigger handleRef={regionRef} onStateChange={setRegionState} measure={async (signal, target) => {
      await waitForReferenceView(() => port.current !== null && readyPort.current === port.current ? true : undefined, signal)
      const element = frame.current, owner = port.current, leaseId = referenceContext?.preview.leaseId
      if (element === null || owner === null || leaseId == null) throw new Error('幻灯片尚未就绪')
      return measureSlideRegion(client, element, leaseId, () => {
        if (frame.current !== element || !element.isConnected || port.current !== owner || !latest.current.active)
          throw new Error('幻灯片视图已退出')
      }, signal, target)
    }} />}
    {failure && <p role="alert" className="p-3 text-sm">文档沙箱加载失败，请重新打开文件</p>}
    {!failure && <iframe ref={frame} name={'office-' + props.tabId} src={source}
      // DOCX/PPTX 保持 opaque；XLSX 的模块 Worker 需要真实 origin 才能加载 cogent-document 资产。
      // 该 origin 只提供本查看器的 HTML/资产、无 preload/Node，CSP 仍禁外联，且与主窗不同源。
      sandbox={props.kind === 'xlsx' ? 'allow-scripts allow-same-origin' : 'allow-scripts'} allow="" referrerPolicy="no-referrer" title={props.name} className="min-h-0 w-full flex-1 border-0" onError={() => setFailure(true)} />}
    {!failure && !frameReady && (
      <OfficeLoadingState name={props.name} scopeKey={props.tabId} label="正在准备文档视图" className="pointer-events-none absolute inset-0 z-20 bg-muted/30" />
    )}
    {!failure && activeError !== undefined && (
      <div role="alert" className="popover-glass absolute right-3 bottom-12 z-20 max-w-[min(calc(100%-24px),24rem)] truncate rounded-lg bg-popover px-3 py-1 text-xs text-destructive shadow-md ring-1 ring-destructive/20">
        {activeError}
      </div>
    )}
  </div>
}
