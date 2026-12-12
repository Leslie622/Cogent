/**
 * 元素是否靠近可见范围（对话内 HTML 可视化）：只在这一范围内挂载页面，未查看的旧页面不在后台执行。
 * 首次同步量一次（入屏的那一批当帧就开始装载），之后交给 IntersectionObserver。
 * 根取最近的滚动容器（消息流的视口）：留白要加在它身上，否则被它裁住的块算作不可见，滚进来才开始装载。
 */
import { useLayoutEffect, useState, type RefObject } from 'react'

/** 视口外多远之内保持装载（CSS px）：约一屏，滚到时页面已经就绪 */
export const HTML_RENDER_VIEWPORT_MARGIN = 800

function nearestScroller(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
  }
  return null
}

export function useNearViewport(ref: RefObject<HTMLElement | null>, margin = HTML_RENDER_VIEWPORT_MARGIN): boolean {
  const [near, setNear] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    const root = nearestScroller(element)
    const bounds = root === null ? { top: 0, bottom: window.innerHeight } : root.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    setNear(box.bottom >= bounds.top - margin && box.top <= bounds.bottom + margin)
    if (typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) setNear(entry.isIntersecting)
    }, { root: root === null ? undefined : root, rootMargin: `${margin}px 0px` })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, margin])
  return near
}
