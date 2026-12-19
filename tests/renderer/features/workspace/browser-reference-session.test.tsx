/** 校验撤销事件先于 IPC 回执时覆盖层仍按当前操作收尾。 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserEvent } from '@shared/browser'
import { useSelectionSession } from '@/features/workspace/browser-reference/use-selection-session'

const previous = window.cogent
const observers = new Set<(event: BrowserEvent) => void>()
const elements: HTMLElement[] = []
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
afterEach(() => {
  cleanup()
  for (const node of elements.splice(0)) node.remove()
  observers.clear()
  window.cogent = previous
})

function mount() {
  const start = deferred<void>()
  const capture = deferred<string>()
  const browserRequest = vi.fn<(method: string, input: unknown) => Promise<unknown>>(method => {
    if (method === 'referenceStart') return start.promise
    if (method === 'referenceCapture') return capture.promise
    return Promise.resolve()
  })
  window.cogent = { ...previous, browserRequest, onBrowserEvent: (observer: (event: BrowserEvent) => void) => {
    observers.add(observer)
    return () => { observers.delete(observer) }
  } } as typeof window.cogent
  const surface = document.createElement('div')
  const overlay = document.createElement('div')
  const view = document.createElement('webview')
  view.setAttribute('tabindex', '2')
  overlay.tabIndex = 0
  surface.append(view)
  document.body.append(surface, overlay)
  elements.push(surface, overlay)
  const bounds = { current: new DOMRect(3, 5, 800, 600) }
  view.getBoundingClientRect = () => bounds.current
  overlay.getBoundingClientRect = () => bounds.current
  const surfaceRef = { current: surface }, overlayRef = { current: overlay }
  const hook = renderHook(() => useSelectionSession('lease', 'scope', surfaceRef, overlayRef))
  const operation = browserRequest.mock.calls[0][1] as { operation: string }
  const end = (reason: string) => act(() => {
    for (const observer of observers) observer({ type: 'reference-ended', lease: 'lease', scopeId: 'scope',
      tabId: 'tab', operation: operation.operation, reason })
  })
  return { hook, start, capture, end, bounds, view }
}

const point = { x: 0.5, y: 0.5 }
const selection = { mode: 'element' as const, from: point, to: point, level: -1 }
describe('网页选择的迟到回执', () => {
  it('导航撤销后，迟到的开始回执不恢复选择', async () => {
    const { hook, start, end, view } = mount()
    end('网页正在导航')
    await act(async () => { start.resolve(); await start.promise })
    expect(hook.result.current.ready).toBe(false)
    expect(hook.result.current.notice).toBe('网页正在导航')
    hook.unmount()
    expect(view.getAttribute('tabindex')).toBe('2')
    expect(view.style.pointerEvents).toBe('')
    expect(observers.size).toBe(0)
  })

  it.each(['取消', '调整窗口'])('%s后丢弃已经发出的截图回执', async reason => {
    const { hook, start, capture, end, bounds } = mount()
    start.resolve()
    await waitFor(() => expect(hook.result.current.ready).toBe(true))
    const pending = hook.result.current.request('referenceCapture', { selection })
    if (reason === '取消') end('网页正在导航')
    else bounds.current = new DOMRect(3, 5, 640, 480)
    capture.resolve('迟到的图')
    await expect(pending).rejects.toThrow(reason === '取消' ? '网页选择已结束' : '网页显示范围已变化')
  })
})
