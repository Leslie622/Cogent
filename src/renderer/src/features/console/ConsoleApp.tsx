/**
 * 控制台窗口根（#console hash 分流到这，见 main.tsx）：独立 BrowserWindow 的
 * 全部内容 —— 自绘 header（拖拽区 + 窗口控制，window 域 IPC 按"发起窗口"寻址，
 * 与主窗口共用）+ 外壳上并排的两块圆角卡：会话块 | 内容块（遥测条 + 时间线/详情）。
 *
 * 数据自举：挂载即订阅 inspect.event（实时增量）+ load()（会话列表与初载条目）。
 * 控制台不参与聊天写路径（发消息仍在主窗口），纯观察者。
 */
import type { CSSProperties } from 'react'
import { useEffect, useState } from 'react'
import { IconCopy, IconMinus, IconSquare, IconTerminal2, IconX } from '@tabler/icons-react'
import { ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { GlowResizeHandle } from '@/components/GlowResizeHandle'
import { Button } from '@/components/ui/button'
import { bindConsoleEvents, useConsoleStore } from '@/stores/console'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { useWindowMediaQuery } from '@/hooks/use-window-media-query'
import { ConsoleSidebar } from './ConsoleSidebar'
import { ConsoleTelemetry } from './ConsoleTelemetry'
import { ConsoleTimeline } from './ConsoleTimeline'
import { ConsoleDetail } from './ConsoleDetail'
import { cn } from 'cn'

const NO_DRAG = { WebkitAppRegion: 'no-drag' } as CSSProperties
/** chrome 面上 ghost hover 覆盖（外壳柔光，标题栏直接坐在外壳渐变上） */
const CHROME_HOVER = 'hover:bg-[color:var(--chrome-hover)] hover:text-sidebar-foreground'
/** 会话块与内容块之间的把手：8px 透明热区，两块卡之间露出外壳 */
const CARD_GAP = 'w-2 bg-transparent'
/** 内容块内部两栏之间的把手：4px 透明热区，靠面色区分，不画线 */
const PANE_GAP = 'w-1 bg-transparent'
/** 窗口窄于这个宽度时收起会话块（时间线与详情各留最小宽度才不溢出） */
const SESSIONS_MIN_WIDTH = '(min-width: 940px)'

export function ConsoleApp() {
  const [maximized, setMaximized] = useState(false)
  // 中栏视图在窗口级持有：切会话/实时事件不把用户从轨迹图踢回时间线
  const [view, setView] = useState<'timeline' | 'graph'>('timeline')
  // 窗口控制三钮的悬停滑动（同主窗口 AppHeader 右组）；由外观「开启滑动动画」全局控制
  const controlsSlide = useHoverSlide()
  const showSessions = useWindowMediaQuery(SESSIONS_MIN_WIDTH)

  // 事件订阅先行（避免 load 期间漏条目），再拉初始数据
  useEffect(() => {
    const unbind = bindConsoleEvents()
    void useConsoleStore.getState().load()
    return unbind
  }, [])

  useEffect(() => window.cogent.onWindowState(setMaximized), [])

  const sessions = useConsoleStore((s) => s.sessions)
  const sessionId = useConsoleStore((s) => s.sessionId)
  const loadError = useConsoleStore((s) => s.loadError)
  const entriesError = useConsoleStore((s) => s.entriesError)
  const active = sessions.find((s) => s.id === sessionId)

  function retryLoad() {
    const store = useConsoleStore.getState()
    if (store.loadError !== null) void store.load()
    else if (store.sessionId !== null) void store.selectSession(store.sessionId)
  }

  return (
    // select-text：整窗放开文本选中（body 默认 user-select:none 防拖窗蓝选）——
    // 控制台是学习与排障内容，整窗文字选择配方见 docs/UI布局.md。
    <div className="chrome-surface flex h-screen select-text flex-col text-sidebar-foreground">
      <header
        className="flex h-11 shrink-0 items-center pl-4"
        style={{ WebkitAppRegion: 'drag' } as CSSProperties}
      >
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <IconTerminal2 className="size-[18px] shrink-0" />
          <span className="shrink-0 font-semibold">运行时控制台</span>
          {active !== undefined && (
            <>
              <span className="shrink-0 opacity-45">/</span>
              <span className="truncate">{active.title}</span>
            </>
          )}
        </div>
        <div ref={controlsSlide.containerRef} className={cn(controlsSlide.containerClassName, 'ml-auto flex items-center gap-0.5 pr-2')} style={NO_DRAG}>
          {controlsSlide.pill}
          <Button
            variant="ghost"
            size="icon-sm"
            data-hover-slide
            className={CHROME_HOVER}
            aria-label="最小化"
            onClick={() => void window.cogent.minimizeWindow()}
          >
            <IconMinus />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            data-hover-slide
            className={CHROME_HOVER}
            aria-label={maximized ? '还原' : '最大化'}
            onClick={() => void window.cogent.toggleMaximizeWindow()}
          >
            {maximized ? <IconCopy className="size-[14px]" /> : <IconSquare className="size-[14px]" />}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            data-hover-slide
            className="hover:bg-destructive hover:text-white"
            aria-label="关闭"
            onClick={() => void window.cogent.closeWindow()}
          >
            <IconX />
          </Button>
        </div>
      </header>

      {(loadError ?? entriesError) !== null && (
        <div role="alert" className="mx-2.5 mb-2 flex shrink-0 items-center justify-between gap-3 rounded-lg bg-destructive/8 px-4 py-2">
          <p className="text-sm text-destructive">{loadError !== null ? `会话列表加载失败：${loadError}` : `观测条目加载失败：${entriesError}`}</p>
          <Button variant="outline" size="xs" onClick={retryLoad}>
            重试
          </Button>
        </div>
      )}

      {/* 主体：会话块 | 内容块（遥测条 + [时间线 | 详情]），两块卡之间与四周露出外壳 */}
      <div className="flex min-h-0 flex-1 px-2.5 pb-2.5">
        <ResizablePanelGroup orientation="horizontal" className="min-w-0">
          {showSessions && (
            <>
              <ResizablePanel defaultSize="232px" minSize="180px" maxSize="340px" className="console-sessions-card">
                <ConsoleSidebar />
              </ResizablePanel>
              <GlowResizeHandle className={CARD_GAP} />
            </>
          )}
          <ResizablePanel className="console-content-card">
            <ConsoleTelemetry />
            <ResizablePanelGroup orientation="horizontal" className="min-h-0 min-w-0">
              <ResizablePanel minSize="320px">
                <ConsoleTimeline view={view} onViewChange={setView} />
              </ResizablePanel>
              <GlowResizeHandle withHandle className={PANE_GAP} />
              <ResizablePanel defaultSize="400px" minSize="320px" maxSize="720px">
                <ConsoleDetail />
              </ResizablePanel>
            </ResizablePanelGroup>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    </div>
  )
}
