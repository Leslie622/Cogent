/** 在真实内容框接管输入后才建立 Main 占用。窗口短暂失焦后重新聚焦自动恢复会话，不再卡在旧提示。 */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { BrowserReferenceMethods } from '@shared/browser-reference'
import { unwrapIpcError } from '@/lib/ipc'

type Operation = { lease: string; scopeId: string; operation: string }
type Method = Exclude<keyof BrowserReferenceMethods, 'referenceStart' | 'referenceEnd' | 'referenceReveal'>

const RECOVERABLE_REASONS = new Set(['窗口已失去焦点', '窗口已隐藏'])

function selectionArea(view: HTMLElement | null, overlay: HTMLDivElement | null): DOMRect | undefined {
  if (!view?.isConnected || !overlay?.isConnected) return
  const area = overlay.getBoundingClientRect(), page = view.getBoundingClientRect()
  if (area.width > 0 && area.height > 0 && sameBounds(area, page, 1)) return area
}
const sameBounds = (a: DOMRect, b: DOMRect, tolerance: number) =>
  (['left', 'top', 'width', 'height'] as const).every(key => Math.abs(a[key] - b[key]) < tolerance)

export function useSelectionSession(lease: string, scopeId: string, surface: RefObject<HTMLDivElement | null>,
  cover: RefObject<HTMLDivElement | null>) {
  const current = useRef<Operation | null>(null)
  const [ready, setReady] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [restartNonce, setRestartNonce] = useState(0)
  const recoverable = useRef(false)

  useLayoutEffect(() => {
    const resume = () => {
      if (!recoverable.current || document.hidden) return
      recoverable.current = false
      setNotice(undefined)
      setRestartNonce(value => value + 1)
    }
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('focus', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [])

  useLayoutEffect(() => {
    recoverable.current = false
    setReady(false)
    setNotice(undefined)
    const view = surface.current?.querySelector<HTMLElement>('webview')
    const overlay = cover.current
    if (!view || !overlay) { setNotice('网页尚未就绪'); return }
    const operation = { lease, scopeId, operation: crypto.randomUUID() }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const pointer = view.style.pointerEvents
    const tabIndex = view.getAttribute('tabindex')
    view.style.pointerEvents = 'none'
    view.setAttribute('tabindex', '-1')
    overlay.focus({ preventScroll: true })
    const check = () => current.current === operation
    current.current = operation
    const receive = window.cogent.onBrowserEvent(event => {
      if (event.type !== 'reference-ended' || event.lease !== lease || event.operation !== operation.operation || !check()) return
      current.current = null
      setReady(false)
      if (RECOVERABLE_REASONS.has(event.reason)) {
        if (document.hasFocus() && !document.hidden) {
          setRestartNonce(value => value + 1)
          return
        }
        recoverable.current = true
      }
      setNotice(event.reason)
    })
    if (!selectionArea(view, overlay)) {
      current.current = null
      setNotice('当前网页可见范围无法核实，请重试')
    }
    else void window.cogent.browserRequest('referenceStart', operation).then(() => {
      if (check()) setReady(true)
    }, error => {
      if (!check()) return
      current.current = null
      setNotice(unwrapIpcError(error))
    })
    return () => {
      current.current = null
      receive()
      void window.cogent.browserRequest('referenceEnd', operation).catch(() => {})
      view.style.pointerEvents = pointer
      if (tabIndex === null) view.removeAttribute('tabindex')
      else view.setAttribute('tabindex', tabIndex)
      if (focused?.isConnected && (document.activeElement === overlay || overlay.contains(document.activeElement)))
        focused.focus({ preventScroll: true })
    }
  }, [lease, scopeId, surface, cover, restartNonce])

  function request<M extends Method>(method: M, params: Omit<BrowserReferenceMethods[M]['params'], keyof Operation>) {
    const operation = current.current
    if (!operation) return Promise.reject(new Error('网页选择已结束'))
    const view = surface.current?.querySelector<HTMLElement>('webview') ?? null
    const overlay = cover.current
    const before = selectionArea(view, overlay)
    if (!before) return Promise.reject(new Error('当前网页可见范围无法核实，请重试'))
    const input = { ...operation, ...params } as BrowserReferenceMethods[M]['params']
    return window.cogent.browserRequest(method, input).then(value => {
      if (current.current !== operation) throw new Error('网页选择已结束')
      const after = selectionArea(view, overlay)
      if (!after || !sameBounds(before, after, 0.5))
        throw new Error('网页显示范围已变化，请重新选取')
      return value
    })
  }
  return { ready, notice, request }
}
