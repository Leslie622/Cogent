/** 父桥只认当前端口，字节复制交付，关闭/换代后迟到回包无效。 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ views: { tab: { page: 2 } }, setView: vi.fn() }))
vi.mock('@/stores/file-preview', () => ({ useFilePreviewStore: { getState: () => state } }))
import { OfficeFrame } from '@/features/files/visual/office/OfficeFrame'

class Port {
  onmessage: ((event: { data: unknown }) => void) | null = null
  postMessage = vi.fn<(message: Record<string, unknown>, transfer?: Transferable[]) => void>()
  close = vi.fn()
  emit(data: unknown) { this.onmessage?.({ data }) }
}
const channels: Array<{ port1: Port; port2: Port }> = []
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('MessageChannel', class { port1 = new Port(); port2 = new Port(); constructor() { channels.push(this) } })
})
afterEach(() => { cleanup(); channels.length = 0; vi.clearAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); document.documentElement.className = '' })
const props = () => ({ buffer: new ArrayBuffer(16), name: 'sample.docx', tabId: 'tab', active: true, kind: 'docx' as const, onOpenUrl: vi.fn() })
function connect(container: HTMLElement) {
  const frame = container.querySelector('iframe')!
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  fireEvent.load(frame)
  expect(post).toHaveBeenCalledWith({ type: 'cogent-office-connect' }, '*', [channels.at(-1)!.port2])
  return channels.at(-1)!.port1
}
it('opaque frame只交付一次复制字节，主题/显隐同步，字段和外链白名单过滤', async () => {
  const input = props(), view = render(<OfficeFrame {...input} />)
  expect(view.container.querySelector('iframe')).toHaveAttribute('sandbox', 'allow-scripts')
  const port = connect(view.container)
  act(() => { port.emit(null); port.emit('bad'); port.emit({ type: 'ready' }); port.emit({ type: 'ready' }) })
  const delivery = port.postMessage.mock.calls.find(([message]) => message.type === 'document')![0]
  expect(delivery.buffer).not.toBe(input.buffer)
  expect(delivery.buffer).toHaveProperty('byteLength', 16)
  expect(delivery.view).toEqual({ page: 2 })
  expect(port.postMessage.mock.calls.filter(([message]) => message.type === 'document')).toHaveLength(1)
  act(() => {
    port.emit({ type: 'view', view: { page: 3, zoom: null, scrollTop: -1, scrollLeft: Infinity, selection: { anchor: 9 }, path: '/private' } })
    port.emit({ type: 'open', url: 'file:///private.txt' }); port.emit({ type: 'open', url: 'javascript:alert(1)' })
    port.emit({ type: 'open', url: 'https://example.com/doc' })
  })
  expect(state.setView).toHaveBeenCalledWith('tab', { page: 3, zoom: null })
  expect(input.onOpenUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/doc')
  await act(async () => { document.documentElement.className = 'dark'; await Promise.resolve() })
  expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'appearance', className: 'dark' }))
  view.rerender(<OfficeFrame {...input} active={false} />)
  expect(port.postMessage).toHaveBeenCalledWith({ type: 'active', active: false })
  act(() => { vi.advanceTimersByTime(16_000) })
  expect(screen.queryByRole('alert')).toBeNull()
})
it('替换字节与卸载均关闭旧端口，旧结果不能覆盖新文件', () => {
  const input = props(), view = render(<OfficeFrame {...input} />), port = connect(view.container)
  view.rerender(<OfficeFrame {...input} buffer={new ArrayBuffer(8)} />)
  expect(port.close).toHaveBeenCalled()
  act(() => port.emit({ type: 'view', view: { page: 99 } }))
  expect(state.setView).not.toHaveBeenCalled()
  const next = connect(view.container)
  view.unmount()
  act(() => next.emit({ type: 'open', url: 'https://example.com/late' }))
  expect(input.onOpenUrl).not.toHaveBeenCalled()
  expect(next.close).toHaveBeenCalled()
})
it('开发态非 loopback 源不渲染 iframe，也不会解引用空 ref', () => {
  vi.stubGlobal('location', { href: 'https://example.com/app' })
  const view = render(<OfficeFrame {...props()} />)
  expect(view.container.querySelector('iframe')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('localhost')
})
it('开发态用另一个 loopback 源，文档不能与主窗同源', () => {
  const view = render(<OfficeFrame {...props()} />)
  const frame = view.container.querySelector('iframe')!
  const source = new URL(frame.getAttribute('src')!)
  expect(source.origin).not.toBe(window.location.origin)
  expect(['127.0.0.1', 'localhost']).toContain(source.hostname)
})
it('文档自行 reload 不会重发 MessagePort', () => {
  const view = render(<OfficeFrame {...props()} />), frame = view.container.querySelector('iframe')!
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  fireEvent.load(frame)
  expect(post).toHaveBeenCalledTimes(1)
  act(() => { fireEvent.load(frame) })
  expect(post).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('alert')).toHaveTextContent('沙箱加载失败')
})
it('无load或无ready都有总期限，失败后移除frame', () => {
  const view = render(<OfficeFrame {...props()} />)
  act(() => { vi.advanceTimersByTime(15_000) })
  expect(screen.getByRole('alert')).toHaveTextContent('沙箱加载失败')
  expect(view.container.querySelector('iframe')).toBeNull()
})
