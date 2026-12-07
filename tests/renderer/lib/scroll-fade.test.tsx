/** 全局管理器按滚动位置写边缘属性；样式由 globals.css 的 .scroll-fade-edges 负责。 */
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scrollFadeAxisOf, startScrollFadeEdges } from '@/lib/scroll-fade'

let height = 100, total = 500, width = 100, totalWidth = 100
const observers: { resize: () => void; disconnect: ReturnType<typeof vi.fn>; observed: Element[] }[] = []

function Box({ className = 'scroll-fade-y scroll-fade-edges', id = 'viewport', children }: { className?: string; id?: string; children?: ReactNode }) {
  return <div data-testid={id} className={className} style={{ height, overflow: 'auto' }}>{children ?? <div style={{ height: total }} />}</div>
}

const frames = new Map<number, FrameRequestCallback>()
let nextFrame = 0
const flushFrame = () => act(() => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(0) } })

beforeEach(() => {
  frames.clear()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { const id = ++nextFrame; frames.set(id, callback); return id })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  height = 100; total = 500; width = 100; totalWidth = 100; observers.length = 0
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => total)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(() => totalWidth)
  vi.stubGlobal('ResizeObserver', class {
    disconnect = vi.fn()
    observed: Element[] = []
    constructor(resize: () => void) { observers.push({ resize, disconnect: this.disconnect, observed: this.observed }) }
    unobserve() {}
    observe(node: Element) { this.observed.push(node) }
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

/** MutationObserver 回调是微任务：渲染/改动后 flush 一次。 */
const flush = async () => { await act(async () => {}); flushFrame() }

const at = (node: HTMLElement, top: boolean | undefined, bottom: boolean | undefined) => {
  expect(node.hasAttribute('data-scroll-top')).toBe(top ?? false)
  expect(node.hasAttribute('data-scroll-bottom')).toBe(bottom ?? false)
}

describe('滚动边缘渐隐管理器', () => {
  it('纵向上/下按需标记：顶部只标下、中途标两侧、末尾只标上；短内容全不标', async () => {
    const stop = startScrollFadeEdges()
    render(<Box />)
    await flush()
    const node = screen.getByTestId('viewport')
    at(node, false, true)
    node.scrollTop = 200; fireEvent.scroll(node); flushFrame()
    at(node, true, true)
    node.scrollTop = 399.5; fireEvent.scroll(node); flushFrame()
    at(node, true, false)
    node.scrollTop = 0.5; fireEvent.scroll(node); flushFrame()
    at(node, false, true)
    total = 80; act(() => observers.at(-1)!.resize()); flushFrame()
    at(node, false, false)
    total = 500; node.scrollTop = 200; fireEvent.scroll(node); flushFrame()
    at(node, true, true)
    stop()
    at(node, false, false)
  })

  it('可滚动距离不到两条渐隐带时不遮：短列表不会被 24px 遮罩吃掉大半行程', async () => {
    startScrollFadeEdges()
    render(<Box />)
    await flush()
    const node = screen.getByTestId('viewport')
    total = 140 // max 40 < 48
    act(() => observers.at(-1)!.resize()); flushFrame()
    at(node, false, false)
    node.scrollTop = 20; fireEvent.scroll(node); flushFrame()
    at(node, false, false)
    total = 148 // max 48 = 两条渐隐带，仍不遮
    act(() => observers.at(-1)!.resize()); flushFrame()
    at(node, false, false)
    total = 160 // max 60 > 48，恢复按需遮罩
    node.scrollTop = 0
    act(() => observers.at(-1)!.resize()); flushFrame()
    at(node, false, true)
    node.scrollTop = 30; fireEvent.scroll(node); flushFrame()
    at(node, true, true)
    node.scrollTop = 60; fireEvent.scroll(node); flushFrame()
    at(node, true, false)
  })

  it('滚到末尾后内容收缩到不可滚：钳位不触发 scroll 事件也要重新量边（scroll-driven 动画的盲区）', async () => {
    startScrollFadeEdges()
    render(<Box />)
    await flush()
    const node = screen.getByTestId('viewport')
    node.scrollTop = 400; fireEvent.scroll(node); flushFrame()
    at(node, true, false)
    total = 80
    // 浏览器把 scrollTop 钳回 0 但不发 scroll 事件 —— 这里只改值不派发
    node.scrollTop = 0
    act(() => observers.at(-1)!.resize()); flushFrame()
    at(node, false, false)
  })

  it('Portal 式晚挂载自动纳入，移除后停订阅并清属性；class 增减重新判定', async () => {
    startScrollFadeEdges()
    const view = render(<div data-testid="host" />)
    await flush()
    const host = screen.getByTestId('host')
    act(() => { host.innerHTML = '<div class="scroll-fade-y scroll-fade-edges" data-testid="late"><div style="height:500px"></div></div>' })
    await flush()
    const late = screen.getByTestId('late')
    at(late, false, true)
    const observer = observers.at(-1)!
    act(() => { late.remove() })
    await flush()
    expect(observer.disconnect).toHaveBeenCalledOnce()
    expect(late.hasAttribute('data-scroll-bottom')).toBe(false)
    view.unmount()
    render(<Box id="rebuilt" />)
    await flush()
    at(screen.getByTestId('rebuilt'), false, true)
  })

  it('子树内 childList 变动让最近的受管容器重新量边', async () => {
    startScrollFadeEdges()
    render(<Box><div data-testid="inner" style={{ height: 500 }} /></Box>)
    await flush()
    const node = screen.getByTestId('viewport')
    at(node, false, true)
    total = 50
    act(() => { screen.getByTestId('inner').textContent = 'x' })
    await flush()
    at(node, false, false)
  })

  it('轴由方向类名推断：xy 双向、cm-scroller 纵向、无方向类不纳入', async () => {
    expect(scrollFadeAxisOf(document.createElement('div'))).toBeNull()
    const bothEl = document.createElement('div'); bothEl.className = 'scroll-fade-xy scroll-fade-edges'
    expect(scrollFadeAxisOf(bothEl)).toBe('both')
    const cm = document.createElement('div'); cm.className = 'cm-scroller'
    expect(scrollFadeAxisOf(cm)).toBe('y')
    startScrollFadeEdges()
    totalWidth = 300
    render(<>
      <Box className="scroll-fade-xy scroll-fade-edges" id="both" />
      <div data-testid="plain" className="scroll-fade-edges overflow-auto" />
      <div data-testid="cm" className="cm-scroller" />
    </>)
    await flush()
    const both = screen.getByTestId('both')
    expect(both.hasAttribute('data-scroll-right')).toBe(true)
    expect(both.hasAttribute('data-scroll-bottom')).toBe(true)
    both.scrollLeft = 250; fireEvent.scroll(both); flushFrame()
    expect(both.hasAttribute('data-scroll-left')).toBe(true)
    expect(both.hasAttribute('data-scroll-right')).toBe(false)
    expect(screen.getByTestId('plain').hasAttribute('data-scroll-bottom')).toBe(false)
    expect(screen.getByTestId('cm').hasAttribute('data-scroll-bottom')).toBe(true)
  })
})
