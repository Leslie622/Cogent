/** 源码与差异共用的行内评论卡片（草稿态 + 已存评论态），复用项目 Textarea 与柔和聚焦样式。 */
import { useLayoutEffect, useRef, useState } from 'react'
import { IconMessageCircle, IconMessagePlus, IconQuote, IconTrash } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Hint } from '@/components/Hint'
import { matchesShortcut } from '@shared/shortcuts'
import { shortcutText } from '@/lib/shortcut-display'
import { useEngineStore } from '@/stores/engine'

export interface InlineCommentEntry {
  id: string
  kind: 'draft' | 'comment'
  rangeLabel: string
  text: string
}

export function InlineCommentAnnotation({
  entry,
  initialDraft = '',
  busy = false,
  error,
  onCancel,
  onComment,
  onQuote,
  onReply,
  onDelete
}: {
  entry: InlineCommentEntry
  initialDraft?: string
  busy?: boolean
  error?: string
  onCancel?: () => void
  onComment?: (text: string) => void
  onQuote?: (text: string) => void
  onReply?: () => void
  onDelete?: (id: string) => void
}) {
  const [text, setText] = useState(initialDraft)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const trimmed = text.trim()
  const shortcutOverrides = useEngineStore((state) => state.shortcutOverrides)
  const submitHint = `${shortcutText('inlineComment.submit', shortcutOverrides)} 发送`

  useLayoutEffect(() => {
    if (entry.kind !== 'draft') return
    const frame = requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [entry.kind, entry.id])

  if (entry.kind === 'comment') {
    return (
      <div
        data-inline-comment-annotation
        contentEditable={false}
        onPointerDown={event => event.stopPropagation()}
        className="group/comment flex min-w-0 items-start gap-2 border-s-2 border-primary/60 bg-primary/[0.05] px-3 py-2 font-sans text-foreground"
      >
        <span className="flex h-5 shrink-0 items-center">
          <IconMessageCircle className="size-3.5 text-primary/75" aria-hidden="true" />
        </span>
        <p className="m-0 min-w-0 flex-1 text-sm leading-5 whitespace-pre-wrap break-words">{entry.text}</p>
        <div className="-mr-1 flex h-5 shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100">
          {onReply !== undefined && (
            <Hint tip="在此处继续添加评论">
              <Button type="button" variant="ghost" size="icon-xs" aria-label="添加评论" onClick={onReply}>
                <IconMessagePlus className="size-3" />
              </Button>
            </Hint>
          )}
          {onDelete !== undefined && (
            <Hint tip="删除评论">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="删除评论"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => onDelete(entry.id)}
              >
                <IconTrash className="size-3" />
              </Button>
            </Hint>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      data-inline-comment-annotation
      contentEditable={false}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          event.stopPropagation()
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onCancel?.()
        }
      }}
      className="border-s-2 border-primary/60 bg-primary/[0.04] px-3 py-2 font-sans text-foreground caret-foreground"
    >
      <div className="rounded-lg border border-input bg-background transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20">
        <Textarea
          ref={textareaRef}
          data-slot="input-group-control"
          rows={2}
          value={text}
          placeholder="添加评论…"
          aria-label={`对 ${entry.rangeLabel} 添加评论`}
          disabled={busy}
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              event.stopPropagation()
              return
            }
            if (matchesShortcut('inlineComment.submit', event, useEngineStore.getState().shortcutOverrides) && trimmed.length > 0 && !busy) {
              event.preventDefault()
              onComment?.(trimmed)
            }
          }}
          className="min-h-14 resize-y border-0 bg-transparent px-2.5 py-2 text-sm leading-5 shadow-none focus-visible:ring-0"
        />
      </div>
      {error !== undefined && <p role="alert" className="mt-1 text-xs text-destructive">{error}</p>}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <span className="mr-auto text-xs text-muted-foreground/80">{submitHint}</span>
        <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => onCancel?.()}>
          取消
        </Button>
        {onQuote !== undefined && (
          <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => onQuote(trimmed)}>
            <IconQuote className="size-3" />
            引用
          </Button>
        )}
        <Button type="button" variant="default" size="xs" disabled={busy || trimmed.length === 0} onClick={() => onComment?.(trimmed)}>
          评论
        </Button>
      </div>
    </div>
  )
}
