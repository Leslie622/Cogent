/**
 * 页内 scrollIntoView 的收容实现（对话内 HTML 可视化）：把 bootstrap 真的跑起来，检查它只滚页内的滚动容器与
 * 页面自己的视口，不碰帧外的聊天。窗口方法必须以窗口为接收者——真壳阅读检查实况：接收者绑错时
 * window.scrollBy 抛 Illegal invocation，目标在视口外时页内定位完全失效。
 * jsdom 没有布局：元素的几何由各用例给出。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HTML_RENDER_BOOTSTRAP_SCRIPT, HTML_RENDER_CONTAIN_SCROLL_FRAGMENT, HTML_RENDER_THEME_ELEMENT_ID } from '@shared/html-render/bootstrap'

/** 窗口方法按真实实现核对接收者：接收者不是窗口就抛 Illegal invocation */
const windowScrollBy = vi.fn(function (this: unknown) {
  if (this !== window) throw new TypeError("Failed to execute 'scrollBy' on 'Window': Illegal invocation")
})
const elementScrollBy = vi.fn()

const rect = (top: number, height: number): DOMRect =>
  ({ top, bottom: top + height, left: 0, right: 120, width: 120, height, x: 0, y: top, toJSON: () => ({}) })
/** jsdom 不算布局：按给定尺寸回答「这个元素有多大、能滚多远」 */
function geometry(element: Element, box: DOMRect, clientHeight: number, scrollHeight: number): void {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(box)
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => clientHeight })
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(element, 'scrollTop', { configurable: true, writable: true, value: 0 })
}

beforeEach(() => {
  document.head.innerHTML = `<style id="${HTML_RENDER_THEME_ELEMENT_ID}"></style>`
  document.body.innerHTML = '<div id="box"><div id="target">目标</div></div>'
  window.location.hash = HTML_RENDER_CONTAIN_SCROLL_FRAGMENT
  // 页面在 frame 里：父窗口是另一个窗口；jsdom 没有画布、Element.scrollBy 与可用的 window.scrollBy
  vi.stubGlobal('parent', { postMessage: vi.fn() })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('scrollBy', windowScrollBy)
  Element.prototype.scrollBy = elementScrollBy
  window.eval(HTML_RENDER_BOOTSTRAP_SCRIPT)
})
afterEach(() => {
  window.location.hash = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('页内 scrollIntoView 只滚页内', () => {
  it('目标在页面视口外：滚页面自己的视口，窗口方法以窗口为接收者', () => {
    const target = document.getElementById('target')!
    geometry(target, rect(5000, 40), 40, 40)
    geometry(document.documentElement, rect(0, 5040), 1000, 6000)
    expect(() => target.scrollIntoView({ block: 'center' })).not.toThrow()
    // 视口滚动交给 window.scrollBy：目标居中（(5000+5040−1000)/2），没有超出可滚范围
    expect(windowScrollBy).toHaveBeenCalledTimes(1)
    expect(windowScrollBy.mock.calls[0]).toEqual([{ left: 0, top: 4520, behavior: 'auto' }])
    expect(elementScrollBy).not.toHaveBeenCalled()
  })

  it('目标在内层滚动容器里：只滚那个容器，页面视口不动', () => {
    const box = document.getElementById('box')!
    const target = document.getElementById('target')!
    box.style.overflowX = 'auto'
    box.style.overflowY = 'auto'
    geometry(box, rect(100, 300), 300, 1000)
    geometry(target, rect(800, 40), 40, 40)
    geometry(document.documentElement, rect(0, 1000), 1000, 1000)
    target.scrollIntoView({ block: 'center' })
    // 容器自己滚到目标居中；滚完后目标已在页面视口内，视口不动
    expect(elementScrollBy).toHaveBeenCalledTimes(1)
    expect(elementScrollBy.mock.calls[0][0]).toEqual({ left: 0, top: 570, behavior: 'auto' })
    expect(windowScrollBy).not.toHaveBeenCalled()
  })

  it('目标已经在视口内：什么都不滚', () => {
    const target = document.getElementById('target')!
    geometry(target, rect(300, 40), 40, 40)
    geometry(document.documentElement, rect(0, 1000), 1000, 1000)
    target.scrollIntoView({ block: 'nearest' })
    expect(windowScrollBy).not.toHaveBeenCalled()
    expect(elementScrollBy).not.toHaveBeenCalled()
  })
})
