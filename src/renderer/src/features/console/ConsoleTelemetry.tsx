/**
 * 控制台遥测条：当前 run 的运行态与实时指标，全部由已加载的条目派生（run-metrics）。
 * 引擎不推「已运行多久」「每秒多少事件」，运行中由本地 ticker 现算 —— 与轨迹图节点
 * 右上角的已用时同一思路，run 收尾后定格在末条时间戳。
 */
import { useEffect, useMemo, useState } from 'react'
import { useConsoleStore } from '@/stores/console'
import { formatDuration } from '@/lib/format-duration'
import { formatTokens } from '@/lib/format-tokens'
import { cn } from 'cn'
import { eventsPerSecond, firstChunkDelay, runStats } from './run-metrics'

const TICK_MS = 100

export function ConsoleTelemetry() {
  const entries = useConsoleStore((s) => s.entries)
  const running = useConsoleStore((s) => (s.sessionId === null ? false : s.runningBySession[s.sessionId] === true))
  const [tick, setTick] = useState(() => Date.now())

  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setTick(Date.now()), TICK_MS)
    return () => window.clearInterval(timer)
  }, [running])

  const run = entries.at(-1)?.run
  // 非运行态没有新条目可等：以末条时间戳为界，速率自然归零、耗时定格
  const now = running ? tick : (entries.at(-1)?.ts ?? tick)
  const list = useMemo(() => (run === undefined ? [] : entries.filter((entry) => entry.run === run)), [entries, run])
  const stats = useMemo(() => runStats(list, now, running), [list, now, running])
  const delay = useMemo(() => firstChunkDelay(entries), [entries])

  if (run === undefined) return null

  return (
    <div className="flex h-11 shrink-0 items-center gap-5 overflow-hidden px-5 text-xs text-muted-foreground">
      <span
        className={cn(
          'flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 font-medium',
          running ? 'bg-emerald-600/12 text-emerald-600 dark:text-emerald-500' : 'bg-muted'
        )}
      >
        {running && <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />}
        Run #{run}
        {stats.turns !== null && (
          <>
            <span className="opacity-45">·</span>第 {stats.turns} 轮
          </>
        )}
        <span className="opacity-45">·</span>
        <span className="tabular-nums">{formatDuration(stats.durationMs, 1)}</span>
      </span>
      <span className="flex shrink-0 items-baseline gap-1.5">
        事件 <b className="text-sm font-semibold tabular-nums text-foreground">{eventsPerSecond(entries, now).toFixed(1)}</b> /秒
      </span>
      {delay !== undefined && (
        <span className="flex shrink-0 items-baseline gap-1.5">
          首块延迟 <b className="text-sm font-semibold tabular-nums text-foreground">{delay}</b>
        </span>
      )}
      {stats.totalTokens !== null && (
        <span className="flex shrink-0 items-baseline gap-1.5">
          累计 <b className="text-sm font-semibold tabular-nums text-foreground">{formatTokens(stats.totalTokens)}</b> tok
          {stats.cost !== null && ` · $${stats.cost.toFixed(3)}`}
        </span>
      )}
    </div>
  )
}
