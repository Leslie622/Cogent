/**
 * 可视化 frame 的挂载顺序与消息处理（对话内 HTML 可视化）：先量尺寸再给地址、来源核对、预算与限频。
 * 页面是不可信输入，这里的每条都是「不收」的边界；真实 iframe 的装载与滚动另由 Electron 阅读检查验证。
 */
import { act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HtmlRenderFrameHandlers } from '@/lib/html-render/frame'
import { assignHtmlRenderSource, listenHtmlRenderFrame } from '@/lib/html-render/frame'

const observers: Array<{ callback: ResizeObserverCallback; targets: Element[]; disconnected: boolean }> = []

beforeEach(() => {
  observers.length = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
  vi.stubGlobal('ResizeObserver', class {
    entry: (typeof observers)[number]
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: [], disconnected: false }
      observers.push(this.entry)
    }
    observe(target: Element) { this.entry.targets.push(target) }
    unobserve() {}
    disconnect() { this.entry.disconnected = true }
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const rect = (width: number, height: number): DOMRect =>
  ({ width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) })
const frame = (): void => {
  act(() => { vi.advanceTimersToNextFrame() })
}
/** jsdom 没有布局：按给定的尺寸回答「这个元素有多大」 */
function sized(element: Element, width: number, height: number) {
  return vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(rect(width, height))
}
function mount(): HTMLIFrameElement {
  const node = document.createElement('iframe')
  document.body.append(node)
  return node
}

describe('html-render 挂载顺序', () => {
  it('有尺寸就立刻给地址', () => {
    const node = mount()
    sized(node, 728, 480)
    assignHtmlRenderSource(node, 'cogent-html://a/page.html')
    expect(node.getAttribute('src')).toBe('cogent-html://a/page.html')
    expect(observers).toHaveLength(0)
  })

  it('没有尺寸就等量到非零再给；给了之后不再观察', () => {
    const node = mount()
    const geometry = sized(node, 0, 0)
    assignHtmlRenderSource(node, 'cogent-html://b/page.html')
    expect(node.getAttribute('src')).toBeNull()
    expect(observers).toHaveLength(1)
    expect(observers[0].targets).toEqual([node])
    // 只有高度还不够：继续等
    geometry.mockReturnValue(rect(0, 300))
    observers[0].callback([], {} as ResizeObserver)
    expect(node.getAttribute('src')).toBeNull()
    geometry.mockReturnValue(rect(728, 300))
    observers[0].callback([], {} as ResizeObserver)
    expect(node.getAttribute('src')).toBe('cogent-html://b/page.html')
    expect(observers[0].disconnected).toBe(true)
  })

  it('等到之前就取消：之后不再给地址', () => {
    const node = mount()
    const geometry = sized(node, 0, 0)
    const cancel = assignHtmlRenderSource(node, 'cogent-html://c/page.html')
    cancel()
    expect(observers[0].disconnected).toBe(true)
    geometry.mockReturnValue(rect(728, 300))
    expect(node.getAttribute('src')).toBeNull()
  })
})

describe('html-render 消息处理', () => {
  const size = (height: unknown) => ({ jsonrpc: '2.0', method: 'cogent/size', params: { height } })
  const scroll = (dy: unknown) => ({ jsonrpc: '2.0', method: 'cogent/scroll', params: { dy } })

  function listen() {
    const node = mount()
    const handlers = {
      onHeight: vi.fn<NonNullable<HtmlRenderFrameHandlers['onHeight']>>(),
      onOpenLink: vi.fn<NonNullable<HtmlRenderFrameHandlers['onOpenLink']>>(),
      onOpenImage: vi.fn<NonNullable<HtmlRenderFrameHandlers['onOpenImage']>>(),
      onEscape: vi.fn(),
      onScrollIntent: vi.fn<NonNullable<HtmlRenderFrameHandlers['onScrollIntent']>>(),
      onInput: vi.fn()
    }
    const stop = listenHtmlRenderFrame(node, handlers)
    const post = (data: unknown, source: unknown = node.contentWindow): void => {
      act(() => {
        const event = new MessageEvent('message', { data })
        Object.defineProperty(event, 'source', { value: source })
        window.dispatchEvent(event)
      })
    }
    return { node, handlers, stop, post }
  }

  it('只收这个 frame 的消息：别的窗口发来的同形消息不收', () => {
    const { node, handlers, post } = listen()
    post(size(300), window)
    post(size(300), null)
    post(size(300), document.createElement('iframe').contentWindow)
    frame()
    expect(node.contentWindow).not.toBeNull()
    expect(handlers.onHeight).not.toHaveBeenCalled()
    post(size(300))
    frame()
    expect(handlers.onHeight).toHaveBeenCalledTimes(1)
  })

  it('超预算与畸形的消息不收', () => {
    const { handlers, post } = listen()
    post({ jsonrpc: '2.0', method: 'cogent/size', params: { height: 300, pad: 'x'.repeat(40_000) } })
    const circular: Record<string, unknown> = { jsonrpc: '2.0', method: 'cogent/size', params: { height: 300 } }
    circular.self = circular
    post(circular)
    post('cogent/size')
    post({ jsonrpc: '1.0', method: 'cogent/size', params: { height: 300 } })
    for (const height of [0, -5, NaN, Infinity, '300']) post(size(height))
    frame()
    expect(handlers.onHeight).not.toHaveBeenCalled()
  })

  it('高度按帧合并并取整：一帧内多次上报只发最后一次', () => {
    const { handlers, post } = listen()
    post(size(300.2))
    post(size(320))
    expect(handlers.onHeight).not.toHaveBeenCalled()
    frame()
    expect(handlers.onHeight).toHaveBeenCalledTimes(1)
    expect(handlers.onHeight).toHaveBeenLastCalledWith(320)
  })

  it('高度限频：每秒至多 20 次，超出的延后，最后一次一定送到；延后之后新的上报照常送到', () => {
    const { handlers, post } = listen()
    for (let index = 1; index <= 20; index++) {
      post(size(1000 + index))
      frame()
    }
    expect(handlers.onHeight).toHaveBeenCalledTimes(20)
    post(size(1021))
    frame()
    expect(handlers.onHeight).toHaveBeenCalledTimes(20)
    post(size(1022))
    act(() => { vi.advanceTimersByTime(2_000) })
    expect(handlers.onHeight).toHaveBeenCalledTimes(21)
    expect(handlers.onHeight).toHaveBeenLastCalledWith(1022)
    // 限频过后通道没有死：窗口拉宽、页面重排后的高度还是要跟上来（否则块停在旧高度）
    post(size(513))
    frame()
    expect(handlers.onHeight).toHaveBeenCalledTimes(22)
    expect(handlers.onHeight).toHaveBeenLastCalledWith(513)
  })

  it('链接、图片、Escape、滚动意图与输入通知各走各的；字段不合格的不收', () => {
    const { handlers, post } = listen()
    post({ jsonrpc: '2.0', method: 'cogent/openLink', params: { url: 'javascript:alert(1)' } })
    post({ jsonrpc: '2.0', id: 'cogent-link-1', method: 'cogent/openLink', params: { url: 'https://example.com/a', metaKey: false, ctrlKey: true } })
    post({ jsonrpc: '2.0', method: 'cogent/openImage', params: { image: -1 } })
    post({ jsonrpc: '2.0', method: 'cogent/openImage', params: { image: 2 } })
    post({ jsonrpc: '2.0', method: 'cogent/escape' })
    post(scroll(0))
    post(scroll(-1))
    post(scroll('1'))
    post({ jsonrpc: '2.0', method: 'cogent/input' })
    expect(handlers.onOpenLink).toHaveBeenCalledTimes(1)
    expect(handlers.onOpenLink).toHaveBeenLastCalledWith({ id: 'cogent-link-1', url: 'https://example.com/a', metaKey: false, ctrlKey: true })
    expect(handlers.onOpenImage).toHaveBeenCalledTimes(1)
    expect(handlers.onOpenImage).toHaveBeenLastCalledWith(2)
    expect(handlers.onEscape).toHaveBeenCalledTimes(1)
    expect(handlers.onScrollIntent).toHaveBeenCalledTimes(1)
    expect(handlers.onScrollIntent).toHaveBeenLastCalledWith(-1)
    expect(handlers.onInput).toHaveBeenCalledTimes(1)
  })

  it('页面循环发滚动意图与输入通知：每秒至多 60 次，超出的丢掉', () => {
    const { handlers, post } = listen()
    for (let index = 0; index < 200; index++) {
      post(scroll(1))
      post({ jsonrpc: '2.0', method: 'cogent/input' })
    }
    expect(handlers.onScrollIntent).toHaveBeenCalledTimes(60)
    expect(handlers.onInput).toHaveBeenCalledTimes(60)
    act(() => { vi.advanceTimersByTime(1_100) })
    post(scroll(-1))
    expect(handlers.onScrollIntent).toHaveBeenLastCalledWith(-1)
    expect(handlers.onScrollIntent).toHaveBeenCalledTimes(61)
  })

  it('停止监听后不再收，没发出去的高度也作废', () => {
    const { handlers, post, stop } = listen()
    post(size(480))
    stop()
    frame()
    post(size(900))
    frame()
    expect(handlers.onHeight).not.toHaveBeenCalled()
  })
})
