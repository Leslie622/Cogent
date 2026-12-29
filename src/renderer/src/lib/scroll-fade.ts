/** 滚动边缘提示：按滚动位置把 data-scroll-left/right/top/bottom 投影到 DOM，
 *  样式由 globals.css 的 .scroll-fade-* + .scroll-fade-edges 负责（只有还能滚向的那一侧渐隐）。
 *
 *  两层入口：
 *  - startScrollFadeEdges()：渲染进程启动时挂一次的全局管理器。MutationObserver 扫描带
 *    .scroll-fade-edges 的元素（含 Portal 弹层的挂载/卸载、class 增减），自动订阅与清理；
 *    子树内的 childList 变动会顺带让最近的受管容器重新量边。业务容器因此只需挂类：
 *    `scroll-fade-y scroll-fade-edges`（横向 scroll-fade-x，双向 scroll-fade-xy）。
 *  - observeScrollFade()：单节点订阅，供需要 RefObject 的横向面包屑/标签栏（use-horizontal-scroll-fade）复用。
 *
 *  为什么不用纯 CSS 的 animation-timeline: scroll(self)：Electron 40 实测，内容在滚到末尾时收缩
 *  （消息流压缩、列表过滤）scrollTop 被钳回 0 后动画不重新求值，不可滚动的容器顶部渐隐残留；
 *  ResizeObserver + scroll 监听没有这个问题。
 *  短内容（可滚动距离不到两条渐隐带）整轴不遮：24px 遮罩会吃掉大半行程，短列表滚动看起来像粘住。 */
import type { RefObject } from 'react'

export type ScrollFadeAxis = 'x' | 'y' | 'both'
export type ScrollFadeTarget = HTMLElement | RefObject<HTMLElement | null> | null | undefined

/** LTR 视口在端点可能有不到 1px 的取整差，不能让已完整露出的内容继续被遮淡。 */
const EDGE_TOLERANCE_PX = 1

/** 渐隐带默认宽度，与 scroll.css 的 --scroll-fade-size 缺省值一致。 */
const DEFAULT_FADE_SIZE_PX = 24
/** 可滚动距离不到两条渐隐带时不遮：24px 遮罩会吃掉大半行程，短列表滚动看起来像粘住。 */
const MIN_SCROLL_RANGE_BANDS = 2

const EDGES = {
  x: ['data-scroll-left', 'data-scroll-right'],
  y: ['data-scroll-top', 'data-scroll-bottom'],
} as const

export type ScrollFadeSubscription = { measure: () => void; schedule: () => void; stop: () => void }

// 各容器共用一拍：先读完全部几何，再写边缘属性，避免容器之间反复强制布局。
const pendingMeasures = new Set<() => () => void>()
let measureFrame: number | undefined
function scheduleMeasure(read: () => () => void): void {
  pendingMeasures.add(read)
  measureFrame ??= requestAnimationFrame(() => {
    measureFrame = undefined
    const jobs = [...pendingMeasures]; pendingMeasures.clear()
    const writes = jobs.map(job => job())
    for (const write of writes) write()
  })
}

/** 订阅一个滚动容器的边缘状态。measure 可由外部在子树变动后主动触发。 */
export function subscribeScrollFade(node: HTMLElement, axis: ScrollFadeAxis): ScrollFadeSubscription {
  const axes: ('x' | 'y')[] = axis === 'both' ? ['x', 'y'] : [axis]
  const observedChildren = new Set<Element>()
  // 只在订阅时读一次：短内容阈值跟随容器实际覆盖的 --scroll-fade-size；滚动帧里不读计算样式。
  const fadeSize = (() => {
    const value = Number.parseFloat(getComputedStyle(node).getPropertyValue('--scroll-fade-size'))
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_FADE_SIZE_PX
  })()
  const minScrollRange = fadeSize * MIN_SCROLL_RANGE_BANDS
  const schedule = (): void => scheduleMeasure(read)
  const observer = new ResizeObserver(schedule)
  function observeNewChildren() {
    for (const child of observedChildren) if (child.parentElement !== node) { observer.unobserve(child); observedChildren.delete(child) }
    for (const child of node.children) {
      if (observedChildren.has(child)) continue
      observedChildren.add(child)
      observer.observe(child)
    }
  }
  function read(): () => void {
    observeNewChildren()
    const flags: Array<[string, boolean]> = []
    for (const a of axes) {
      const [start, end] = EDGES[a]
      // 可滚动距离不到两条渐隐带：该轴完全不遮，否则遮罩会盖住整段可滚动行程。
      if (a === 'x') {
        const max = node.scrollWidth - node.clientWidth
        const scrollable = max > minScrollRange
        flags.push([start, scrollable && node.scrollLeft > EDGE_TOLERANCE_PX], [end, scrollable && max - node.scrollLeft > EDGE_TOLERANCE_PX])
      } else {
        const max = node.scrollHeight - node.clientHeight
        const scrollable = max > minScrollRange
        flags.push([start, scrollable && node.scrollTop > EDGE_TOLERANCE_PX], [end, scrollable && max - node.scrollTop > EDGE_TOLERANCE_PX])
      }
    }
    return () => { for (const [attribute, value] of flags) node.toggleAttribute(attribute, value) }
  }
  const measure = (): void => read()()
  observer.observe(node)
  node.addEventListener('scroll', schedule, { passive: true })
  measure()
  return {
    measure,
    schedule,
    stop: () => {
      observer.disconnect()
      pendingMeasures.delete(read)
      if (pendingMeasures.size === 0 && measureFrame !== undefined) { cancelAnimationFrame(measureFrame); measureFrame = undefined }
      node.removeEventListener('scroll', schedule)
      for (const a of axes) {
        node.removeAttribute(EDGES[a][0])
        node.removeAttribute(EDGES[a][1])
      }
    },
  }
}

/** 单节点订阅，返回取消函数。 */
export function observeScrollFade(node: HTMLElement, axis: ScrollFadeAxis): () => void {
  return subscribeScrollFade(node, axis).stop
}

/** 由方向类名推断要观察的轴（scroll-fade-edges 元素必须带其一）；CodeMirror 视口固定纵向。 */
export function scrollFadeAxisOf(node: Element): ScrollFadeAxis | null {
  if (node.classList.contains('cm-scroller')) return 'y'
  if (node.classList.contains('scroll-fade-xy')) return 'both'
  if (node.classList.contains('scroll-fade-x')) return 'x'
  if (node.classList.contains('scroll-fade-y') || node.classList.contains('scroll-fade-b')) return 'y'
  return null
}

/** 受管选择器：显式挂 .scroll-fade-edges 的容器 + CodeMirror 视口（统一纵向）。 */
const SELECTOR = '.scroll-fade-edges, .cm-scroller'

/** 全局管理器：渲染进程启动时挂到 document.body 一次，返回整体停止函数。无 ResizeObserver 的环境静默跳过。 */
export function startScrollFadeEdges(root: ParentNode = document.body): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  const managed = new Map<HTMLElement, ScrollFadeSubscription>()
  const axes = new WeakMap<Element, ScrollFadeAxis>()
  const attach = (node: Element) => {
    if (!node.matches(SELECTOR)) return
    const axis = scrollFadeAxisOf(node)
    if (axis !== null && !managed.has(node as HTMLElement)) { axes.set(node, axis); managed.set(node as HTMLElement, subscribeScrollFade(node as HTMLElement, axis)) }
  }
  const detach = (node: Element) => {
    managed.get(node as HTMLElement)?.stop()
    managed.delete(node as HTMLElement)
  }
  const visit = (node: Node, fn: (element: Element) => void) => {
    if (!(node instanceof Element)) return
    if (node.matches(SELECTOR)) fn(node)
    if (node.firstElementChild !== null) node.querySelectorAll(SELECTOR).forEach(fn)
  }
  const isHoverSlideProbe = (node: Node): boolean => node instanceof HTMLElement && node.hasAttribute('data-hover-slide-probe')
  // 按 rAF 合并高频流式 DOM 变动，避免每条微任务批次都重复遍历与测量。
  let pendingRecords: MutationRecord[] = []
  let mutationFrame: number | undefined
  const flushMutations = () => {
    mutationFrame = undefined
    if (typeof ResizeObserver === 'undefined') { pendingRecords = []; return }
    const records = pendingRecords
    pendingRecords = []
    const dirty = new Set<HTMLElement>()
    for (const record of records) {
      const target = record.target
      if (!(target instanceof Element)) continue
      if (record.type === 'attributes') {
        // 流式正文有大量无关class变化；只有真正的受管身份/轴变化才拆装。
        const axis = target.matches(SELECTOR) ? scrollFadeAxisOf(target) : null
        if (managed.has(target as HTMLElement) && axis === axes.get(target)) { dirty.add(target as HTMLElement); continue }
        detach(target); attach(target)
        continue
      }
      let structuralChange = false
      for (const node of record.removedNodes) {
        if (isHoverSlideProbe(node)) continue
        structuralChange = true
        visit(node, detach)
      }
      for (const node of record.addedNodes) {
        if (isHoverSlideProbe(node)) continue
        structuralChange = true
        visit(node, attach)
      }
      if (!structuralChange) continue
      // 子树变动（列表过滤、折叠展开、整批替换）后让最近的受管容器重新量边；同批合并去重
      const owner = target.closest(SELECTOR)
      if (owner !== null && managed.has(owner as HTMLElement)) dirty.add(owner as HTMLElement)
    }
    for (const owner of dirty) managed.get(owner)?.measure()
  }
  const observer = new MutationObserver((records) => {
    pendingRecords.push(...records)
    mutationFrame ??= requestAnimationFrame(flushMutations)
  })
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
  visit(root, attach)
  if (!(root instanceof Element)) root.querySelectorAll(SELECTOR).forEach(attach)
  return () => {
    observer.disconnect()
    if (mutationFrame !== undefined) { cancelAnimationFrame(mutationFrame); mutationFrame = undefined }
    pendingRecords = []
    for (const subscription of managed.values()) subscription.stop()
    managed.clear()
  }
}
