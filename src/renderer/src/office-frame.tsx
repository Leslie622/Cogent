/** opaque Office文档入口：只消费单个MessagePort上的字节/显隐，无preload、路径、token或主窗存储访问。 */
import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import DocxSurface from './features/files/visual/DocxSurface'
import PptxSurface from './features/files/visual/PptxSurface'
import XlsxSurface from './features/files/visual/XlsxPreview'
import { useFilePreviewStore, type FileViewState } from './stores/file-preview'
import type { VisualPreviewProps } from './features/files/visual/types'
import { OfficeReferenceSurface } from './features/files/references/office/channel'
import { RenderErrorBoundary } from './components/RenderErrorBoundary'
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
  function Document({ input }: { input: VisualPreviewProps & { kind: 'docx' | 'pptx' | 'xlsx' } }) {
    const [active, setActive] = useState(input.active)
    const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
    updateActive = setActive
    updateAppearance = setDark
    return <RenderErrorBoundary label="文档预览">
      {input.kind === 'xlsx'
        ? <XlsxSurface {...input} active={active} dark={dark} />
        : input.kind === 'docx' ? <DocxSurface {...input} active={active} /> : <PptxSurface {...input} active={active} />}
    </RenderErrorBoundary>
  }
  useFilePreviewStore.setState({ setView: (id, patch) => {
    useFilePreviewStore.setState(state => ({ views: { [id]: { ...state.views[id], ...patch } } }))
    port.postMessage({ type: 'view', view: patch })
  } })
  port.onmessage = message => {
    if (message.data === null || typeof message.data !== 'object') return
    const data = message.data as Record<string, unknown>
    if (data.type === 'document' && !received && data.buffer instanceof ArrayBuffer && (data.kind === 'docx' || data.kind === 'pptx' || data.kind === 'xlsx') && typeof data.name === 'string' && typeof data.active === 'boolean') {
      received = true
      useFilePreviewStore.setState({ views: { document: (data.view as FileViewState | undefined) ?? {} } })
      references.setActive(data.active)
      root.render(<Document input={{ kind: data.kind, name: data.name, buffer: data.buffer, active: data.active, tabId: 'document', referenceView: references,
        onOpenUrl: url => port.postMessage({ type: 'open', url }) }} />)
    } else if (data.type === 'active' && typeof data.active === 'boolean') {
      references.setActive(data.active)
      updateActive?.(data.active)
    }
    else if (data.type === 'appearance' && typeof data.className === 'string' && typeof data.style === 'string') {
      document.documentElement.className = data.className
      document.documentElement.style.cssText = data.style
      updateAppearance?.(data.className.split(/\s+/).includes('dark'))
    }
    else if (data.type === 'flush') window.dispatchEvent(new Event('workspace:save-view-state'))
    else references.receive(data)
  }
  port.postMessage({ type: 'ready' })
  window.addEventListener('unload', () => { references.setActive(false); port.close(); root.unmount() }, { once: true })
})
