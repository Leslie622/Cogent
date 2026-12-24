/**
 * IM3 页面缩略图预览墙（类 Windows 任务栏）：
 * - 入口按钮位于顶部 ChatHeader 右侧，采用原版 axchat 标志（im3-logo.png）；
 * - 按钮显隐由设置 → 浏览器「在顶部栏显示 IM 页面预览入口」控制（默认关闭，开启后常驻顶部栏）；
 * - 即使关闭顶部栏常驻按钮，只要 IM3 业务页能力开启，仍可通过输入框 /im 命令随时唤出；
 * - 关闭面板时零轮询、零抓图；开关关闭、收起面板或切号时立即作废在途回包并释放全部缩略图对象 URL；
 * - 点击卡片复用 Im3PageRegistry.present() 无损切回/前置原页，失败（如 no-cache 已销毁）如实提示。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { IconRefresh } from '@tabler/icons-react'
import { cn } from 'cn'
import { CapabilityIcon } from '@/components/CapabilityIcon'
import { Hint } from '@/components/Hint'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { showErrorToast } from '@/components/ui/sonner'
import { CHROME_HOVER } from '@/lib/chrome'
import { ensureIm3PreviewSync, isIm3PagesAvailable, useIm3PreviewStore } from '@/stores/im3-preview'
import { isIm3MainShellUrl } from '@shared/browser'
import type { Im3PagePreviewItem } from '@shared/ipc'

const POLL_INTERVAL_MS = 1500

function displayTitle(item: Im3PagePreviewItem): string {
  if (isIm3MainShellUrl(item.url) && (!item.title || item.title.toLowerCase() === 'index.html')) {
    return 'IM3 主窗口'
  }
  return item.title
}

function compactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.host}${path}`
  } catch {
    return rawUrl
  }
}

function formatAge(capturedAt: number | undefined, now: number): string {
  if (capturedAt === undefined) return ''
  const sec = Math.max(0, Math.floor((now - capturedAt) / 1000))
  if (sec < 3) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  return `${min} 分钟前`
}

interface ThumbEntry {
  url: string
  capturedAt?: number
  byteLength: number
}

interface Im3PageCardProps {
  item: Im3PagePreviewItem
  imgUrl?: string
  title: string
  showPath: boolean
  age: string
  isRefreshing: boolean
  isPresenting: boolean
  onPresent: (item: Im3PagePreviewItem) => void
  onRefresh: (page: string) => void
}

function Im3PageCard({
  item,
  imgUrl,
  title,
  showPath,
  age,
  isRefreshing,
  isPresenting,
  onPresent,
  onRefresh
}: Im3PageCardProps) {
  const statusDot = item.busy
    ? 'bg-warning animate-pulse'
    : item.state === 'visible'
      ? 'bg-emerald-500'
      : 'bg-muted-foreground/50'
  const statusText = item.busy
    ? 'AI 操作中'
    : item.state === 'visible'
      ? '可见'
      : '后台'

  return (
    <div
      role="group"
      aria-label={title}
      className={cn(
        'group relative flex shrink-0 flex-col overflow-hidden rounded-lg border bg-card/85 transition-all hover:bg-accent/40 hover:shadow-sm',
        item.busy
          ? 'border-warning/60 ring-1 ring-warning/30'
          : item.state === 'visible'
            ? 'border-sky-500/45 ring-1 ring-sky-500/20'
            : 'border-border/70 hover:border-foreground/20'
      )}
    >
      <button
        type="button"
        data-testid="im3-page-card"
        disabled={isPresenting}
        onClick={() => onPresent(item)}
        className="flex w-full cursor-pointer flex-col text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
      >
        <div className="relative aspect-[16/9] w-full shrink-0 overflow-hidden bg-muted/65">
          {imgUrl ? (
            <img
              src={imgUrl}
              alt={title}
              draggable={false}
              className={cn(
                'size-full object-cover object-top transition-transform duration-150 group-hover:scale-[1.015]',
                item.stale && 'opacity-90'
              )}
            />
          ) : (
            <div className="flex size-full flex-col items-center justify-center gap-1 px-3 text-center">
              <CapabilityIcon kind="im3-mark" className="size-6 opacity-45" />
              <span className="text-xs text-muted-foreground">
                {item.state === 'background' ? '后台未出帧' : '等待画面'}
              </span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-col gap-0.5 px-2 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className={cn('size-1.5 shrink-0 rounded-full', statusDot)} aria-hidden />
              <span className="truncate text-xs leading-4 font-medium text-foreground">{title}</span>
            </div>
            <span className="shrink-0 whitespace-nowrap text-xs leading-4 text-muted-foreground tabular-nums">
              {item.busy ? statusText : item.stale && age ? `缓存 · ${age}` : age || statusText}
            </span>
          </div>
          {showPath && (
            <span className="truncate pl-3 text-xs leading-4 text-muted-foreground">{compactUrl(item.url)}</span>
          )}
        </div>
      </button>

      <Hint tip="刷新此页画面" side="top">
        <Button
          variant="secondary"
          size="icon-2xs"
          aria-label={`刷新 ${title}`}
          disabled={isRefreshing}
          onClick={(event) => {
            event.stopPropagation()
            onRefresh(item.page)
          }}
          className="absolute top-1.5 right-1.5 cursor-pointer bg-background/85 opacity-0 shadow-xs backdrop-blur-xs transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-background"
        >
          <IconRefresh aria-hidden className={cn('size-3', isRefreshing && 'animate-spin')} />
        </Button>
      </Hint>
    </div>
  )
}

export function Im3PagesPopover() {
  const pagesApi = window.cogent.im3Pages
  const settings = useIm3PreviewStore((s) => s.settings)
  const open = useIm3PreviewStore((s) => s.open)
  const setOpen = useIm3PreviewStore((s) => s.setOpen)
  const [items, setItems] = useState<Im3PagePreviewItem[]>([])
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [refreshingPage, setRefreshingPage] = useState<string | null>(null)
  const [presentingPage, setPresentingPage] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const urlCacheRef = useRef<Map<string, ThumbEntry>>(new Map())
  const inFlightRef = useRef(false)
  // 每次打开/收起/卸载递增代数，丢弃在面板收起或禁用后才抵达的迟到回包，避免泄漏 Blob ObjectURL。
  const sessionEpochRef = useRef(0)

  const enabled = isIm3PagesAvailable(settings)
  const showButton = enabled && settings?.im3PreviewButtonEnabled === true

  const clearThumbs = useCallback(() => {
    for (const entry of urlCacheRef.current.values()) URL.revokeObjectURL(entry.url)
    urlCacheRef.current.clear()
    setThumbUrls({})
    setItems([])
  }, [])

  const applyItems = useCallback((nextItems: Im3PagePreviewItem[]) => {
    const cache = urlCacheRef.current
    const keep = new Set<string>()
    const nextUrls: Record<string, string> = {}

    for (const item of nextItems) {
      keep.add(item.page)
      if (!item.jpeg || item.jpeg.byteLength === 0) {
        const prev = cache.get(item.page)
        if (prev) {
          URL.revokeObjectURL(prev.url)
          cache.delete(item.page)
        }
        continue
      }
      const prev = cache.get(item.page)
      if (prev && prev.capturedAt === item.capturedAt && prev.byteLength === item.jpeg.byteLength) {
        nextUrls[item.page] = prev.url
        continue
      }
      if (prev) URL.revokeObjectURL(prev.url)
      const blob = new Blob([new Uint8Array(item.jpeg)], { type: 'image/jpeg' })
      const url = URL.createObjectURL(blob)
      cache.set(item.page, { url, capturedAt: item.capturedAt, byteLength: item.jpeg.byteLength })
      nextUrls[item.page] = url
    }

    for (const [page, entry] of [...cache]) {
      if (!keep.has(page)) {
        URL.revokeObjectURL(entry.url)
        cache.delete(page)
      }
    }

    setItems(nextItems)
    setThumbUrls(nextUrls)
    setNow(Date.now())
  }, [])

  const fetchPages = useCallback(async (opts?: { refresh?: string; initial?: boolean; epoch?: number }) => {
    if (!pagesApi || !enabled) return
    if (inFlightRef.current && !opts?.refresh) return
    const epoch = opts?.epoch ?? sessionEpochRef.current
    inFlightRef.current = true
    if (opts?.initial) setLoading(true)
    if (opts?.refresh) setRefreshingPage(opts.refresh)
    try {
      const result = await pagesApi.list({
        ...(opts?.refresh !== undefined && { refresh: opts.refresh })
      })
      if (epoch !== sessionEpochRef.current) return
      if (!result.allowed) {
        setOpen(false)
        clearThumbs()
        return
      }
      applyItems(result.items)
    } catch (error) {
      if (epoch !== sessionEpochRef.current) return
      if (opts?.initial || opts?.refresh) {
        showErrorToast(error instanceof Error ? error.message : '读取 IM3 页面列表失败')
      }
    } finally {
      if (epoch === sessionEpochRef.current) {
        inFlightRef.current = false
        if (opts?.initial) setLoading(false)
        if (opts?.refresh) setRefreshingPage(current => (current === opts.refresh ? null : current))
      }
    }
  }, [applyItems, clearThumbs, enabled, pagesApi, setOpen])

  useEffect(() => {
    ensureIm3PreviewSync()
  }, [])

  useEffect(() => {
    const epoch = ++sessionEpochRef.current
    inFlightRef.current = false
    if (!open || !enabled) {
      setLoading(false)
      setRefreshingPage(null)
      clearThumbs()
      return
    }
    void fetchPages({ initial: true, epoch })
    const timer = window.setInterval(() => {
      void fetchPages({ epoch })
    }, POLL_INTERVAL_MS)
    return () => {
      // StrictMode 双跑或面板收起时递增代数并复位在途标记，避免第二轮跳过首次拉取或迟到回包泄漏 URL。
      sessionEpochRef.current++
      inFlightRef.current = false
      window.clearInterval(timer)
    }
  }, [clearThumbs, enabled, fetchPages, open])

  useEffect(() => () => {
    sessionEpochRef.current++
    inFlightRef.current = false
    for (const entry of urlCacheRef.current.values()) URL.revokeObjectURL(entry.url)
    urlCacheRef.current.clear()
  }, [])

  if (!enabled) return null

  const handlePresent = (item: Im3PagePreviewItem) => {
    if (!pagesApi || presentingPage !== null) return
    const epoch = sessionEpochRef.current
    setPresentingPage(item.page)
    void pagesApi.present(item.page).then((result) => {
      if (epoch !== sessionEpochRef.current) return
      if (!result.displayed) {
        showErrorToast(result.reason ?? '未能切回目标页面')
        return
      }
      setOpen(false)
    }).catch((error: unknown) => {
      if (epoch !== sessionEpochRef.current) return
      showErrorToast(error instanceof Error ? error.message : '切回 IM3 页面失败')
    }).finally(() => {
      if (epoch === sessionEpochRef.current) setPresentingPage(null)
    })
  }

  const titleCounts = new Map<string, number>()
  for (const item of items) {
    const label = displayTitle(item)
    titleCounts.set(label, (titleCounts.get(label) ?? 0) + 1)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {showButton ? (
        <Hint tip="IM3 页面预览" side="bottom">
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                data-testid="im3-pages-trigger"
                className={cn(CHROME_HOVER, 'cursor-pointer', open && 'bg-accent')}
                aria-label="IM3 页面预览"
              />
            }
          >
            <CapabilityIcon kind="im3-mark" className="size-4.5" />
          </PopoverTrigger>
        </Hint>
      ) : (
        <PopoverTrigger
          render={
            <span
              aria-hidden
              data-testid="im3-pages-anchor"
              className="pointer-events-none fixed top-11 right-3 size-0"
            />
          }
        />
      )}
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        className="w-[248px] max-w-[calc(100vw-32px)] max-h-[min(460px,calc(100vh-72px))] gap-0 overflow-hidden p-0"
      >
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2.5 py-2">
          <CapabilityIcon kind="im3-mark" className="block size-4 shrink-0" />
          <span className="text-xs leading-4 font-medium text-foreground">IM3 页面</span>
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-xs leading-none text-muted-foreground tabular-nums">
            {items.length}
          </span>
        </div>

        {loading && items.length === 0 ? (
          <div className="flex h-28 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <IconRefresh aria-hidden className="size-4 animate-spin" />
            <span>正在读取 IM3 页面…</span>
          </div>
        ) : items.length === 0 ? (
          <div className="flex h-28 flex-col items-center justify-center gap-1.5 px-4 text-center">
            <CapabilityIcon kind="im3-mark" className="size-7 opacity-40" />
            <span className="text-xs font-medium text-foreground/80">暂无可预览的 IM3 页面</span>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
            {items.map((item) => {
              const title = displayTitle(item)
              return (
                <Im3PageCard
                  key={item.page}
                  item={item}
                  imgUrl={thumbUrls[item.page]}
                  title={title}
                  showPath={!isIm3MainShellUrl(item.url) && (titleCounts.get(title) ?? 0) > 1}
                  age={formatAge(item.capturedAt, now)}
                  isRefreshing={refreshingPage === item.page}
                  isPresenting={presentingPage === item.page}
                  onPresent={handlePresent}
                  onRefresh={(page) => { void fetchPages({ refresh: page }) }}
                />
              )
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
