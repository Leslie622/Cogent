/** 只管理源码视图的 DOM 生命周期；滚动、原生选择与虚拟行都归当前文件标签。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { VirtualizedFile, VirtualFileMetrics } from '@pierre/diffs'
import { useFilePreviewStore, type FileViewState, type Preview } from '@/stores/file-preview'
import { applyCodeSelection, clearCodeHighlights, readCodeSelection, updateCodeHighlights, visibleCodeRanges } from './code-dom'
import { clampCodeSelection, codeLineAt, type CodeDocument, type CodeMatch, type CodeSearchQuery, type CodeSelection } from './code-text'
import { waitForReferenceView } from '@/lib/files/reference-views'

export function useCodeView(source: CodeDocument, tabId: string | undefined, active: boolean, query: CodeSearchQuery, matches: CodeMatch[], highlightName: string) {
  const container = useRef<HTMLDivElement>(null)
  const initial = useRef(tabId === undefined ? undefined : useFilePreviewStore.getState().views[tabId])
  const generation = useRef(tabId === undefined ? undefined : (useFilePreviewStore.getState().byTab[tabId] as Preview | undefined)?.generation).current
  const [selection, setSelection] = useState(() => clampCodeSelection(initial.current?.selection ?? { anchor: 0, head: 0 }, source.text.length))
  const [lineHeight, setLineHeight] = useState(20)
  const metrics = useRef<VirtualFileMetrics>({ lineHeight: 20, hunkLineCount: 50, diffHeaderHeight: 0, hunkSeparatorHeight: 0, fileGap: 0 })
  const rendered = useRef<{ node: HTMLElement; instance: VirtualizedFile } | null>(null)
  const scroller = useRef<HTMLDivElement | null>(null)
  const latest = useRef({ active, query, matches, selection })
  latest.current = { active, query, matches, selection }
  const lastScroll = useRef({ scrollTop: initial.current?.scrollTop ?? 0, scrollLeft: initial.current?.scrollLeft ?? 0 })
  const restoringScroll = useRef(true)
  const pendingSelection = useRef(initial.current?.selection !== undefined)
  const target = useRef<number | null>(null)
  const targetScrollTop = useRef<number | null>(null)
  const frame = useRef<number | null>(null)
  const selectionListener = useRef<(() => void) | null>(null)
  const reference = useRef<{ range: CodeMatch; others: CodeMatch[]; rendered: boolean; until?: AbortSignal } | null>(null)
  const referenceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clearReference = useCallback(() => {
    reference.current?.until?.removeEventListener('abort', clearReference)
    reference.current = null
    clearTimeout(referenceTimer.current)
    clearCodeHighlights(highlightName + '-reference')
  }, [highlightName])

  const write = useCallback((patch: FileViewState) => {
    if (tabId !== undefined) useFilePreviewStore.getState().setView(tabId, patch, generation)
  }, [tabId, generation])

  const refresh = useCallback(() => {
    const view = rendered.current, scroll = scroller.current
    if (view === null || scroll === null || !latest.current.active) return
    const root = view.node.shadowRoot
    if (root === null || root.querySelector('[data-line]') === null) return
    if (restoringScroll.current) {
      scroll.scrollTop = lastScroll.current.scrollTop
      scroll.scrollLeft = lastScroll.current.scrollLeft
      restoringScroll.current = false
    }
    if (target.current !== null) {
      const index = codeLineAt(source, target.current)
      const line = root.querySelector<HTMLElement>(`[data-line][data-line-index="${index}"]`)
      const rect = line?.getBoundingClientRect()
      if (rect !== undefined && rect.height > 0) {
        scroll.scrollTop = Math.max(0, scroll.scrollTop + rect.top - scroll.getBoundingClientRect().top + rect.height / 2 - scroll.clientHeight / 2)
        target.current = null
      } else {
        // 未挂载的行先用实例公开的累计高度进入视口，下一次 onPostRender 再以真实行纠偏。
        let top = view.instance.top ?? 0
        for (let previous = 0; previous < index; previous++) top += view.instance.getLineHeight(previous)
        scroll.scrollTop = Math.max(0, top + view.instance.getLineHeight(index) / 2 - scroll.clientHeight / 2)
      }
      targetScrollTop.current = scroll.scrollTop
      lastScroll.current = { scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft }
    }
    const current = latest.current.selection
    updateCodeHighlights(highlightName, visibleCodeRanges(root, source, latest.current.matches))
    updateCodeHighlights(highlightName + '-selection', visibleCodeRanges(root, source, [{ from: Math.min(current.anchor, current.head), to: Math.max(current.anchor, current.head) }]))
    const quote = reference.current
    if (quote !== null) {
      const ranges = visibleCodeRanges(root, source, [quote.range])
      updateCodeHighlights(highlightName + '-reference', [...ranges, ...visibleCodeRanges(root, source, quote.others)])
      const viewport = scroll.getBoundingClientRect()
      quote.rendered = ranges.some(range => Array.from(range.getClientRects()).some(rect =>
        rect.bottom > viewport.top && rect.top < viewport.bottom && rect.right > viewport.left && rect.left < viewport.right))
    }
    if (pendingSelection.current && applyCodeSelection(root, source, current)) pendingSelection.current = false
  }, [source, highlightName])
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const postRender = useCallback((node: HTMLElement, instance: unknown) => {
    // File 在 Virtualizer 上下文中公开返回 VirtualizedFile；不访问其私有缓存。
    rendered.current = { node, instance: instance as VirtualizedFile }
    refreshRef.current()
  }, [])

  const choose = useCallback((value: CodeSelection, center = true) => {
    latest.current.selection = value
    setSelection(value)
    pendingSelection.current = true
    if (center) target.current = Math.min(value.anchor, value.head)
    write({ selection: value })
    refreshRef.current()
  }, [write])

  const readReferenceSelection = () => {
    const root = rendered.current?.node.shadowRoot
    return root == null ? null : readCodeSelection(root, source)
  }

  const revealReference = async (range: CodeMatch, signal: AbortSignal, others: CodeMatch[], until?: AbortSignal): Promise<void> => {
    signal.throwIfAborted()
    clearReference()
    const request = { range, others, rendered: false, until }
    reference.current = request
    target.current = range.from
    try {
      await waitForReferenceView(() => {
        if (reference.current !== request || !latest.current.active) throw new Error('源码定位已取消')
        refreshRef.current()
        return request.rendered ? true : undefined
      }, signal)
      if (until === undefined) referenceTimer.current = setTimeout(clearReference, 2200)
      else until.addEventListener('abort', clearReference, { once: true })
    } catch (error) {
      if (reference.current === request) clearReference()
      throw error
    }
  }

  useLayoutEffect(() => {
    const scroll = container.current!.firstElementChild as HTMLDivElement
    scroller.current = scroll
    scroll.dataset.codeScroll = ''
    scroll.tabIndex = 0
    scroll.setAttribute('aria-label', '源码内容')
    const currentSelection = () => {
      const root = rendered.current?.node.shadowRoot
      return latest.current.active && !pendingSelection.current && root != null ? readCodeSelection(root, source) ?? latest.current.selection : latest.current.selection
    }
    const save = () => {
      const current = latest.current
      if (current.active && !restoringScroll.current) lastScroll.current = { scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft }
      // selectionchange 与 scroll 都可能尚在事件队列；退出信号读取现有 DOM，而不等待事件。
      current.selection = currentSelection()
      write({ ...lastScroll.current, selection: current.selection, searchQuery: current.query })
    }
    const onScroll = () => {
      if (!latest.current.active || restoringScroll.current) return
      if (target.current !== null && scroll.scrollTop !== targetScrollTop.current) target.current = null
      lastScroll.current = { scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft }
      write(lastScroll.current)
    }
    const onSelection = () => {
      const view = rendered.current
      if (!latest.current.active || view === null || view.node.shadowRoot === null || pendingSelection.current) return
      const value = readCodeSelection(view.node.shadowRoot, source)
      if (value === null) return
      latest.current.selection = value
      setSelection(value)
      write({ selection: value })
    }
    const onPointerDown = () => {
      // 用户开始新选区后，停止补写旧的程序选区，交还原生文本选择。
      pendingSelection.current = false
      target.current = null
      clearReference()
    }
    const onWheel = () => {
      const quote = reference.current
      if (quote !== null && (quote.until === undefined || !quote.rendered)) {
        target.current = null
        clearReference()
      }
    }
    selectionListener.current = onSelection
    const onCopy = (event: ClipboardEvent) => {
      const value = currentSelection()
      if (!latest.current.active || value.anchor === value.head || event.clipboardData === null) return
      event.preventDefault()
      event.clipboardData.setData('text/plain', source.text.slice(Math.min(value.anchor, value.head), Math.max(value.anchor, value.head)))
    }
    const measure = () => {
      const computed = getComputedStyle(container.current!), value = Number.parseFloat(computed.lineHeight)
      // JSDOM 无排版；真实 Chromium 返回 px 行高。空值不应覆盖实例现有度量。
      if (!Number.isFinite(value) || value <= 0 || metrics.current.lineHeight === value) return
      restoringScroll.current = true
      pendingSelection.current = latest.current.selection.anchor !== latest.current.selection.head
      metrics.current = { ...metrics.current, lineHeight: value }
      setLineHeight(value)
    }
    scroll.addEventListener('scroll', onScroll, { passive: true })
    scroll.addEventListener('pointerdown', onPointerDown)
    scroll.addEventListener('wheel', onWheel, { passive: true })
    scroll.addEventListener('copy', onCopy)
    window.addEventListener('workspace:save-view-state', save)
    // 行高只受主题/字号与字体加载影响，不受水平拖拽宽度影响；不再挂 ResizeObserver 避免拖拽每帧调用 getComputedStyle 强制样式刷新。
    const appearance = new MutationObserver(measure)
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
    const contentTheme = container.current!.closest<HTMLElement>('[data-content-theme]')
    if (contentTheme !== null) appearance.observe(contentTheme, { attributes: true, attributeFilter: ['style', 'data-code-size', 'data-code-font'] })
    let alive = true
    const fonts = (document as Partial<Pick<Document, 'fonts'>>).fonts
    if (fonts !== undefined) void fonts.ready.then(() => { if (alive) measure() }, () => {})
    measure()
    refreshRef.current()
    return () => {
      alive = false
      save()
      appearance.disconnect()
      scroll.removeEventListener('scroll', onScroll)
      scroll.removeEventListener('pointerdown', onPointerDown)
      scroll.removeEventListener('wheel', onWheel)
      scroll.removeEventListener('copy', onCopy)
      window.removeEventListener('workspace:save-view-state', save)
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      clearCodeHighlights(highlightName, highlightName + '-selection')
      clearReference()
      scroller.current = null
      selectionListener.current = null
    }
  }, [source, write, highlightName, clearReference])

  useLayoutEffect(() => {
    if (!active) return
    const listener = () => selectionListener.current?.()
    document.addEventListener('selectionchange', listener)
    return () => document.removeEventListener('selectionchange', listener)
  }, [active])

  useLayoutEffect(() => {
    if (active) {
      restoringScroll.current = true
      pendingSelection.current = latest.current.selection.anchor !== latest.current.selection.head || initial.current?.selection !== undefined
      refreshRef.current()
    } else { clearReference(); clearCodeHighlights(highlightName, highlightName + '-selection') }
  }, [active, highlightName, clearReference])

  useEffect(() => {
    if (!active) return
    const activation = requestAnimationFrame(() => {
      const view = rendered.current
      if (view === null || container.current!.getBoundingClientRect().height === 0) return
      // Pierre隐藏时删掉code但保留renderRange；同范围恢复会跳过绘制。
      // IO回调可能晚于此帧，先用公开可见性接口恢复，再强制重建当前范围。
      view.instance.setVisibility(true)
      view.instance.rerender()
      view.instance.reconcileHeights()
      refreshRef.current()
    })
    return () => cancelAnimationFrame(activation)
  }, [active, lineHeight])

  useEffect(() => {
    write({ searchQuery: query })
    if (!active) return
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      rendered.current?.instance.reconcileHeights()
      refreshRef.current()
    })
    return () => { if (frame.current !== null) cancelAnimationFrame(frame.current) }
  }, [active, query, matches, selection, lineHeight, write])

  const getShadowRoot = useCallback(() => rendered.current?.node.shadowRoot ?? null, [])

  return { container, selection, choose, postRender, metrics: metrics.current, lineHeight, hasSavedSelection: initial.current?.selection !== undefined,
    readReferenceSelection, revealReference, getShadowRoot }
}
