/**
 * 对话内的可视化块（对话内 HTML 可视化）：RTL + jsdom。聚焦「块自己的编排」——
 * 授权的申请、释放与丢失重装；主题变化不重载；高度贴合内容与重挂占位；受信操作都从这份授权出发；
 * 网络查看器只留占位。真实 iframe 的装载、透明背景与滚动协调另由 Electron 阅读检查验证。
 */
import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HtmlRenderReference } from '@/env.d'
import type { HtmlRenderLost, HtmlRenderView } from '@shared/ipc'
import { HtmlRenderBlock } from '@/components/agent/html-render/HtmlRenderBlock'
import { useAppearanceStore } from '@/stores/appearance'

const reference = (index = 1): HtmlRenderReference => ({
  version: 1,
  renderId: `0f0e0d0c-0b0a-0908-0706-${String(index).padStart(12, '0')}`,
  title: `季度销量 ${index}`,
  sha256: 'a'.repeat(64),
  height: 480,
  heights: [[320, 900], [728, 500]]
})

const view = (index = 1): HtmlRenderView => ({
  leaseId: `lease-${index}`,
  url: `cogent-html://${index.toString(16).padStart(48, '0')}/page.html#cogent-theme=%7B%7D&cogent-contain-scroll&cogent-clear-background`,
  title: `季度销量 ${index}`,
  sha256: 'a'.repeat(64),
  height: 480,
  heights: [[320, 900], [728, 500]],
  imageUrlBase: `cogent-html://${index.toString(16).padStart(48, '0')}/image/`
})

/** jsdom 没有文字测量：源码视图（CodeMirror）的测量空转，同 composer-mcp.test.ts */
Range.prototype.getClientRects = (): DOMRectList => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] })
let lost: ((event: HtmlRenderLost) => void) | undefined
let lostOff: () => void
const bridge = {
  acquire: vi.fn<(params: { sessionId: string; renderId: string; theme: unknown }) => Promise<HtmlRenderView>>(),
  release: vi.fn<(params: { leaseId: string }) => Promise<{ ok: true }>>(),
  source: vi.fn<(params: { leaseId: string }) => Promise<{ html: string; sha256: string }>>(),
  exportHtml: vi.fn<(params: { leaseId: string }) => Promise<{ canceled: boolean; path?: string }>>(),
  openLink: vi.fn<(params: { leaseId: string; url: string }) => Promise<{ ok: true }>>(),
  setTheme: vi.fn<(params: unknown) => Promise<{ ok: true }>>(),
  onLost: vi.fn((callback: (event: HtmlRenderLost) => void) => {
    lost = callback
    return () => {
      lostOff()
    }
  })
}

beforeEach(() => {
  lost = undefined
  lostOff = vi.fn()
  vi.stubGlobal('cogent', { htmlRender: bridge })
  bridge.acquire.mockReset().mockImplementation(() => Promise.resolve(view()))
  bridge.release.mockReset().mockResolvedValue({ ok: true })
  bridge.source.mockReset().mockResolvedValue({ html: '<!doctype html><title>t</title>', sha256: 'a'.repeat(64) })
  bridge.exportHtml.mockReset().mockResolvedValue({ canceled: true })
  bridge.openLink.mockReset().mockResolvedValue({ ok: true })
  bridge.onLost.mockClear()
  useAppearanceStore.setState({ colorMode: 'light' })
  // jsdom 没有布局：块按正文列的宽度算帧高
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 728, height: 480, top: 0, left: 0, right: 728, bottom: 480, x: 0, y: 0, toJSON: () => ({}) })
})
afterEach(() => {
  useAppearanceStore.setState({ colorMode: 'light' })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 等申请链落定并拿到页面节点 */
async function mounted(container: HTMLElement): Promise<HTMLIFrameElement> {
  let node: HTMLIFrameElement | null = null
  await waitFor(() => {
    node = container.querySelector('iframe')
    expect(node).not.toBeNull()
  })
  expect(node!.getAttribute('src')).toBe(view().url)
  return node!
}
/** 页面经桥发来一条消息（来源核对要认这个 frame 的窗口） */
function pageSends(frame: HTMLIFrameElement, data: unknown): void {
  const event = new MessageEvent('message', { data })
  Object.defineProperty(event, 'source', { value: frame.contentWindow })
  act(() => { window.dispatchEvent(event) })
}
const settle = async (): Promise<void> => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
}

describe('可视化块：授权与装载', () => {
  it('网络查看器没有桌面壳：只显示标题与「需在桌面应用中查看」，不申请授权', () => {
    vi.stubGlobal('cogent', undefined)
    const { container } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    expect(container.querySelector('iframe')).toBeNull()
    expect(screen.getByText('季度销量 1')).toBeInTheDocument()
    expect(screen.getByText('需在桌面应用中查看')).toBeInTheDocument()
    expect(bridge.acquire).not.toHaveBeenCalled()
  })

  it('桌面：按会话与引用申请授权，页面入文档后才拿到地址；块高先按测量初值占位', async () => {
    const { container } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    const box = container.firstElementChild as HTMLElement
    expect(box).toHaveAttribute('data-html-render', reference().renderId)
    // 页面报高度之前按测量初值占位：728 宽处测得 500，但提示值 480 更矮（模型有意要矮帧），以提示值为上限
    expect(box.style.height).toBe('480px')
    const frame = await mounted(container)
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
    // 权限策略清空：不给地理位置、摄像头这类原生权限
    expect(frame).toHaveAttribute('allow', '')
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(frame).toHaveAccessibleName('季度销量 1')
    expect(bridge.acquire).toHaveBeenCalledTimes(1)
    expect(bridge.acquire.mock.calls[0][0]).toMatchObject({ sessionId: 's1', renderId: reference().renderId })
    expect(screen.getByRole('button', { name: '全屏查看' })).toBeInTheDocument()
  })

  it('页面报高度后帧贴合内容；重挂时先按记得的高度占位', async () => {
    const first = render(<HtmlRenderBlock reference={reference(2)} sessionId="s1" />)
    const frame = await mounted(first.container)
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/size', params: { height: 912.2 } })
    await settle()
    expect((first.container.firstElementChild as HTMLElement).style.height).toBe('913px')
    first.unmount()
    const again = render(<HtmlRenderBlock reference={reference(2)} sessionId="s1" />)
    // 页面还没报高度：占位就是上次的真实高度，不跳
    expect((again.container.firstElementChild as HTMLElement).style.height).toBe('913px')
    again.unmount()
  })

  it('恶意高度不外溢：超限转帧内滚动，零与负数不收', async () => {
    const { container, unmount } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    const frame = await mounted(container)
    const box = container.firstElementChild as HTMLElement
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/size', params: { height: 1e9 } })
    await settle()
    expect(box.style.height).toBe('20000px')
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/size', params: { height: 0 } })
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/size', params: { height: -40 } })
    await settle()
    expect(box.style.height).toBe('20000px')
    unmount()
  })

  it('主题变化只向页面投递消息：不重新申请，页面节点不换', async () => {
    const { container, unmount } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    const frame = await mounted(container)
    const posted = vi.spyOn(frame.contentWindow!, 'postMessage')
    const acquireTheme = bridge.acquire.mock.calls[0][0].theme as { appearance: string }
    expect(acquireTheme.appearance).toBe('light')
    // iframe 元素的明暗与页面主题一致：不一致时浏览器会在页面画布下铺一层不透明底色，透不出宿主背景
    expect(frame).toHaveStyle({ colorScheme: 'light' })
    act(() => { useAppearanceStore.setState({ colorMode: 'dark' }) })
    await settle()
    expect(bridge.acquire).toHaveBeenCalledTimes(1)
    expect(container.querySelector('iframe')).toBe(frame)
    expect(frame).toHaveStyle({ colorScheme: 'dark' })
    const message = posted.mock.calls.map((call) => call[0] as { jsonrpc: string; method: string; params: { appearance: string } }).find((data) => data.method === 'cogent/theme')
    expect(message?.params.appearance).toBe('dark')
    unmount()
  })
})

describe('可视化块：换宽', () => {
  it('块换宽：帧高先退回引用在这个宽度的测量，并请挂着的页面重量，随后贴合页面报出的高度', async () => {
    let resize: () => void = () => {}
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) {
        resize = () => { callback([], {} as ResizeObserver) }
      }
      observe() {}
      disconnect() {}
    })
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 728, height: 480, top: 0, left: 0, right: 728, bottom: 480, x: 0, y: 0, toJSON: () => ({}) })
    // 提示值不小于列宽处的测量：帧按测量走（728 宽 500，400 宽取 320 档的 900）
    const { container, unmount } = render(<HtmlRenderBlock reference={{ ...reference(7), height: 1000 }} sessionId="s1" />)
    const frame = await mounted(container)
    const box = container.firstElementChild as HTMLElement
    expect(box.style.height).toBe('500px')
    const posted = vi.spyOn(frame.contentWindow!, 'postMessage')
    geometry.mockReturnValue({ width: 400, height: 480, top: 0, left: 0, right: 400, bottom: 480, x: 0, y: 0, toJSON: () => ({}) })
    act(() => { resize() })
    // 不在视口里的页面收不到自己的尺寸变化：宿主开口请它重量
    expect(posted.mock.calls.map((call) => (call[0] as { method?: string }).method)).toContain('cogent/measure')
    expect(box.style.height).toBe('900px')
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/size', params: { height: 1000.4 } })
    await settle()
    expect(box.style.height).toBe('1001px')
    // 只是高度变了、宽度没变：不再打扰页面
    posted.mockClear()
    act(() => { resize() })
    expect(posted).not.toHaveBeenCalled()
    unmount()
  })
})

describe('可视化块：失败、丢失与清理', () => {
  it('申请失败：显示真实原因与重试，没有页面；重试成功后装载', async () => {
    bridge.acquire.mockRejectedValueOnce(new Error('可视化快照缺失或已损坏，无法打开'))
    const { container } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    await settle()
    expect(container.querySelector('iframe')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('可视化快照缺失或已损坏，无法打开')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await mounted(container)
    expect(bridge.acquire).toHaveBeenCalledTimes(2)
  })

  it('frame 丢失：授权还有效，换一个文档重装；连续丢失有上限，超过后等人来重载', async () => {
    const { container, unmount } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    const first = await mounted(container)
    // 丢失通知在授权落定后的 effect 里登记
    const notify = await waitFor(() => {
      expect(lost).toBeTypeOf('function')
      return lost
    })
    for (let round = 0; round < 3; round++) {
      act(() => { notify!({ leaseId: 'lease-1' }) })
      await mounted(container)
    }
    expect(container.querySelector('iframe')).not.toBe(first)
    expect(bridge.acquire).toHaveBeenCalledTimes(1)
    act(() => { notify!({ leaseId: 'lease-1' }) })
    await settle()
    expect(container.querySelector('iframe')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('页面没有正常装载')
    fireEvent.click(screen.getByRole('button', { name: /重新装载/ }))
    await mounted(container)
    expect(bridge.acquire).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('卸载释放授权并停掉丢失通知；严格模式下申请与清理成对，最终只留一份', async () => {
    const { container, unmount } = render(<StrictMode><HtmlRenderBlock reference={reference()} sessionId="s1" /></StrictMode>)
    await mounted(container)
    expect(bridge.acquire).toHaveBeenCalledTimes(1)
    expect(bridge.release).not.toHaveBeenCalled()
    unmount()
    expect(bridge.release).toHaveBeenCalledTimes(1)
    expect(bridge.release.mock.calls[0][0]).toEqual({ leaseId: 'lease-1' })
    expect(lostOff).toHaveBeenCalled()
  })

  it('申请途中卸载：迟到的结果作废，随即退还授权', async () => {
    let resolve!: (value: HtmlRenderView) => void
    bridge.acquire.mockReturnValueOnce(new Promise<HtmlRenderView>((done) => { resolve = done }))
    const { container, unmount } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    await settle()
    expect(container.querySelector('iframe')).toBeNull()
    unmount()
    act(() => { resolve(view()) })
    await settle()
    expect(bridge.release).toHaveBeenCalledTimes(1)
    expect(bridge.release.mock.calls[0][0]).toEqual({ leaseId: 'lease-1' })
    expect(bridge.onLost).not.toHaveBeenCalled()
  })

  it('申请结果已经到了、还没提交时卸载：没人接管这份授权，仍要退还', async () => {
    let resolve!: (value: HtmlRenderView) => void
    bridge.acquire.mockReturnValueOnce(new Promise<HtmlRenderView>((done) => { resolve = done }))
    const { container, unmount } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    await settle()
    // 结果落定、回调已跑（状态更新排上了队），React 还没为它提交：这一刻组件被移除，那次提交不会发生
    resolve(view())
    await Promise.resolve()
    await Promise.resolve()
    expect(container.querySelector('iframe')).toBeNull()
    unmount()
    await settle()
    expect(bridge.release).toHaveBeenCalledTimes(1)
    expect(bridge.release.mock.calls[0][0]).toEqual({ leaseId: 'lease-1' })
    expect(bridge.onLost).not.toHaveBeenCalled()
  })
})

describe('可视化块：受信操作', () => {
  it('全屏是同一份授权的独立实例：对话内的页面不换，关闭后回到一个', async () => {
    const { container, unmount } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    const inline = await mounted(container)
    fireEvent.click(screen.getByRole('button', { name: '全屏查看' }))
    // 全屏在弹窗里（挂在 body 末尾），对话内的实例不动
    const frames = document.querySelectorAll('iframe')
    expect(frames).toHaveLength(2)
    expect(frames[1].getAttribute('src')).toBe(view().url)
    expect(frames[1]).toHaveAttribute('sandbox', 'allow-scripts')
    expect(screen.getByRole('dialog', { name: '季度销量 1' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '放大' }))
    expect(screen.getByRole('button', { name: /缩放 125%/ })).toBeInTheDocument()
    // 焦点在全屏页面里时 Esc 到不了对话文档：页面经桥转来才关闭（真壳阅读检查实况）
    pageSends(frames[1], { jsonrpc: '2.0', method: 'cogent/escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: '季度销量 1' })).not.toBeInTheDocument() })
    fireEvent.click(screen.getByRole('button', { name: '全屏查看' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭全屏' }))
    await settle()
    expect(document.querySelectorAll('iframe')).toHaveLength(1)
    expect(container.querySelector('iframe')).toBe(inline)
    expect(bridge.acquire).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('源码、另存与图片放大都从这份授权出发；链接经 Main 打开', async () => {
    bridge.exportHtml.mockResolvedValue({ canceled: false, path: 'D:\\下载\\季度销量.html' })
    const { container, unmount } = render(<HtmlRenderBlock reference={reference()} sessionId="s1" />)
    const frame = await mounted(container)
    fireEvent.click(screen.getByRole('button', { name: '另存为 HTML' }))
    await settle()
    expect(bridge.exportHtml).toHaveBeenCalledWith({ leaseId: 'lease-1' })
    fireEvent.click(screen.getByRole('button', { name: '查看源码' }))
    await waitFor(() => { expect(bridge.source).toHaveBeenCalledWith({ leaseId: 'lease-1' }) })
    expect(await screen.findByRole('dialog', { name: '成品源码 · 季度销量 1' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭源码' }))
    await settle()
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/openImage', params: { image: 2 } })
    const image = await screen.findByRole('img', { name: '放大的图片' })
    expect(image).toHaveAttribute('src', `${view().imageUrlBase}2`)
    pageSends(frame, { jsonrpc: '2.0', id: 'cogent-link-1', method: 'cogent/openLink', params: { url: 'https://example.com/a', metaKey: false, ctrlKey: true } })
    await settle()
    expect(bridge.openLink).toHaveBeenCalledWith({ leaseId: 'lease-1', url: 'https://example.com/a' })
    // 页面给的图片序号越界、链接不是 http(s)：都不外传
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/openImage', params: { image: -1 } })
    pageSends(frame, { jsonrpc: '2.0', method: 'cogent/openLink', params: { url: 'javascript:alert(1)' } })
    await settle()
    expect(bridge.openLink).toHaveBeenCalledTimes(1)
    unmount()
  })
})
