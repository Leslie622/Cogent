/** Office沙箱的唯一父桥；MessagePort绑定本次frame/文件，外部文档不能调用主窗IPC或扩大读取范围。 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useFilePreviewStore, type FileViewState } from '@/stores/file-preview'
import { documentUrl } from './links'
import type { VisualPreviewProps } from './types'

export type OfficeKind = 'docx' | 'pptx' | 'xlsx'
export function OfficeFrame(props: VisualPreviewProps & { kind: OfficeKind }) {
  const generation = useMemo(() => crypto.randomUUID(), [props.buffer])
  return <FrameDocument key={generation} {...props} />
}
/** XLSX 与 DOCX/PPTX 同一 opaque 沙箱：不可信工作簿不再在持有 window.cogent 的主窗解析。 */
export function XlsxFrame(props: VisualPreviewProps) { return <OfficeFrame {...props} kind="xlsx" /> }
function FrameDocument(props: VisualPreviewProps & { kind: OfficeKind }) {
  const frame = useRef<HTMLIFrameElement>(null), port = useRef<MessagePort | null>(null)
  const latest = useRef(props); latest.current = props
  const [failure, setFailure] = useState(false)
  const view = useFilePreviewStore.getState().views[props.tabId]
  const initial = useRef(view)
  useEffect(() => {
    const element = frame.current!
    let disposed = false
    const fail = (): void => { port.current?.close(); port.current = null; if (!disposed) setFailure(true) }
    const deadline = window.setTimeout(fail, 15_000)
    const appearance = (): void => port.current?.postMessage({ type: 'appearance', className: document.documentElement.className, style: document.documentElement.style.cssText })
    const observer = new MutationObserver(appearance)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })
    const start = (): void => {
      if (disposed) return
      port.current?.close()
      const channel = new MessageChannel()
      port.current = channel.port1
      let sent = false
      channel.port1.onmessage = event => {
        if (port.current !== channel.port1 || event.data === null || typeof event.data !== 'object') return
        const data = event.data as { type?: unknown; view?: unknown; url?: unknown }
        if (data.type === 'ready' && !sent) {
          sent = true
          window.clearTimeout(deadline)
          appearance()
          const bytes = latest.current.buffer.slice(0)
          channel.port1.postMessage({ type: 'document', kind: latest.current.kind, name: latest.current.name, buffer: bytes, view: initial.current, active: latest.current.active }, [bytes])
        } else if (data.type === 'view' && data.view !== null && typeof data.view === 'object') {
          const patch: FileViewState = {}
          for (const [key, value] of Object.entries(data.view)) {
            if (key === 'sheet' || key === 'range') { if (typeof value === 'string' && value.length <= 256) Object.assign(patch, { [key]: value }); continue }
            if (!['page', 'zoom', 'scrollTop', 'scrollLeft', 'renderScrollTop', 'renderScrollLeft'].includes(key)) continue
            if (value === null && key === 'zoom') patch.zoom = null
            else if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9) Object.assign(patch, { [key]: value })
          }
          useFilePreviewStore.getState().setView(latest.current.tabId, patch)
        } else if (data.type === 'open' && typeof data.url === 'string') {
          const url = documentUrl(data.url)
          if (url !== null) latest.current.onOpenUrl(url)
        }
      }
      element.contentWindow!.postMessage({ type: 'cogent-office-connect' }, '*', [channel.port2])
    }
    element.addEventListener('load', start)
    const flush = (): void => port.current?.postMessage({ type: 'flush' })
    window.addEventListener('workspace:save-view-state', flush)
    return () => { disposed = true; window.clearTimeout(deadline); observer.disconnect(); element.removeEventListener('load', start); window.removeEventListener('workspace:save-view-state', flush); port.current?.close(); port.current = null }
  }, [])
  useEffect(() => { port.current?.postMessage({ type: 'active', active: props.active }) }, [props.active])
  return <div className="relative h-full min-h-0 min-w-0" data-office-sandbox>
    {failure && <p role="alert" className="p-3 text-sm">文档沙箱加载失败，请重新打开文件</p>}
    {!failure && <iframe ref={frame} name={'office-' + props.tabId} src={import.meta.env.DEV ? new URL('/office-preview.html', window.location.href).href : 'cogent-document://preview/office-preview.html'}
      // DOCX/PPTX 保持 opaque；XLSX 的模块 Worker 需要真实 origin 才能加载 cogent-document 资产。
      // 该 origin 只提供本查看器的 HTML/资产、无 preload/Node，CSP 仍禁外联，且与主窗不同源。
      sandbox={props.kind === 'xlsx' ? 'allow-scripts allow-same-origin' : 'allow-scripts'} allow="" referrerPolicy="no-referrer" title={props.name} className="h-full w-full border-0" onError={() => setFailure(true)} />}
  </div>
}
