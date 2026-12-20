/** 引用回跳只通过当前标签的注册实例，候选与描边均在浏览器面板中显示。 */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { BrowserState } from '@shared/browser'
import type { WebReferenceSource, WebRevealResult } from '@shared/browser-reference'
import { bindWebReferenceView, type ReferenceLocation } from '@/lib/workspace-context/reference-source'
import { unwrapIpcError } from '@/lib/ipc'

interface Page { scopeId: string; tabId: string; active: boolean; picking: boolean; state: BrowserState | null }
interface Display { source: WebReferenceSource; result: WebRevealResult }
interface RequestIdentity { lease: string; scopeId: string; operation: string }
const sameSize = (a: DOMRect, b: DOMRect) => Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5

export function useWebReferenceReveal(page: Page, surface: RefObject<HTMLDivElement | null>) {
  const latest = useRef(page)
  latest.current = page
  const revision = useRef(0)
  const ownership = useRef<RequestIdentity | null>(null)
  const [display, setDisplay] = useState<Display | null>(null)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  function release() {
    const operation = ownership.current
    ownership.current = null
    if (operation) void window.cogent.browserRequest('referenceEnd', operation).catch(() => {})
  }
  const clear = () => {
    revision.current++
    clearTimeout(timer.current)
    release()
    setDisplay(null)
    setError(undefined)
    setBusy(false)
  }

  const reveal = async (source: WebReferenceSource, candidate?: string, signal?: AbortSignal): Promise<ReferenceLocation> => {
    signal?.throwIfAborted()
    const before = latest.current
    const state = before.state
    if (before.picking) throw new Error('请先加入或取消当前网页选区')
    if (!state || state.referenceView !== source.viewId || !before.active || state.loading || before.scopeId !== state.scopeId)
      throw new Error('原网页暂不可用，请待页面加载后重试')
    const area = surface.current
    if (!area) throw new Error('原网页尚未显示')
    const viewport = area.getBoundingClientRect()
    if (viewport.width <= 0 || viewport.height <= 0) throw new Error('原网页尚未显示')
    if (candidate !== undefined && !ownership.current) throw new Error('定位候选已失效，请重新查找')
    const request = ++revision.current
    if (candidate === undefined) {
      release()
      setDisplay(null)
      ownership.current = { lease: state.lease, scopeId: before.scopeId, operation: crypto.randomUUID() }
    }
    const operation = ownership.current
    if (!operation) throw new Error('定位候选已失效，请重新查找')
    clearTimeout(timer.current)
    setError(undefined)
    setBusy(true)
    const abort = () => { if (request === revision.current) clear() }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const result = await window.cogent.browserRequest('referenceReveal', { ...operation, source, candidate })
      signal?.throwIfAborted()
      if (request !== revision.current || !latest.current.active || latest.current.state?.lease !== state.lease)
        throw new Error('原网页已变化')
      if (area !== surface.current || !sameSize(viewport, area.getBoundingClientRect()))
        throw new Error('网页显示范围已变化，请重新定位')
      setDisplay({ source, result })
      if (result.status === 'exact' || result.status === 'relocated') {
        release()
        timer.current = setTimeout(() => { if (revision.current === request) setDisplay(null) }, 2200)
        return result.status
      }
      if (result.status === 'candidates' || result.status === 'changed') return 'candidates'
      throw new Error('reason' in result ? result.reason : '无法在原网页定位此引用')
    } catch (cause) {
      if (request === revision.current) {
        release()
        setDisplay(null)
        if (candidate !== undefined) setError(unwrapIpcError(cause))
      }
      throw cause
    } finally {
      signal?.removeEventListener('abort', abort)
      if (request === revision.current) setBusy(false)
    }
  }

  const { tabId, state } = page
  const revealRef = useRef(reveal)
  revealRef.current = reveal
  useLayoutEffect(() => {
    if (!state?.referenceView) return
    return bindWebReferenceView(tabId, state.referenceView, (source, signal) => revealRef.current(source, undefined, signal))
  }, [tabId, state?.referenceView])
  useLayoutEffect(() => {
    clear()
    return () => { revision.current++; clearTimeout(timer.current); release() }
  }, [page.active, page.scopeId, state?.lease, state?.loading, state?.url, state?.zoom])
  useLayoutEffect(() => window.cogent.onBrowserEvent(event => {
    const current = ownership.current
    if (event.type !== 'reference-ended' || current?.lease !== event.lease || current.operation !== event.operation) return
    clear()
    setError(event.reason)
  }), [])
  useLayoutEffect(() => {
    const area = surface.current
    if (!area || !display || !('outlines' in display.result)) return
    const viewport = area.getBoundingClientRect()
    const observer = new ResizeObserver(() => {
      if (!sameSize(viewport, area.getBoundingClientRect())) clear()
    })
    observer.observe(area)
    return () => observer.disconnect()
  }, [display, surface])

  const result = page.active ? display?.result : undefined
  return {
    result, busy, error, clear,
    choose: (id: string) => {
      if (display && !busy) void reveal(display.source, id).catch(() => {})
    }
  }
}
