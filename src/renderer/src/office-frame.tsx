/** opaque Office文档入口：只消费单个MessagePort上的字节/显隐，无preload、路径、token或主窗存储访问。 */
import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import DocxSurface from './features/files/visual/office/DocxSurface'
import PptxSurface from './features/files/visual/office/PptxSurface'
import XlsxSurface from './features/files/visual/office/XlsxPreview'
import { useFileViewStateStore, type FileViewState } from './stores/file-view-state'
import type { OfficeReferenceControls, VisualPreviewProps } from './features/files/visual/types'
import { OfficeReferenceSurface } from './features/files/references/office/channel'
import { RenderErrorBoundary } from './components/RenderErrorBoundary'
import { HintProvider } from './components/Hint'
import './globals.css'

let connected = false
window.addEventListener('message', event => {
  const input = event.data as { type?: unknown } | null
  if (connected || event.source !== parent || input?.type !== 'cogent-office-connect' || event.ports.length !== 1) return
  connected = true
  const port = event.ports[0]
  const references = new OfficeReferenceSurface(port)
  const root = createRoot(document.getElementById('root')!)
  let received = false
  let updateActive: ((value: boolean) => void) | undefined
  let updateAppearance: ((value: boolean) => void) | undefined
  let updateControls: ((value: OfficeReferenceControls | undefined) => void) | undefined
  let latestControls: OfficeReferenceControls | undefined
  const parseControls = (raw: Record<string, unknown>): OfficeReferenceControls | undefined => {
    const readItem = (value: unknown) => {
      if (value === null || typeof value !== 'object') return undefined
      const item = value as Record<string, unknown>
      if (typeof item.enabled !== 'boolean' || typeof item.busy !== 'boolean' || typeof item.label !== 'string' || item.label.length > 64) return undefined
      return { enabled: item.enabled, busy: item.busy, label: item.label, ...(typeof item.picking === 'boolean' ? { picking: item.picking } : {}) }
    }
    const quote = readItem(raw.quote)
    const regionRaw = readItem(raw.region)
    const region = regionRaw !== undefined && typeof regionRaw.picking === 'boolean'
      ? { enabled: regionRaw.enabled, busy: regionRaw.busy, picking: regionRaw.picking, label: regionRaw.label }
      : undefined
    return quote === undefined && region === undefined ? undefined : { quote, region }
  }
  function Document({ input }: { input: VisualPreviewProps & { kind: 'docx' | 'pptx' | 'xlsx' } }) {
    const [active, setActive] = useState(input.active)
    const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
    const [controls, setControls] = useState<OfficeReferenceControls | undefined>(latestControls)
    updateActive = setActive
    updateAppearance = setDark
    updateControls = setControls
    const onReferenceAction = (action: 'quote' | 'region') => port.postMessage({ type: 'reference-action', action })
    return <HintProvider><RenderErrorBoundary label="文档预览">
      {input.kind === 'xlsx'
        ? <XlsxSurface {...input} active={active} dark={dark} referenceControls={controls} onReferenceAction={onReferenceAction} />
        : input.kind === 'docx'
          ? <DocxSurface {...input} active={active} referenceControls={controls} onReferenceAction={onReferenceAction} />
          : <PptxSurface {...input} active={active} referenceControls={controls} onReferenceAction={onReferenceAction} />}
    </RenderErrorBoundary></HintProvider>
  }
  useFileViewStateStore.setState({ setView: (id, patch) => {
    useFileViewStateStore.setState(state => ({ views: { [id]: { ...state.views[id], ...patch } } }))
    port.postMessage({ type: 'view', view: patch })
  } })
  port.onmessage = message => {
    if (message.data === null || typeof message.data !== 'object') return
    const data = message.data as Record<string, unknown>
    if (data.type === 'document' && !received && data.buffer instanceof ArrayBuffer && (data.kind === 'docx' || data.kind === 'pptx' || data.kind === 'xlsx') && typeof data.name === 'string' && typeof data.active === 'boolean') {
      received = true
      useFileViewStateStore.setState({ views: { document: (data.view as FileViewState | undefined) ?? {} } })
      references.setActive(data.active)
      const loadingElapsed = typeof data.loadingElapsed === 'number' && Number.isFinite(data.loadingElapsed) && data.loadingElapsed >= 0 ? data.loadingElapsed : undefined
      root.render(<Document input={{ kind: data.kind, name: data.name, buffer: data.buffer, active: data.active, tabId: 'document', loadingElapsed, referenceView: references,
        onOpenUrl: url => port.postMessage({ type: 'open', url }) }} />)
    } else if (data.type === 'active' && typeof data.active === 'boolean') {
      references.setActive(data.active)
      updateActive?.(data.active)
    }
    else if (data.type === 'appearance' && typeof data.className === 'string' && typeof data.style === 'string') {
      document.documentElement.className = data.className
      document.documentElement.style.cssText = data.style
      if (typeof data.popoverGlass === 'string') document.documentElement.setAttribute('data-popover-glass', data.popoverGlass)
      else document.documentElement.removeAttribute('data-popover-glass')
      updateAppearance?.(data.className.split(/\s+/).includes('dark'))
    }
    else if (data.type === 'reference-controls') {
      const next = parseControls(data)
      latestControls = next
      updateControls?.(next)
    }
    else if (data.type === 'flush') window.dispatchEvent(new Event('workspace:save-view-state'))
    else references.receive(data)
  }
  port.postMessage({ type: 'ready' })
  window.addEventListener('unload', () => { references.setActive(false); port.close(); root.unmount() }, { once: true })
})
