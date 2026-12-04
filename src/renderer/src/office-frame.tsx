/** opaque Office文档入口：只消费单个MessagePort上的字节/显隐，无preload、路径、token或主窗存储访问。 */
import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import DocxSurface from './features/home/files/visual/DocxSurface'
import PptxSurface from './features/home/files/visual/PptxSurface'
import { useFilePreviewStore, type FileViewState } from './stores/file-preview'
import type { VisualPreviewProps } from './features/home/files/visual/types'
import { RenderErrorBoundary } from './components/RenderErrorBoundary'
import './globals.css'

let connected = false
window.addEventListener('message', event => {
  const input = event.data as { type?: unknown } | null
  if (connected || event.source !== parent || input?.type !== 'cogent-office-connect' || event.ports.length !== 1) return
  connected = true
  const port = event.ports[0]
  const root = createRoot(document.getElementById('root')!)
  let received = false
  let updateActive: ((value: boolean) => void) | undefined
  function Document({ input }: { input: VisualPreviewProps & { kind: 'docx' | 'pptx' } }) {
    const [active, setActive] = useState(input.active)
    updateActive = setActive
    const Component = input.kind === 'docx' ? DocxSurface : PptxSurface
    return <RenderErrorBoundary label="文档预览"><Component {...input} active={active} /></RenderErrorBoundary>
  }
  useFilePreviewStore.setState({ setView: (id, patch) => {
    useFilePreviewStore.setState(state => ({ views: { [id]: { ...state.views[id], ...patch } } }))
    port.postMessage({ type: 'view', view: patch })
  } })
  port.onmessage = message => {
    if (message.data === null || typeof message.data !== 'object') return
    const data = message.data as Record<string, unknown>
    if (data.type === 'document' && !received && data.buffer instanceof ArrayBuffer && (data.kind === 'docx' || data.kind === 'pptx') && typeof data.name === 'string' && typeof data.active === 'boolean') {
      received = true
      useFilePreviewStore.setState({ views: { document: (data.view as FileViewState | undefined) ?? {} } })
      root.render(<Document input={{ kind: data.kind, name: data.name, buffer: data.buffer, active: data.active, tabId: 'document', onOpenUrl: url => port.postMessage({ type: 'open', url }) }} />)
    } else if (data.type === 'active' && typeof data.active === 'boolean') updateActive?.(data.active)
    else if (data.type === 'appearance' && typeof data.className === 'string' && typeof data.style === 'string') {
      document.documentElement.className = data.className
      document.documentElement.style.cssText = data.style
    }
    else if (data.type === 'flush') window.dispatchEvent(new Event('workspace:save-view-state'))
  }
  port.postMessage({ type: 'ready' })
  window.addEventListener('unload', () => { port.close(); root.unmount() }, { once: true })
})
