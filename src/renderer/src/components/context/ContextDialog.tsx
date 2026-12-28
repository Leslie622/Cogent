/**
 * 上下文窗口详情弹窗：总览（统计 / 地图或方格 / 内容 / 走势）与分区页（手风琴原文）。
 * 宽度 896px；分区页隐藏右上关闭，由底部「关闭」收口（对齐 magpie ctxtext）。
 */
import { useMemo, useState } from 'react'
import type { ContextPartKind, SessionContextResult } from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { formatTokens } from '@/lib/format-tokens'
import { ContextLegend } from './ContextLegend'
import { ContextMap } from './ContextMap'
import { ContextPartPage } from './ContextPartPage'
import { ContextSeries } from './ContextSeries'
import { CONTEXT_KIND_BG, CONTEXT_KIND_LABEL, CONTEXT_KIND_ORDER } from './palette'
import { useContextOverview } from './use-context-overview'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string | null
}

const PAGE_ROWS = 6

export function ContextDialog({ open, onOpenChange, sessionId }: Props) {
  const [at, setAt] = useState<string | null>(null)
  const [look, setLook] = useState<'map' | 'grid'>(() => {
    try { return localStorage.getItem('cogent.ctxLook') === 'grid' ? 'grid' : 'map' }
    catch { return 'map' }
  })
  const [focus, setFocus] = useState<ContextPartKind | null>(null)
  const [highlight, setHighlight] = useState<ContextPartKind | 'free' | null>(null)
  const [page, setPage] = useState<{ kind: ContextPartKind; item: string | null } | null>(null)
  const [showAll, setShowAll] = useState(false)
  const { data, loading, error, reload } = useContextOverview(sessionId, open, at)

  const changeLook = (next: 'map' | 'grid') => {
    setLook(next)
    try { localStorage.setItem('cogent.ctxLook', next) }
    catch { /* 视图偏好写入失败不影响当次切换。 */ }
  }

  const parts = useMemo(() => {
    if (data === null) return []
    return [...data.parts].sort((a, b) => CONTEXT_KIND_ORDER[a.kind] - CONTEXT_KIND_ORDER[b.kind])
  }, [data])
  const part = page === null ? undefined : parts.find((candidate) => candidate.kind === page.kind)
  const free = data?.contextWindow != null ? Math.max(0, data.contextWindow - data.tokens) : 0
  // 分区页「回复」用的两个数：锚点是第几次请求；总览数据变了让正开着的「回复」重取。
  const requestIndex = at !== null && data !== null ? data.series.findIndex((point) => point.id === at) : -1
  const requestNo = requestIndex >= 0 ? requestIndex + 1 : null
  const revision = data !== null ? `${data.tokens}/${data.series.length}` : ''
  const rows = useMemo(() => {
    if (data === null) return []
    const all = data.parts.flatMap((entry) => entry.items.map((item) => ({ kind: entry.kind, item })))
    return all.sort((a, b) => b.item.tokens - a.item.tokens)
  }, [data])
  const shownRows = focus === null ? rows : rows.filter((row) => row.kind === focus)
  const most = Math.max(1, ...rows.map((row) => row.item.tokens))

  /** 真正关闭：清掉分区页 / 快照 / 筛选，下次打开回到当前的总览。 */
  const reset = () => {
    setPage(null)
    setAt(null)
    setFocus(null)
    setHighlight(null)
    setShowAll(false)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // 二级视图（分区页）里点弹窗外面或按 Esc：只退回总览，一层一层退，不连弹窗一起关。
        if (!next && page !== null) {
          setPage(null)
          return
        }
        if (!next) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent
        className="flex h-[min(904px,calc(100vh-2rem))] max-h-[calc(100vh-2rem)] w-[896px] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-6 sm:max-w-none"
        scrollFade={false}
        showCloseButton={page === null}
      >
        <DialogTitle className="sr-only">上下文窗口</DialogTitle>
        {/* 分区页的 key = 页面身份：换分区 / 换聚焦条目 / 换快照时整页重挂，展开与「回复」状态自然归零。 */}
        {page !== null && part !== undefined ? (
          <ContextPartPage
            key={`${sessionId ?? ''}\u0000${at ?? ''}\u0000${page.kind}\u0000${page.item ?? ''}`}
            sessionId={sessionId ?? ''}
            at={at}
            kind={page.kind}
            part={part}
            focusItem={page.item}
            requestNo={requestNo}
            revision={revision}
            onBack={() => setPage(null)}
            onClose={() => {
              reset()
              onOpenChange(false)
            }}
          />
        ) : (
          <Overview
            data={data}
            loading={loading}
            error={error}
            at={at}
            look={look}
            focus={focus}
            highlight={highlight}
            shownRows={shownRows}
            most={most}
            showAll={showAll}
            free={free}
            onLook={changeLook}
            onFocus={setFocus}
            onHighlight={setHighlight}
            onShowAll={() => setShowAll(true)}
            onOpenPage={(kind, item) => {
              setHighlight(null)
              setPage({ kind, item: item ?? null })
            }}
            onSelectAt={(point) => setAt(point)}
            onBackToNow={() => setAt(null)}
            onReload={() => void reload()}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function Overview({
  data,
  loading,
  error,
  at,
  look,
  focus,
  highlight,
  shownRows,
  most,
  showAll,
  free,
  onLook,
  onFocus,
  onHighlight,
  onShowAll,
  onOpenPage,
  onSelectAt,
  onBackToNow,
  onReload
}: {
  data: SessionContextResult | null
  loading: boolean
  error: string | null
  at: string | null
  look: 'map' | 'grid'
  focus: ContextPartKind | null
  highlight: ContextPartKind | 'free' | null
  shownRows: Array<{ kind: ContextPartKind; item: { name: string; tokens: number; n?: number; tag?: string } }>
  most: number
  showAll: boolean
  free: number
  onLook: (look: 'map' | 'grid') => void
  onFocus: (kind: ContextPartKind | null) => void
  onHighlight: (kind: ContextPartKind | 'free' | null) => void
  onShowAll: () => void
  onOpenPage: (kind: ContextPartKind, item?: string) => void
  onSelectAt: (id: string) => void
  onBackToNow: () => void
  onReload: () => void
}) {
  if (error !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <p className="text-sm text-muted-foreground">上下文明细暂不可用</p>
        <Button variant="outline" size="xs" onClick={onReload}>重试</Button>
      </div>
    )
  }
  if (data === null) {
    if (loading) return <OverviewSkeleton />
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">暂无上下文数据</div>
    )
  }

  const pct = data.contextWindow != null && data.contextWindow > 0 ? data.tokens / data.contextWindow : null
  const room = at !== null ? null : computeRoom(data)
  const cachePct = data.cache !== null ? (data.cache.read / data.cache.total) * 100 : null

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto">
      <div className="flex min-w-0 items-center gap-2 pr-6">
        <span className="text-base font-semibold">上下文窗口</span>
        {/* 右侧留出弹窗自带关闭钮的位置：p-6 内距下它会伸进内容区 12px，不留会与这里的按钮贴死 */}
        {at !== null && (
          <Button variant="ghost" size="xs" className="ml-auto" onClick={onBackToNow}>
            回到当前
          </Button>
        )}
      </div>

      <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-3.5">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            已用上下文
          </div>
          <div className="flex items-baseline gap-1.5">
            <b className="text-2xl font-semibold tracking-tight tabular-nums">{formatTokens(data.tokens)}</b>
            <span className="text-sm text-muted-foreground">/</span>
            <span className="text-sm text-muted-foreground">{data.contextWindow != null ? formatTokens(data.contextWindow) : '—'} token</span>
          </div>
          <span className="text-xs text-muted-foreground">
            {pct !== null ? `已用 ${(pct * 100).toFixed(2)}%` : '窗口未知'}
            {room !== null ? ` · ${room}` : ''}
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">提示词缓存</span>
          {cachePct === null ? (
            <span className="text-xs text-muted-foreground">供应商未报缓存</span>
          ) : (
            <>
              <div className="flex items-baseline gap-1.5">
                <b className="text-2xl font-semibold tracking-tight tabular-nums">{cachePct.toFixed(1)}%</b>
                <span className="text-sm text-muted-foreground">命中</span>
              </div>
              <span className="relative block h-1.5 overflow-hidden rounded-full bg-muted">
                <span className="absolute inset-y-0 left-0 rounded-full bg-chart-5" style={{ width: `${cachePct}%` }} />
              </span>
              <span className="text-xs text-muted-foreground">
                {formatTokens(data.cache!.read)} 来自缓存 · {formatTokens(data.cache!.total - data.cache!.read)} 新增
                {data.cacheAverage !== null ? ` · 本会话平均 ${(data.cacheAverage * 100).toFixed(1)}%` : ''}
              </span>
            </>
          )}
        </div>
      </div>

      <ContextMap
        parts={data.parts}
        free={free}
        look={look}
        highlight={highlight}
        onOpen={({ part, item }) => onOpenPage(part.kind, item)}
      />
      <ContextLegend
        parts={data.parts}
        free={free}
        look={look}
        onLook={onLook}
        onHover={onHighlight}
        onOpen={(kind) => onOpenPage(kind)}
      />

      <div className="flex flex-col gap-2">
        <Tabs
          value={focus ?? 'all'}
          onValueChange={(value) => onFocus(value === 'all' ? null : (value as ContextPartKind))}
        >
          <TabsList className="h-7">
            <TabsTrigger value="all" className="px-2 text-xs">
              全部
            </TabsTrigger>
            {data.parts.map((entry) => (
              <TabsTrigger key={entry.kind} value={entry.kind} className="px-2 text-xs">
                {CONTEXT_KIND_LABEL[entry.kind]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex flex-col gap-0.5">
          {(showAll ? shownRows : shownRows.slice(0, PAGE_ROWS)).map(({ kind, item }) => {
            const label = (kind === 'files' || kind === 'memory') && item.name.includes('/') ? item.name.slice(item.name.lastIndexOf('/') + 1) : item.name
            const dir = (kind === 'files' || kind === 'memory') && item.name.includes('/') ? item.name.slice(0, item.name.lastIndexOf('/') + 1) : ''
            return (
              <Button
                key={`${kind}:${item.name}`}
                variant="ghost"
                className="h-8 w-full justify-start gap-2 px-2 text-sm font-normal"
                onClick={() => onOpenPage(kind, item.name)}
              >
                <span className={cn('size-1.5 shrink-0 rounded-full', CONTEXT_KIND_BG[kind])} />
                <span className="min-w-0 truncate font-medium">{label}</span>
                {dir !== '' && <span className="min-w-0 truncate text-xs text-muted-foreground">{dir}</span>}
                {item.n !== undefined && item.n > 1 && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">×{item.n}</span>}
                {item.tag !== undefined && (
                  <code className="shrink-0 rounded-md bg-foreground/[0.05] px-1.5 py-0.5 font-mono text-xs text-muted-foreground">{item.tag}</code>
                )}
                <span className="ml-auto flex w-20 shrink-0 items-center gap-2">
                  <span className="relative h-1 flex-1 overflow-hidden rounded-full bg-muted">
                    <span className={cn('absolute inset-y-0 left-0 rounded-full', CONTEXT_KIND_BG[kind])} style={{ width: `${Math.max(2, (item.tokens / most) * 100)}%` }} />
                  </span>
                  <span className="w-11 text-right text-xs text-muted-foreground tabular-nums">{formatTokens(item.tokens)}</span>
                </span>
              </Button>
            )
          })}
        </div>
        {!showAll && shownRows.length > PAGE_ROWS && (
          <Button variant="ghost" size="xs" className="w-fit" onClick={onShowAll}>
            显示全部 {shownRows.length} 项
          </Button>
        )}
      </div>

      <div className="grid grid-cols-[max-content_minmax(0,1fr)_max-content] items-center gap-x-3 gap-y-1 rounded-xl bg-foreground/[0.035] px-3.5 py-2.5">
        <span className="col-span-2 min-w-0 truncate text-xs text-muted-foreground">
          {data.detail === 'replayed' ? '历史回放 · ' : ''}本会话 {data.turns} 轮
        </span>
        <span className="justify-self-end text-xs text-muted-foreground">{data.series.length} 次请求</span>
        <span className="text-xs font-medium text-muted-foreground">本会话</span>
        <div className="min-w-0">
          <ContextSeries
            series={data.series}
            window={data.contextWindow}
            threshold={data.compactionThreshold}
            at={at}
            onSelect={(point) => onSelectAt(point.id)}
          />
        </div>
        <span />
      </div>
    </div>
  )
}

/** 首帧骨架：尺寸贴近真实总览，弹窗高度固定，数据到达只替换内容不跳框。 */
function OverviewSkeleton() {
  return (
    <div className="flex animate-pulse flex-col gap-3.5" aria-busy="true" aria-label="读取上下文">
      <div className="h-5 w-24 rounded bg-muted" />
      <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-3.5">
        <div className="flex flex-col gap-2">
          <div className="h-3 w-16 rounded bg-muted" />
          <div className="h-8 w-40 rounded bg-muted" />
          <div className="h-3 w-52 rounded bg-muted" />
        </div>
        <div className="flex flex-col gap-2">
          <div className="h-3 w-16 rounded bg-muted" />
          <div className="h-8 w-28 rounded bg-muted" />
          <div className="h-1.5 w-full rounded-full bg-muted" />
          <div className="h-3 w-40 rounded bg-muted" />
        </div>
      </div>
      <div className="w-full rounded-lg bg-muted" style={{ aspectRatio: '1000 / 320' }} />
      <div className="flex items-center gap-3">
        {Array.from({ length: 7 }, (_, index) => (
          <div key={index} className="h-3 w-20 rounded bg-muted" />
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="h-8 rounded-md bg-muted" />
        ))}
        <div className="h-4 w-24 rounded bg-muted" />
      </div>
      <div className="rounded-xl bg-muted px-3.5 py-2.5">
        <div className="h-10 w-full rounded bg-background/60" />
      </div>
    </div>
  )
}

function computeRoom(data: SessionContextResult): string | null {
  if (data.contextWindow === null || data.contextWindow <= 0) return null
  const free = Math.max(0, data.contextWindow - data.tokens)
  if (data.series.length < 2) return `剩余 ${formatTokens(free)}`
  const steps: number[] = []
  for (let i = 1; i < data.series.length; i += 1) {
    const delta = data.series[i].tokens - data.series[i - 1].tokens
    if (delta > 0) steps.push(delta)
  }
  if (steps.length === 0) return `剩余 ${formatTokens(free)}`
  steps.sort((a, b) => a - b)
  const step = steps[steps.length >> 1] ?? 0
  if (step <= 0) return `剩余 ${formatTokens(free)}`
  const room = Math.floor(free / step)
  return room >= 100 ? null : `约还能容纳 ${room} 个请求`
}
