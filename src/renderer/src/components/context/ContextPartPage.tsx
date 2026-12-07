/**
 * 分区页（对齐 magpie ctxtext）：一个分区一屏，条目手风琴就地展开原文。
 * 段 = 角色标签 + 名称 + 复制 + 正文；图片段按需取 base64；底部「全部 · N / 回复 / 关闭」。
 * 「回复」跟随正在看的范围：会话内容里展开着某一轮取该轮，回放着某次请求取该次请求，
 * 否则是当前上下文的全部回复（按轮分组，默认收起，点组头展开）。
 * 顶栏返回用 Button icon-sm，底部「全部 / 回复」用 shadcn Tabs 分段控件、「关闭」用 Button 默认档，
 * 滚动区沿用全局滚动条。不设说明文案：回复的范围写在顶栏标题里。
 */
import { useEffect, useRef, useState } from 'react'
import type { ContextPart, ContextPartKind, ContextPiece, ContextReplyGroup, SessionContextItemResult, SessionContextReplyResult } from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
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
  /** 所选请求在走势里的序号（锚点命中走势点时），只用于「回复」的说明行 */
  requestNo: number | null
  /** 总览数据的修订号（已用 / 请求次数）：上下文变了，正开着的「回复」跟着重取 */
  revision: string
  onBack: () => void
  onClose: () => void
}

interface ItemState {
  loading: boolean
  failed?: boolean
  data?: SessionContextItemResult
}

interface ReplyState {
  /** 取数时的范围；与当前范围不同即视为还没取到 */
  scope: string
  failed: boolean
  data?: SessionContextReplyResult
}

/** groups 是后加的可选字段：旧 Host 不回时整份按未分组平铺。 */
const groupsOf = (reply: SessionContextReplyResult): ContextReplyGroup[] =>
  reply.groups ?? (reply.pieces.length === 0 ? [] : [{ turn: null, name: '', tokens: reply.tokens, from: 0, to: reply.pieces.length }])

export function ContextPartPage({ sessionId, at, kind, part, focusItem, requestNo, revision, onBack, onClose }: Props) {
  const [open, setOpen] = useState<string | null>(focusItem)
  const [items, setItems] = useState<Map<string, ItemState>>(new Map())
  const loaded = useRef(new Set<string>())
  const [reply, setReply] = useState<ReplyState | null>(null)
  const [showReply, setShowReply] = useState(false)
  const [attempt, setAttempt] = useState(0)
  /** 回复视图里展开的轮（按轮序号）；默认全部收起，换页重挂后同样 */
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set())
  // 「回复」的范围：会话内容里展开着某一轮 → 该轮（轮条目带 turn 序号）；否则由锚点决定（回放 = 该次请求，当前 = 全部）
  const scopeTurn = part.items.find((item) => item.name === open)?.turn
  const scope = `${revision}|${scopeTurn ?? '*'}@${at ?? ''}`
  const tint = showReply ? CONTEXT_KIND_VAR.chat : CONTEXT_KIND_VAR[kind]
  const totalTokens = part.items.reduce((sum, item) => sum + item.tokens, 0)

  useEffect(() => {
    if (open === null || loaded.current.has(open)) return
    loaded.current.add(open)
    let cancelled = false
    let settled = false
    const settle = (state: ItemState) => {
      settled = true
      if (!cancelled) setItems((current) => new Map(current).set(open, state))
    }
    setItems((current) => new Map(current).set(open, { loading: true }))
    void window.cogent
      .engineRequest('session.contextItem', { sessionId, ...(at !== null ? { at } : {}), kind, name: open })
      .then((data) => settle({ loading: false, data }))
      .catch((error: unknown) => {
        settle({ loading: false, failed: true })
        console.warn('读取上下文条目失败', error)
      })
    return () => {
      cancelled = true
      // 被打断的请求不算已取：开发态 StrictMode 挂载后会立刻清掉 effect 再跑一遍，标记留着会让
      // 第二遍直接跳过，而第一遍的结果已作废，进入页面就展开的那一条就永远停在「读取中」。
      if (!settled) loaded.current.delete(open)
    }
  }, [open, sessionId, at, kind, attempt])

  // 每次切到「回复」都重取：同范围已有数据时先留旧画面，取回后替换。
  useEffect(() => {
    if (!showReply) return
    let cancelled = false
    void window.cogent
      .engineRequest('session.contextReply', { sessionId, ...(at !== null ? { at } : {}), ...(scopeTurn !== undefined ? { turn: scopeTurn } : {}) })
      .then((data) => {
        if (!cancelled) setReply({ scope, failed: false, data })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        console.warn('读取回复失败', error)
        setReply({ scope, failed: true })
      })
    return () => {
      cancelled = true
    }
  }, [showReply, scope, scopeTurn, sessionId, at, attempt])

  const current = reply !== null && reply.scope === scope ? reply : null
  const replyPieces = current?.data?.pieces ?? []
  const groups = current?.data !== undefined ? groupsOf(current.data) : []
  // 只有一组（或一组都没有）且没有正文时才用整屏空态；多轮并列时空轮留在组头写明「无回复正文」。
  const replyEmpty = groups.length <= 1 && replyPieces.length === 0
  const emptyText =
    scopeTurn !== undefined ? '这一轮没有回复正文' : at !== null ? '这次请求没有回复正文' : '当前上下文里没有回复'
  // 顶栏交代「回复」的范围：只看一轮 / 一次请求时没有组头，问题预览放进顶栏；全部回复在右侧写轮数。
  const title = showReply
    ? scopeTurn !== undefined
      ? `第 ${scopeTurn} 轮的回复`
      : at !== null
        ? `${requestNo !== null ? `第 ${requestNo} 次请求` : '所选请求'}的回复`
        : '全部回复'
    : CONTEXT_KIND_LABEL[kind]
  const preview = showReply && groups.length === 1 ? groups[0]?.prompt : undefined
  const allTurns = showReply && scopeTurn === undefined && at === null && groups.length > 0 ? `${groups.length} 轮 · ` : ''

  const toggleTurn = (turn: number) =>
    setExpanded((current) => {
      const next = new Set(current)
      if (!next.delete(turn)) next.add(turn)
      return next
    })

  const retryItem = (name: string) => {
    loaded.current.delete(name)
    setAttempt((value) => value + 1)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label="返回总览" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <span className="size-2 shrink-0 rounded-full" style={{ background: tint }} />
        <span className="min-w-0 truncate text-base font-semibold">{title}</span>
        {preview !== undefined && <span className="min-w-0 truncate text-xs text-muted-foreground">{preview}</span>}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {showReply
            ? current?.data !== undefined
              ? `${allTurns}${formatTokens(current.data.tokens)} token`
              : ''
            : `${formatTokens(totalTokens)} token`}
        </span>
      </div>

      {/* 滚动条走全局统一样式；不要加 scrollbar-width / scrollbar-thin，Chromium 下会绕过定制变成系统原生条 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {showReply ? (
          <div className="flex flex-col gap-4">
            {current?.failed === true && (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                读取回复失败
                <Button variant="outline" size="xs" onClick={() => setAttempt((value) => value + 1)}>
                  重试
                </Button>
              </div>
            )}
            {current?.data === undefined && current?.failed !== true && (
              <p className="py-6 text-center text-xs text-muted-foreground">读取中…</p>
            )}
            {current?.data !== undefined && replyEmpty && (
              <p className="py-6 text-center text-xs text-muted-foreground">{emptyText}</p>
            )}
            {groups.map((group) => (
              <ReplyGroup
                key={`${group.turn}:${group.from}`}
                group={group}
                pieces={replyPieces.slice(group.from, group.to)}
                headed={groups.length > 1}
                expanded={expanded.has(group.turn ?? -1)}
                onToggle={toggleTurn}
                sessionId={sessionId}
                at={at}
                tint={tint}
              />
            ))}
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
                    {state?.failed === true && (
                      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                        读取失败
                        <Button variant="outline" size="xs" onClick={() => retryItem(item.name)}>
                          重试
                        </Button>
                      </div>
                    )}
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
        {/* 「全部 / 回复」是二选一的视图切换，与总览的内容筛选、地图/方格切换同为 shadcn Tabs 分段控件 */}
        <Tabs
          value={showReply ? 'reply' : 'all'}
          onValueChange={(value) => {
            const toReply = value === 'reply'
            setShowReply(toReply)
            if (!toReply) setOpen(null)
          }}
        >
          <TabsList className="h-7">
            <TabsTrigger value="all" className="px-2 text-xs">
              全部{CONTEXT_KIND_LABEL[kind]} · {part.items.length}
            </TabsTrigger>
            <TabsTrigger value="reply" className="px-2 text-xs">
              回复
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button className="ml-auto" onClick={onClose}>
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

/**
 * 一轮回复：多轮并列时带组头（轮号、问题预览、token），默认收起，点组头展开 / 收起这一轮，各轮互不影响；
 * 没有正文的轮只在组头写明「无回复正文」；单轮时由说明行交代范围。
 */
function ReplyGroup({
  group,
  pieces,
  headed,
  expanded,
  onToggle,
  sessionId,
  at,
  tint
}: {
  group: ContextReplyGroup
  pieces: ContextPiece[]
  headed: boolean
  expanded: boolean
  onToggle: (turn: number) => void
  sessionId: string
  at: string | null
  tint: string
}) {
  const body = pieces.map((piece, index) => (
    <PieceView key={`${group.from + index}`} sessionId={sessionId} at={at} kind="chat" name="" index={index} piece={piece} tint={tint} />
  ))
  if (!headed) return <section className="flex flex-col gap-2.5">{body}</section>

  const meta = (
    <>
      <span className="shrink-0 text-xs font-medium">{group.name}</span>
      {group.prompt !== undefined && <span className="min-w-0 truncate text-xs text-muted-foreground">{group.prompt}</span>}
      <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
        {pieces.length === 0 ? '无回复正文' : formatTokens(group.tokens)}
      </span>
    </>
  )
  return (
    <section className="flex flex-col gap-1">
      {pieces.length === 0 ? (
        <div className="flex h-9 min-w-0 items-center gap-2 px-2">
          {/* 没有可展开的内容，不放折叠箭头；占位让轮号与其他轮对齐 */}
          <span className="size-3.5 shrink-0" />
          {meta}
        </div>
      ) : (
        <Button
          variant="ghost"
          className="h-9 w-full justify-start gap-2 px-2 font-normal"
          aria-expanded={expanded}
          onClick={() => onToggle(group.turn ?? -1)}
        >
          <ChevronDown className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', !expanded && '-rotate-90')} />
          {meta}
        </Button>
      )}
      {expanded && pieces.length > 0 && <div className="flex flex-col gap-2.5 pt-1.5">{body}</div>}
    </section>
  )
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
  const [moreFailed, setMoreFailed] = useState(false)
  const [image, setImage] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  // 回复段不属于当前条目，Host 在 ref 里给出它真正的位置；条目段就是「本条目的第 N 段」。
  const refKind = piece.ref?.kind ?? kind
  const refName = piece.ref?.name ?? name
  const refPiece = piece.ref?.piece ?? index

  useEffect(() => {
    setText(piece.text ?? '')
    setCopied(false)
    setMoreFailed(false)
  }, [piece])

  useEffect(() => {
    if (piece.image === undefined) return
    let cancelled = false
    void window.cogent
      .engineRequest('session.contextImage', { sessionId, ...(at !== null ? { at } : {}), kind: refKind, name: refName, piece: refPiece })
      .then((data) => {
        if (!cancelled) setImage(`data:${data.mimeType};base64,${data.dataBase64}`)
      })
      .catch((error: unknown) => console.warn('读取上下文图片失败', error))
    return () => {
      cancelled = true
    }
  }, [piece, sessionId, at, refKind, refName, refPiece])

  const more = async () => {
    setBusy(true)
    try {
      const next = await window.cogent.engineRequest('session.contextText', {
        sessionId,
        ...(at !== null ? { at } : {}),
        kind: refKind,
        name: refName,
        piece: refPiece,
        offset: text.length
      })
      setText((current) => current + next.text)
      setMoreFailed(false)
    } catch (error) {
      setMoreFailed(true)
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
              {moreFailed ? '续取失败 · 重试' : '显示更多'}
            </Button>
          )}
        </>
      )}
    </div>
  )
}
