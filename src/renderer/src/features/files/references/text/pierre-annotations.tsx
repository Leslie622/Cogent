/** TextPreview 与 DiffPreview 共用的 Pierre 行内评论渲染、视口宽度同步与分组工具。 */
import { useEffect, type RefObject } from 'react'
import { InlineCommentAnnotation, type InlineCommentEntry } from '../InlineCommentAnnotation'

export interface PierreAnnotationGroup {
  entries: InlineCommentEntry[]
}

/** 同步可见滚动视口宽度给 Pierre CSS 变量，避免横向滚动时行内评论框溢出右侧或压住滚动条。
 *  仅在存在行内评论/草稿（enabled=true）时才写自定义属性：在大型 Shadow DOM 祖先上逐帧写 CSS 变量会触发整棵子树重算样式。 */
export function useAnnotationViewportWidth(
  containerRef: RefObject<HTMLElement | null>,
  resolveScrollEl: (root: HTMLElement) => HTMLElement | null,
  enabled = true,
  key?: unknown
): void {
  useEffect(() => {
    const root = containerRef.current
    if (root === null) return
    if (!enabled) {
      root.style.removeProperty('--cogent-annotation-max-width')
      return
    }
    if (typeof ResizeObserver === 'undefined') return
    let lastWidth = -1
    let frame: number | null = null
    const syncNow = () => {
      const scroll = resolveScrollEl(root)
      const width = scroll?.clientWidth || root.clientWidth
      if (width > 0 && width !== lastWidth) {
        lastWidth = width
        root.style.setProperty('--cogent-annotation-max-width', `${width}px`)
      }
    }
    const schedule = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        syncNow()
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(root)
    const inner = resolveScrollEl(root)
    if (inner !== null) observer.observe(inner)
    syncNow()
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [containerRef, resolveScrollEl, enabled, key])
}

export function renderPierreAnnotationEntries({
  entries,
  busy,
  error,
  enabled,
  draftOpen,
  onCancel,
  onQuote,
  onComment,
  onReply,
  onDelete
}: {
  entries: readonly InlineCommentEntry[]
  busy: boolean
  error?: string
  enabled: boolean
  draftOpen: boolean
  onCancel: () => void
  onQuote: (note: string) => void
  onComment: (note: string) => void
  onReply?: () => void
  onDelete: (refId: string) => void
}) {
  const lastCommentIndex = entries.findLastIndex(entry => entry.kind === 'comment')
  return (
    <div className="flex flex-col gap-1">
      {entries.map((entry, idx) => (
        <InlineCommentAnnotation
          key={entry.id}
          entry={entry}
          busy={entry.kind === 'draft' && busy}
          error={entry.kind === 'draft' ? error : undefined}
          onCancel={onCancel}
          onQuote={onQuote}
          onComment={onComment}
          onReply={enabled && !draftOpen && idx === lastCommentIndex ? onReply : undefined}
          onDelete={onDelete}
        />
      ))}
    </div>
  )
}
