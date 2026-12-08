/**
 * 观测时间线：选中会话的条目按 run 分组顺时排列，实时追加（inspect.event）+
 * 跟随滚动。行 = 时刻 | 层色节点 | 图标 | 标题 | 概览摘要 | 相对偏移 | 瀑布条；
 * 点击行 → 右侧详情。
 * 分组头给 run 的总账（状态 / 轮次 / 耗时 / tokens / 成本），可折叠。
 * 读法控件都在工具条：视图切换、四层过滤、标题过滤、实时跟随。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { IconArrowBarToDown, IconArrowDown, IconPlayerPause, IconSearch } from '@tabler/icons-react'
import type { InspectEntrySummary } from '@/env.d'
import { useConsoleStore } from '@/stores/console'
import { formatDuration } from '@/lib/format-duration'
import { formatTokens } from '@/lib/format-tokens'
import { KINDS, LAYERS, layerDot, summarizeOverview } from './kinds'
import { runStats, timelineRows } from './run-metrics'
import { TraceGraph } from './TraceGraph'
import { Hint } from '@/components/Hint'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DetailSection } from './DetailSection'
import { cn } from 'cn'
import { useHoverSlide } from '@/hooks/use-hover-slide'

/** 时刻 → HH:mm:ss.mmm（毫秒是观学习重点：分片节奏/耗时都要看得到） */
function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

interface RunGroup {
  run: number
  entries: InspectEntrySummary[]
  allEntries: InspectEntrySummary[]
  running: boolean
}

export interface ConsoleTimelineProps {
  /** 中栏视图：时间线（默认）或轨迹图；不传则由本组件自己持有（测试/单页样本直接挂） */
  view?: 'timeline' | 'graph'
  onViewChange?: (view: 'timeline' | 'graph') => void
}

/** 距底多少像素以内算「还在底部」（跟随态不因滚动抖动而误判为翻历史） */
const BOTTOM_SLACK = 24

export function ConsoleTimeline({ view: viewProp, onViewChange }: ConsoleTimelineProps = {}) {
  const [viewLocal, setViewLocal] = useState<'timeline' | 'graph'>('timeline')
  const view = viewProp ?? viewLocal
  const setView = onViewChange ?? setViewLocal
  const sessionId = useConsoleStore((s) => s.sessionId)
  const entries = useConsoleStore((s) => s.entries)
  const layers = useConsoleStore((s) => s.layers)
  const query = useConsoleStore((s) => s.query)
  const setQuery = useConsoleStore((s) => s.setQuery)
  const selectedSeq = useConsoleStore((s) => s.selectedSeq)
  const follow = useConsoleStore((s) => s.follow)
  const setFollow = useConsoleStore((s) => s.setFollow)
  const pending = useConsoleStore((s) => s.pending)
  const toggleLayer = useConsoleStore((s) => s.toggleLayer)
  const selectEntry = useConsoleStore((s) => s.selectEntry)
  const observedRunning = useConsoleStore((s) => sessionId === null ? undefined : s.runningBySession[sessionId])

  const scrollRef = useRef<HTMLDivElement>(null)
  /** 程序滚到底时记下的 scrollTop：onScroll 里靠它区分「跟随滚到底」与「用户翻历史」 */
  const programmaticTop = useRef<number | null>(null)
  // 运行中的瀑布条与已用时按本地时钟走字（引擎只在收尾时记耗时）
  const [now, setNow] = useState(() => Date.now())

  const running = observedRunning === true
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(Date.now()), 100)
    return () => window.clearInterval(timer)
  }, [running])

  // 过滤 + 按 run 分组（组内条目必然连续 —— seq 单调、run 号只增）
  const groups = useMemo<RunGroup[]>(() => {
    const allByRun = new Map<number, InspectEntrySummary[]>()
    for (const entry of entries) { const group = allByRun.get(entry.run); if (group === undefined) allByRun.set(entry.run, [entry]); else group.push(entry) }
    const keyword = query.trim().toLowerCase()
    const visible = entries.filter((e) =>
      layers[KINDS[e.kind].layer] && (keyword === '' || e.title.toLowerCase().includes(keyword) || e.kind.includes(keyword)))
    const result: RunGroup[] = []
    for (const entry of visible) {
      const last = result.at(-1)
      if (last !== undefined && last.run === entry.run) last.entries.push(entry)
      else result.push({
        run: entry.run, entries: [entry],
        allEntries: allByRun.get(entry.run)!,
        running: entry.run === entries.at(-1)!.run && observedRunning === true,
      })
    }
    return result
  }, [entries, layers, query, observedRunning])

  // 实时跟随：可见条目数变化且 follow 开着 → 滚到底。follow 关着（正在翻历史）
  // 不打扰；重新开启时立即回底
  const visibleCount = groups.reduce((n, g) => n + g.entries.length, 0)
  useEffect(() => {
    if (!follow) return
    const el = scrollRef.current
    if (!el) return
    programmaticTop.current = el.scrollHeight - el.clientHeight
    el.scrollTop = el.scrollHeight
  }, [visibleCount, follow])

  // 用户向上翻历史 → 自动暂停跟随，新条目改由底部胶囊提示（不打断阅读）
  const onScroll = () => {
    const el = scrollRef.current
    if (!el || !follow) return
    const top = el.scrollTop
    if (programmaticTop.current !== null && Math.abs(top - programmaticTop.current) < 2) return
    if (el.scrollHeight - el.clientHeight - top > BOTTOM_SLACK) setFollow(false)
  }

  return (
    <div className="@container relative flex h-full min-w-0 flex-col">
      {/* 工具条：视图切换 + 四层过滤 + 标题过滤 + 条数/运行态 + 跟随开关。
          中栏在 1080 窗口里只有 400 上下，逐级按容器宽度收窄：层标签 → 标题过滤 → 条数 */}
      <div className="flex h-11 shrink-0 items-center gap-2 overflow-hidden px-5">
        <div className="flex shrink-0 items-center rounded-md bg-muted p-0.5" role="group" aria-label="中栏视图">
          {(['timeline', 'graph'] as const).map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={view === item}
              className={cn(
                'h-6 shrink-0 whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors',
                view === item ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
              )}
              onClick={() => setView(item)}
            >
              {item === 'timeline' ? '时间线' : '轨迹图'}
            </button>
          ))}
        </div>
        {view === 'timeline' && (
          <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="观测层过滤">
            {LAYERS.map((layer) => (
              <button
                key={layer.id}
                type="button"
                aria-pressed={layers[layer.id]}
                aria-label={`显示${layer.label}层`}
                title={`显示${layer.label}层`}
                className={cn(
                  'flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
                  !layers[layer.id] && 'opacity-45'
                )}
                onClick={() => toggleLayer(layer.id)}
              >
                <span className={cn('size-1.5 shrink-0 rounded-full', layer.dot)} />
                <span className="hidden @[560px]:inline">{layer.label}</span>
              </button>
            ))}
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {view === 'timeline' && (
            <>
              <div className="relative hidden w-40 shrink-0 @[720px]:block">
                <IconSearch className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="过滤标题 / 事件名"
                  aria-label="过滤标题或事件名"
                  className="h-7 border-0 bg-muted pr-2 pl-7 text-xs"
                />
              </div>
              <span className="hidden shrink-0 text-xs tabular-nums text-muted-foreground @[480px]:block">{visibleCount} 条</span>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            className={cn('h-7 shrink-0 gap-1.5 whitespace-nowrap px-2 text-xs', view === 'graph' && 'invisible')}
            aria-pressed={follow}
            aria-hidden={view === 'graph'}
            tabIndex={view === 'graph' ? -1 : 0}
            onClick={() => setFollow(!follow)}
          >
            {follow ? <IconArrowBarToDown className="size-[14px]" /> : <IconPlayerPause className="size-[14px]" />}
            {follow ? '实时跟随' : '已暂停'}
          </Button>
        </div>
      </div>

      {view === 'graph' ? (
        // 轨迹图自带工具条（run 选择 + 节点/边计数），不再套时间线的滚动容器
        <div className="min-h-0 flex-1">
          <TraceGraph
            entries={entries}
            selectedSeq={selectedSeq}
            onSelect={(seq) => void selectEntry(seq)}
          />
        </div>
      ) : (
        <div ref={scrollRef} onScroll={onScroll} className="scroll-fade-y scroll-fade-edges min-h-0 flex-1 overflow-y-auto px-5 pt-1 pb-8">
          {sessionId === null ? (
            <EmptyHint text="左侧选择一个会话，或去主窗口发一条消息。" />
          ) : groups.length === 0 ? (
            <EmptyHint text={entries.length === 0
              ? '暂无观测记录 —— 发送一条消息后这里会实时出现（最近记录落盘，重启应用也可回看）。控制台上线前的历史对话没有观测存档。'
              : '当前过滤条件下没有条目。'} />
          ) : (
            <div className="flex flex-col gap-6">
              {entries[0].seq > 1 && (
                <p className="text-xs text-muted-foreground">仅显示留存尾部 · 更早的记录已随环形上限淘汰</p>
              )}
              {groups.map((group) => (
                <RunBlock
                  key={`${group.run}-${group.entries[0].seq}`}
                  group={group}
                  now={group.running ? now : group.allEntries.at(-1)!.ts}
                  selectedSeq={selectedSeq}
                  onSelect={(seq) => void selectEntry(seq)}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {pending > 0 && view === 'timeline' && (
        <Button
          size="sm"
          className="absolute bottom-4 left-1/2 h-7 -translate-x-1/2 gap-1.5 rounded-full px-3 shadow-md"
          onClick={() => setFollow(true)}
        >
          <IconArrowDown className="size-3.5" />
          {pending} 条新记录
        </Button>
      )}
    </div>
  )
}

function EmptyHint({ text }: { text: string }) {
  return <p className="px-2 py-8 text-xs leading-relaxed text-muted-foreground">{text}</p>
}

/** 一个 run 的分组：头行（预览 + 总账）+ 条目行列表 */
function RunBlock({
  group,
  now,
  selectedSeq,
  onSelect,
}: {
  group: RunGroup
  now: number
  selectedSeq: number | null
  onSelect: (seq: number) => void
}) {
  // 本组条目行之间的悬停滑动（选中行自带底色，不停上去）
  const slide = useHoverSlide()
  const started = group.allEntries[0]
  const preview = started.kind === 'run.started' ? started.title.replace(/^run #\d+ · /, '') : ''
  const lastKind = group.allEntries.at(-1)!.kind
  const status =
    lastKind === 'run.completed' ? '完成' : lastKind === 'run.failed' ? '失败' : group.running ? '进行中' : '未见终态'
  const statusClass =
    lastKind === 'run.failed' ? 'text-destructive' : status === '进行中' ? 'text-emerald-600 dark:text-emerald-500' : 'text-muted-foreground'
  const stats = runStats(group.allEntries, now, group.running)
  // 瀑布条按整段 run 的时间轴定位（过滤掉的条目仍占时间），行只取自己那一格
  const timeline = timelineRows(group.allEntries, now, group.running)
  const rowBySeq = new Map(timeline.rows.map((row) => [row.entry.seq, row]))

  return (
    <DetailSection title={`Run #${group.run}${preview !== '' ? ` · ${preview}` : ''}`} appearance="row" trailing={
        <span className="ml-auto flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
          <span className={cn('flex items-center gap-1.5', statusClass)}>
            {status === '进行中' && <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />}
            {status}
          </span>
          {stats.turns !== null && <span className="tabular-nums">{stats.turns} 轮</span>}
          <span className="tabular-nums">{formatDuration(stats.durationMs, 1)}</span>
          {stats.totalTokens !== null && <span className="tabular-nums">{formatTokens(stats.totalTokens)} tok</span>}
          {stats.cost !== null && <span className="tabular-nums">${stats.cost.toFixed(3)}</span>}
        </span>
      }>
      <ul
        ref={slide.containerRef}
        data-console-rows
        className={cn(
          slide.containerClassName,
          'relative flex flex-col',
          // 时间轴导轨：行左侧一条贯穿细线，层色节点压在上面
          'before:absolute before:top-2 before:bottom-2 before:left-[19px] before:w-px before:bg-border'
        )}
      >
        {slide.pill}
        {group.entries.map((entry) => (
          <EntryRow
            key={entry.seq}
            entry={entry}
            row={rowBySeq.get(entry.seq)}
            totalMs={timeline.totalMs}
            live={group.running && entry.seq === group.allEntries.at(-1)!.seq}
            selected={entry.seq === selectedSeq}
            onSelect={onSelect}
          />
        ))}
      </ul>
    </DetailSection>
  )
}

function EntryRow({
  entry,
  row,
  totalMs,
  live,
  selected,
  onSelect,
}: {
  entry: InspectEntrySummary
  row: { offsetMs: number; spanMs: number } | undefined
  totalMs: number
  /** 本 run 的末条且 run 仍在跑：瀑布条实时拉长（下一条还没来） */
  live: boolean
  selected: boolean
  onSelect: (seq: number) => void
}) {
  const kind = KINDS[entry.kind]
  const Icon = kind.icon
  const dot = layerDot(kind.layer)
  const summary = summarizeOverview(entry)
  const offsetMs = row?.offsetMs ?? 0
  const spanMs = row?.spanMs ?? 0

  return (
    <li>
      {/* Hint 覆写 button render：行内已 truncate 截断，悬停气泡看全标题 + 概要 */}
      <Hint tip={`${entry.title}${summary !== '' ? ` · ${summary}` : ''}`} side="right">
        <button
          type="button"
          data-hover-slide
          className={cn(
            'relative flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left',
            selected ? 'bg-foreground/6' : 'hover:bg-foreground/4'
          )}
          onClick={() => void onSelect(entry.seq)}
        >
          <span className={cn('absolute left-[15px] size-2 shrink-0 rounded-full ring-[3px] ring-background', dot)} />
          <span className="w-[104px] shrink-0 pl-6 text-xs tabular-nums text-muted-foreground">
            {formatTime(entry.ts)}
          </span>
          <Icon className="size-[15px] shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-sm">{entry.title}</span>
          {summary !== '' && (
            <span className="hidden min-w-0 truncate text-xs text-muted-foreground @[520px]:block">{summary}</span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-2.5 text-xs tabular-nums text-muted-foreground/70">
            +{(offsetMs / 1000).toFixed(2)}
          </span>
          <span className="relative hidden h-1.5 w-24 shrink-0 @[560px]:block before:absolute before:inset-x-0 before:top-1/2 before:h-px before:bg-border">
            <i
              className={cn('absolute inset-y-0 rounded-xs', dot, live && 'animate-pulse')}
              style={{
                left: `${Math.min(100, (offsetMs / totalMs) * 100)}%`,
                width: `${Math.max(1, (spanMs / totalMs) * 100)}%`
              }}
            />
          </span>
        </button>
      </Hint>
    </li>
  )
}
