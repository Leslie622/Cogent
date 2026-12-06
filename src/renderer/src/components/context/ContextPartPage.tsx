/**
 * 分区页（对齐 magpie ctxtext）：一个分区一屏，条目手风琴就地展开原文。
 * 段 = 角色标签 + 名称 + 复制 + 正文；图片段按需取 base64；底部「全部 · N / 回复 / 关闭」。
 */
import { useEffect, useRef, useState } from 'react'
import type { ContextPart, ContextPartKind, ContextPiece, SessionContextItemResult, SessionContextReplyResult } from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { ChevronDown, ChevronLeft, Check, Copy, RotateCw } from 'lucide-react'
import { formatTokens } from '@/lib/format-tokens'
import { CONTEXT_KIND_LABEL, CONTEXT_KIND_VAR } from './palette'

const ROLE_LABEL: Record<ContextPiece['role'], string> = {
  system: '系统提示词',
  user: '用户消息',
  image: '图片',
  thinking: '思考',
  assistant: '助手回复',
  call: '工具调用',
  result: '工具结果'
}

interface Props {
  sessionId: string
  at: string | null
  kind: ContextPartKind
  part: ContextPart
  focusItem: string | null
  onBack: () => void
  onClose: () => void
}

interface ItemState {
  loading: boolean
  data?: SessionContextItemResult
}

export function ContextPartPage({ sessionId, at, kind, part, focusItem, onBack, onClose }: Props) {
  const [open, setOpen] = useState<string | null>(focusItem)
  const [items, setItems] = useState<Map<string, ItemState>>(new Map())
  const loaded = useRef(new Set<string>())
  const [reply, setReply] = useState<SessionContextReplyResult | null>(null)
  const [replyLoading, setReplyLoading] = useState(false)
  const [showReply, setShowReply] = useState(false)
  const tint = CONTEXT_KIND_VAR[kind]
  const totalTokens = part.items.reduce((sum, item) => sum + item.tokens, 0)

  useEffect(() => {
    setOpen(focusItem)
    setItems(new Map())
    loaded.current = new Set()
    setReply(null)
    setShowReply(false)
  }, [kind, focusItem, at, sessionId])

  useEffect(() => {
    if (open === null || loaded.current.has(open)) return
    loaded.current.add(open)
    let cancelled = false
    setItems((current) => new Map(current).set(open, { loading: true }))
    void window.cogent
      .engineRequest('session.contextItem', { sessionId, ...(at !== null ? { at } : {}), kind, name: open })
      .then((data) => {
        if (!cancelled) setItems((current) => new Map(current).set(open, { loading: false, data }))
      })
      .catch((error: unknown) => {
        if (!cancelled) setItems((current) => new Map(current).set(open, { loading: false }))
        console.warn('读取上下文条目失败', error)
      })
    return () => {
      cancelled = true
    }
  }, [open, sessionId, at, kind])

  const toggleReply = () => {
    if (showReply) {
      setShowReply(false)
      return
    }
    setShowReply(true)
    if (reply !== null || replyLoading) return
    setReplyLoading(true)
    void window.cogent
      .engineRequest('session.contextReply', { sessionId, ...(at !== null ? { at } : {}) })
      .then((data) => setReply(data))
      .catch((error: unknown) => console.warn('读取回复失败', error))
      .finally(() => setReplyLoading(false))
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="ghost" size="icon-xs" className="shrink-0" aria-label="返回总览" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <span className="size-2 shrink-0 rounded-full" style={{ background: tint }} />
        <span className="truncate text-base font-semibold">{showReply ? '回复' : CONTEXT_KIND_LABEL[kind]}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {showReply
            ? reply !== null
              ? `${formatTokens(reply.tokens)} token`
              : ''
            : `${formatTokens(totalTokens)} token`}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">即模型实际收到的内容 · 工具输出是引擎裁剪后的版本 · 点图片查看原图</p>

      <div className="min-h-0 flex-1 overflow-y-auto pr-1 [scrollbar-width:thin]">
        {showReply ? (
          <div className="flex flex-col gap-2.5">
            {replyLoading && <p className="py-6 text-center text-xs text-muted-foreground">读取中…</p>}
            {reply?.pieces.map((piece, index) => (
              <PieceView key={index} sessionId={sessionId} at={at} kind={kind} name={part.items[0]?.name ?? ''} index={index} piece={piece} tint={tint} />
            ))}
            {!replyLoading && reply !== null && reply.pieces.length === 0 && (
              <p className="py-6 text-center text-xs text-muted-foreground">这次请求没有回复正文</p>
            )}
          </div>
        ) : (
          part.items.map((item) => {
            const isOpen = open === item.name
            const state = items.get(item.name)
            return (
              <div key={item.name}>
                <Button
                  variant="ghost"
                  className="h-10 w-full justify-start gap-2 px-2 text-sm font-normal"
                  aria-expanded={isOpen}
                  onClick={() => setOpen(isOpen ? null : item.name)}
                >
                  <ChevronDown className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', !isOpen && '-rotate-90')} />
                  <span className="min-w-0 truncate font-medium">{itemLabel(item.name)}</span>
                  {item.n !== undefined && item.n > 1 && (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">×{item.n}</span>
                  )}
                  {item.tag !== undefined && (
                    <code className="shrink-0 rounded-md bg-foreground/[0.05] px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                      {item.tag}
                    </code>
                  )}
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{formatTokens(item.tokens)}</span>
                </Button>
                {isOpen && (
                  <div className="flex flex-col gap-2.5 py-2 pl-6 pr-2">
                    {state?.loading === true && <p className="py-4 text-xs text-muted-foreground">读取中…</p>}
                    {state?.data !== undefined && state.data.pieces.map((piece, index) => (
                      <PieceView key={index} sessionId={sessionId} at={at} kind={kind} name={item.name} index={index} piece={piece} tint={tint} />
                    ))}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
        <Button
          variant="ghost"
          size="xs"
          onClick={() => {
            setShowReply(false)
            setOpen(null)
          }}
        >
          全部{CONTEXT_KIND_LABEL[kind]} · {part.items.length}
        </Button>
        <Button variant={showReply ? 'secondary' : 'ghost'} size="xs" onClick={toggleReply}>
          回复
        </Button>
        <span className="ml-auto" />
        <Button variant="default" size="xs" onClick={onClose}>
          关闭
        </Button>
      </div>
    </div>
  )
}

function itemLabel(name: string): string {
  const normalized = name.replace(/\\/g, '/')
  return normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized
}

function PieceView({
  sessionId,
  at,
  kind,
  name,
  index,
  piece,
  tint
}: {
  sessionId: string
  at: string | null
  kind: ContextPartKind
  name: string
  index: number
  piece: ContextPiece
  tint: string
}) {
  const [text, setText] = useState(piece.text ?? '')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [image, setImage] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    setText(piece.text ?? '')
    setCopied(false)
  }, [piece])

  useEffect(() => {
    if (piece.image === undefined) return
    let cancelled = false
    void window.cogent
      .engineRequest('session.contextImage', { sessionId, ...(at !== null ? { at } : {}), kind, name, piece: index })
      .then((data) => {
        if (!cancelled) setImage(`data:${data.mimeType};base64,${data.dataBase64}`)
      })
      .catch((error: unknown) => console.warn('读取上下文图片失败', error))
    return () => {
      cancelled = true
    }
  }, [piece, sessionId, at, kind, name, index])

  const more = async () => {
    setBusy(true)
    try {
      const next = await window.cogent.engineRequest('session.contextText', {
        sessionId,
        ...(at !== null ? { at } : {}),
        kind,
        name,
        piece: index,
        offset: text.length
      })
      setText((current) => current + next.text)
    } catch (error) {
      console.warn('续取上下文正文失败', error)
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (text.length === 0) return
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <span
          className="inline-flex h-5 shrink-0 items-center rounded-md px-1.5 font-medium"
          style={{ background: `color-mix(in oklab, ${tint} 16%, var(--card))`, color: `color-mix(in oklab, ${tint} 68%, var(--foreground))` }}
        >
          {ROLE_LABEL[piece.role]}
        </span>
        {piece.name !== '' && <code className="min-w-0 truncate font-mono text-xs text-muted-foreground">{piece.name}</code>}
        {piece.text !== undefined && text.length > 0 && (
          <Button variant="ghost" size="icon-xs" className="ml-auto" aria-label="复制" onClick={() => void copy()}>
            {copied ? <Check className="text-chart-5" /> : <Copy />}
          </Button>
        )}
      </div>
      {piece.image !== undefined ? (
        image === null ? (
          <div className="h-24 w-60 animate-pulse rounded-lg bg-muted" />
        ) : (
          <button type="button" className="w-fit cursor-zoom-in" onClick={() => setExpanded((value) => !value)}>
            <img
              src={image}
              alt={piece.name}
              className={cn('block rounded-lg shadow-sm ring-1 ring-foreground/10', expanded ? 'max-w-full' : 'w-[360px] max-w-full')}
            />
          </button>
        )
      ) : (
        <>
          <pre className="code-typography m-0 rounded-lg bg-foreground/[0.035] p-2.5 whitespace-pre-wrap break-words text-foreground">
            {text}
          </pre>
          {piece.hasMoreText === true && (
            <Button variant="ghost" size="xs" className="w-fit" disabled={busy} onClick={() => void more()}>
              {busy ? <RotateCw className="animate-spin" /> : null}
              显示更多
            </Button>
          )}
        </>
      )}
    </div>
  )
}
