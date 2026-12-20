/** DOCX 和演示文稿在各自沙箱内核对文字，主窗只收选中的摘录。 */
import { useLayoutEffect, useRef } from 'react'
import { waitForReferenceView } from '@/lib/wait-for-view'
import { readSurfaceSelection, readTextSurface } from '../text/dom-text'
import { findQuotedText, selectedText } from '../text/text-reference'
import { useTextHighlight } from '../text/use-text-highlight'
import type { OfficeReferenceSurface, OfficeReferenceView } from './channel'
import { uniqueWordRange } from './word-text'

interface SlideTextView {
  goToPage: (page: number) => void
  measure: NonNullable<OfficeReferenceView['measureSlide']>
  objectAt: (range: Range, excerpt: string) => string | undefined
}

export function useOfficeTextReference(bridge: OfficeReferenceSurface | undefined, active: boolean,
  kind: 'office-text' | 'slide-text', surface: () => { node: HTMLElement; page: number; paragraph?: boolean } | undefined,
  slide?: SlideTextView) {
  const highlight = useTextHighlight(active)
  const live = useRef({ surface, slide }); live.current = { surface, slide }
  useLayoutEffect(() => {
    if (!active || bridge === undefined) return
    return bridge.bind({
      ...(slide !== undefined && { measureSlide: (...args: Parameters<SlideTextView['measure']>) => live.current.slide!.measure(...args) }),
      async read(signal) {
        const view = live.current.surface()
        const selection = view && readSurfaceSelection(view.node)
        if (view === undefined || selection === undefined) throw new Error('请先在文档中选择文字')
        const blocks = view.paragraph ? Array.from(view.node.querySelectorAll('p,td')).filter(node => node.isConnected) : []
        const index = (node: Node) => view.paragraph ? Math.max(1, blocks.findIndex(block => block.contains(node)) + 1) : view.page
        const value = await selectedText(selection.text, selection.start, selection.end, kind,
          index(selection.range.startContainer), index(selection.range.endContainer))
        signal.throwIfAborted()
        const current = live.current.surface()
        if (current?.node !== view.node || current.page !== view.page || !view.node.contains(selection.range.startContainer))
          throw new Error('文档已换页')
        const slideObject = live.current.slide?.objectAt(selection.range, value.excerpt)
        const uniqueWordText = kind === 'office-text' && value.target.line === value.target.endLine && uniqueWordRange(selection.text, value.excerpt) !== undefined
        return { ...value, target: { ...value.target, kind, ...(slideObject !== undefined && { slideObject }), ...(uniqueWordText && { uniqueWordText: true as const }) } }
      },
      async reveal(target, excerpt, signal) {
        if (target.kind !== kind) throw new Error('文档定位类型不匹配')
        if (kind === 'slide-text') live.current.slide?.goToPage(target.line)
        const view = await waitForReferenceView(() => {
          const frame = live.current.surface()
          return frame && (kind !== 'slide-text' || frame.page === target.line) ? frame : undefined
        }, signal)
        const text = readTextSurface(view.node)
        const { from, to } = await findQuotedText(text.text, target, excerpt, true, signal)
        const range = text.range(from, to)
        const current = live.current.surface()
        if (range === undefined || current?.node !== view.node || current.page !== view.page ||
          (target.slideObject !== undefined && live.current.slide?.objectAt(range, excerpt) !== target.slideObject))
          throw new Error('文档位置已变化')
        highlight.show(range)
      },
      ...(kind === 'office-text' && {
        async revealWordText(excerpt: string, signal: AbortSignal) {
          const view = await waitForReferenceView(() => live.current.surface(), signal)
          const text = readTextSurface(view.node)
          const match = uniqueWordRange(text.text, excerpt)
          const range = match === undefined ? undefined : text.range(match.from, match.to)
          signal.throwIfAborted()
          if (range === undefined || live.current.surface()?.node !== view.node) throw new Error('网页流式视图无法核实同一处文字')
          highlight.show(range)
        }
      })
    })
  }, [active, bridge, kind, highlight.show, slide !== undefined])
  return highlight.css
}
