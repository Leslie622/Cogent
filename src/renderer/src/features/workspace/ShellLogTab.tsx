/**
 * 后台 Shell 只读日志页（M2，docs/计划/后台Shell作业方案.md §7）：
 * - 打开时立即调用 shell.output 读取；仅在页面可见、正在跟随最新且作业活跃时，
 *   上次请求完成后 1 秒再读最新一页（不重叠慢请求，不广播日志正文，不调用模型）；
 * - 暂停跟随或按偏移翻页时停止轮询，手动通过 offset / nextOffset 翻阅持久化日志；
 * - 作业进入终态后补读一次尾部快照并停止轮询；
 * - 预览地址仅来自 ANSI 清洗后的尾部快照本地 HTTP(S) 白名单，点击走现有工作区浏览器策略。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ExternalLink, Pause, Play, RefreshCw, Square, Terminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useChatStore } from '@/stores/chat'
import { useEngineStore } from '@/stores/engine'
import { applyShellStopReply } from '@/stores/chat/events'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import type { ShellJobSummary, ShellOutputResult } from '@/env.d'

const POLL_INTERVAL_MS = 1_000
const PAGE_BYTES = 16 * 1024

function isLiveShellStatus(status: ShellJobSummary['status'] | undefined): boolean {
  return status === 'starting' || status === 'running' || status === 'stopping'
}

function statusText(status: ShellJobSummary['status'] | undefined, controlLost?: boolean): string {
  if (status === 'cleanup_failed' && controlLost) return '清理失联'
  switch (status) {
    case 'starting': return '启动中'
    case 'running': return '运行中'
    case 'stopping': return '停止中'
    case 'exited': return '已退出'
    case 'failed': return '失败'
    case 'stopped': return '已停止'
    case 'cleanup_failed': return '清理失败'
    case 'lost': return '已失联（重启）'
    default: return '加载中'
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function formatDuration(startedAt: number, endedAt?: number): string {
  const ms = Math.max(0, (endedAt ?? Date.now()) - startedAt)
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.floor((ms % 60_000) / 1000)}s`
}

function statusRank(status: ShellJobSummary['status'] | undefined): number {
  switch (status) {
    case 'starting': return 0
    case 'running': return 1
    case 'stopping': return 2
    case 'exited':
    case 'failed':
    case 'stopped':
    case 'cleanup_failed':
    case 'lost': return 3
    default: return -1
  }
}

export function ShellLogTab({ tab, active }: { tab: Extract<WorkspaceTab, { kind: 'shell' }>; active: boolean }) {
  const job = useChatStore((state) => state.bySession[tab.sessionId]?.shellJobs?.find((entry) => entry.jobId === tab.jobId))
  const connectionGen = useChatStore((state) => state.bySession[tab.sessionId]?.shellConnectionGen ?? 0)
  const engineDisconnected = useEngineStore((state) => state.engineError !== null)
  const [output, setOutput] = useState<ShellOutputResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [following, setFollowing] = useState(true)
  const [pageOffset, setPageOffset] = useState<number | undefined>(undefined)
  const [pageHistory, setPageHistory] = useState<number[]>([])
  const [stopping, setStopping] = useState(false)
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : !document.hidden))
  const [reloadNonce, setReloadNonce] = useState(0)
  const requestIdRef = useRef(0)
  const viewportRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const onVisibility = (): void => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  // 切换会话/作业或连接代次变化（断连/换根/回退）时重置本地状态，避免迟到回包跨代污染。
  useEffect(() => {
    requestIdRef.current++
    setOutput(null)
    setError(null)
    setFollowing(true)
    setPageOffset(undefined)
    setPageHistory([])
    setStopping(false)
  }, [tab.sessionId, tab.jobId, connectionGen])

  const liveJobStatus = statusRank(output?.status) > statusRank(job?.status) ? output?.status : (job?.status ?? output?.status)
  const isLive = isLiveShellStatus(liveJobStatus)
  const isVisible = active && visible

  // 打开时立即读取；仅在可见、在线、跟随最新且作业活跃时，上次请求完成后 1 秒再读最新一页。
  // 作业转为终态时 isLive 变更自动触发单次尾读，避免与额外 effect 叠发重叠请求。
  useEffect(() => {
    if (!isVisible || engineDisconnected) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const targetSessionId = tab.sessionId
    const targetJobId = tab.jobId
    const expectedGen = connectionGen
    const currentOffset = following ? undefined : pageOffset

    const runFetch = (allowReschedule: boolean): void => {
      const token = ++requestIdRef.current
      void window.cogent.engineRequest('shell.output', {
        sessionId: targetSessionId,
        jobId: targetJobId,
        ...(currentOffset !== undefined && { offset: currentOffset }),
        maxBytes: PAGE_BYTES
      }).then((res) => {
        if (cancelled || requestIdRef.current !== token) return
        const bucketNow = useChatStore.getState().bySession[targetSessionId]
        if ((bucketNow?.shellConnectionGen ?? 0) !== expectedGen) return
        setOutput(res.output)
        setError(null)
        const nextStatus = res.output.status
        if (statusRank(nextStatus) >= 3) {
          useChatStore.setState((state) => {
            const bucket = state.bySession[targetSessionId]
            if (bucket === undefined || (bucket.shellConnectionGen ?? 0) !== expectedGen) return state
            const current = bucket.shellJobs ?? []
            const index = current.findIndex((item) => item.jobId === targetJobId)
            const existing = index >= 0 ? current[index] : undefined
            if (existing === undefined || statusRank(existing.status) >= 3) return state
            const updated: ShellJobSummary = {
              ...existing,
              status: nextStatus,
              ...(res.output.exitCode !== undefined && { exitCode: res.output.exitCode }),
              ...(res.output.signal !== undefined && { signal: res.output.signal }),
              ...(res.output.stopReason !== undefined && { stopReason: res.output.stopReason }),
              ...(res.output.cleanupError !== undefined && { cleanupError: res.output.cleanupError }),
              ...(res.output.controlLost && { controlLost: true })
            }
            const nextJobs = current.map((item, i) => (i === index ? updated : item))
            const nextSeq = (bucket.shellEventSeq ?? 0) + 1
            const nextJobSeq = { ...bucket.shellJobSeq, [targetJobId]: nextSeq }
            return {
              bySession: {
                ...state.bySession,
                [targetSessionId]: {
                  ...bucket,
                  shellJobs: nextJobs,
                  shellEventSeq: nextSeq,
                  shellJobSeq: nextJobSeq
                }
              }
            }
          })
        }
        if (allowReschedule && following && isLiveShellStatus(nextStatus)) {
          timer = setTimeout(() => { if (!cancelled) runFetch(true) }, POLL_INTERVAL_MS)
        }
      }).catch((err: unknown) => {
        if (cancelled || requestIdRef.current !== token) return
        setError(err instanceof Error && err.message !== '' ? err.message : '读取日志失败')
      })
    }

    runFetch(following && isLive)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [tab.sessionId, tab.jobId, connectionGen, isVisible, engineDisconnected, following, pageOffset, isLive, reloadNonce])

  // 跟随最新时保持视口贴底；翻阅历史时保留当前阅读位置。
  useLayoutEffect(() => {
    if (!following || !isVisible) return
    const el = viewportRef.current
    if (el !== null) el.scrollTop = el.scrollHeight
  }, [output?.text, following, isVisible])

  const handleStop = (): void => {
    if (stopping || !isLive) return
    setStopping(true)
    const targetSessionId = tab.sessionId
    const targetJobId = tab.jobId
    const bucketBefore = useChatStore.getState().bySession[targetSessionId]
    const requestSeq = bucketBefore?.shellEventSeq ?? 0
    const requestGen = bucketBefore?.shellConnectionGen ?? 0
    void window.cogent.engineRequest('shell.stop', { sessionId: targetSessionId, jobId: targetJobId })
      .then((res) => {
        const updated = res.job
        const outcome = { reload: false }
        useChatStore.setState((state) => {
          const bucket = state.bySession[targetSessionId]
          if (bucket === undefined) return state
          const existing = bucket.shellJobs?.find((item) => item.jobId === targetJobId)
          const wasLive = isLiveShellStatus(existing?.status)
          const next = applyShellStopReply(bucket, updated, requestSeq, requestGen)
          // 作业从运行中进入终态时 isLive 变更会自动触发单次补读，仅在未发生该状态跃迁且状态确有更新时补读。
          if (next !== bucket && (isLiveShellStatus(updated.status) || !wasLive)) {
            outcome.reload = true
          }
          return next === bucket ? state : { bySession: { ...state.bySession, [targetSessionId]: next } }
        })
        if (outcome.reload) setReloadNonce((n) => n + 1)
      })
      .catch((err: unknown) => {
        setError(err instanceof Error && err.message !== '' ? err.message : '停止请求失败')
      })
      .finally(() => setStopping(false))
  }

  const startOffsetBrowse = (): void => {
    setFollowing(false)
    setPageHistory([])
    setPageOffset(0)
  }

  const handleNextPage = (): void => {
    if (output?.nextOffset === undefined || (output.logBytes !== undefined && output.nextOffset >= output.logBytes)) return
    setFollowing(false)
    setPageHistory((prev) => [...prev, pageOffset ?? 0])
    setPageOffset(output.nextOffset)
  }

  const handlePrevPage = (): void => {
    if (pageHistory.length === 0) return
    const nextHistory = [...pageHistory]
    const previous = nextHistory.pop()!
    setFollowing(false)
    setPageHistory(nextHistory)
    setPageOffset(previous)
  }

  const handleResumeFollow = (): void => {
    setPageHistory([])
    setPageOffset(undefined)
    setFollowing(true)
    setReloadNonce((n) => n + 1)
  }

  const controlLost = (job?.controlLost ?? output?.controlLost) === true
  const canStop = isLive && !stopping && !controlLost
  const previewUrls = following ? (output?.previewUrls ?? []) : []
  const logBytes = output?.logBytes ?? job?.logBytes ?? 0
  const logTruncated = (output?.logTruncated ?? job?.logTruncated) === true
  const logAvailable = output?.logAvailable ?? job?.logAvailable
  const logError = output?.logError ?? job?.logError

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
        <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{job?.commandSummary ?? tab.title}</span>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
          {statusText(liveJobStatus, controlLost)}
          {job !== undefined ? ` · ${formatDuration(job.startedAt, job.endedAt)}` : ''}
          {(job?.exitCode ?? output?.exitCode) !== undefined && (job?.exitCode ?? output?.exitCode) !== null
            ? ` · exit=${job?.exitCode ?? output?.exitCode}`
            : ''}
        </span>
        {canStop && (
          <Button variant="ghost" size="xs" onClick={handleStop} aria-label="停止作业">
            <Square className="mr-1 size-3" />
            停止
          </Button>
        )}
        {following ? (
          <Button variant="ghost" size="xs" onClick={startOffsetBrowse} aria-label="从头翻阅">
            <Pause className="mr-1 size-3" />
            翻阅历史
          </Button>
        ) : (
          <Button variant="ghost" size="xs" onClick={handleResumeFollow} aria-label="跟随最新">
            <Play className="mr-1 size-3" />
            跟随最新
          </Button>
        )}
        <Button variant="ghost" size="icon-xs" onClick={() => setReloadNonce((n) => n + 1)} aria-label="刷新日志">
          <RefreshCw className="size-3.5" />
        </Button>
      </div>

      {(error !== null || logTruncated || (logAvailable === false && output?.source !== 'memory')) && (
        <div className="shrink-0 space-y-1 border-b border-border bg-muted/40 px-3 py-1.5 text-xs">
          {error !== null && <div className="text-destructive">{error}</div>}
          {logTruncated && (
            <div className="text-muted-foreground">
              磁盘日志已达 16 MiB 上限或写入中断，文件末尾可能早于实际结束，不拼接中间缺失内容。
            </div>
          )}
          {logAvailable === false && output?.source !== 'memory' && (
            <div className="text-muted-foreground">日志不可用：{logError ?? '已被清理或未保存'}</div>
          )}
        </div>
      )}

      {previewUrls.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 text-xs">
          <span className="text-muted-foreground">候选地址（需自行核对服务就绪）：</span>
          {previewUrls.map((url) => (
            <Button
              key={url}
              variant="outline"
              size="xs"
              onClick={() => useWorkspaceStore.getState().openBrowser(url, undefined, tab.scopeId)}
            >
              <ExternalLink className="mr-1 size-3" />
              {url}
            </Button>
          ))}
        </div>
      )}

      <div ref={viewportRef} className="min-h-0 flex-1 overflow-auto p-3">
        <pre className="m-0 whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-foreground">
          {output === null
            ? '正在读取日志…'
            : output.text.length > 0
              ? output.text
              : '（暂无输出）'}
        </pre>
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          {output?.source === 'file'
            ? `来源：持久化日志${output.offset !== undefined ? ` · 偏移 ${formatBytes(output.offset)}–${formatBytes(output.nextOffset ?? output.offset)}` : ''}`
            : output?.source === 'memory'
              ? '来源：内存尾快照'
              : '来源：不可用'}
          {logBytes > 0 ? ` · 已保存 ${formatBytes(logBytes)}` : ''}
        </span>
        {!following && (
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="xs" disabled={pageHistory.length === 0} onClick={handlePrevPage}>
              上一页
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={output?.nextOffset === undefined || output.nextOffset >= (output.logBytes ?? 0)}
              onClick={handleNextPage}
            >
              下一页
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
