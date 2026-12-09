/**
 * 控制台窗口根（#console hash 分流到这，见 main.tsx）：独立 BrowserWindow 的
 * 全部内容 —— 自绘 header（拖拽区 + 窗口控制，window 域 IPC 按"发起窗口"寻址，
 * 与主窗口共用）+ 外壳上并排的两块圆角卡：会话块 | 内容块（遥测条 + 时间线/详情）。
 *
 * 数据自举：挂载即订阅 inspect.event（实时增量）+ load()（会话列表与初载条目）。
 * 控制台不参与聊天写路径（发消息仍在主窗口），纯观察者。
 */
import type { CSSProperties } from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  IconCopy,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconMinus,
  IconSquare,
  IconTerminal2,
  IconX
} from '@tabler/icons-react'
import type { PanelImperativeHandle } from 'react-resizable-panels'
import { ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { GlowResizeHandle } from '@/components/GlowResizeHandle'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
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
/** 内容块内部两栏之间的把手：4px 透明热区，中央压一条 1px 分屏线（样式见 shell.css） */
const PANE_GAP = 'console-pane-divider w-1 bg-transparent'
/** RRP v4 的内层包装自带内联 overflow:auto，卡片的裁剪必须走 Panel 的 style 才压得过它 */
const CARD_CLIP = { overflow: 'hidden' } as CSSProperties
/** 内容卡内层改成纵向 flex：遥测条定高、下面两栏占余量（不再用 h-full 让两栏越过卡底） */
const CONTENT_CARD = { display: 'flex', flexDirection: 'column', overflow: 'hidden' } as CSSProperties
/** 窗口窄于这个宽度时收起会话块（时间线与详情各留最小宽度才不溢出） */
const SESSIONS_MIN_WIDTH = '(min-width: 940px)'

export function ConsoleApp() {
  const [maximized, setMaximized] = useState(false)
  // 中栏视图在窗口级持有：切会话/实时事件不把用户从轨迹图踢回时间线
  const [view, setView] = useState<'timeline' | 'graph'>('timeline')
  // 窗口控制三钮的悬停滑动（同主窗口 AppHeader 右组）；由外观「开启滑动动画」全局控制
  const controlsSlide = useHoverSlide()
  const showSessions = useWindowMediaQuery(SESSIONS_MIN_WIDTH)
  // 两侧栏折叠：RRP 的 collapsible 面板由命令式 API 收放，onResize 回写状态供按钮换向
  const sessionsRef = useRef<PanelImperativeHandle | null>(null)
  const detailRef = useRef<PanelImperativeHandle | null>(null)
  const [sessionsCollapsed, setSessionsCollapsed] = useState(false)
  const [detailCollapsed, setDetailCollapsed] = useState(false)

  // 窗口窄到收起会话块时面板会卸载，回来时按折叠状态重新收一次（不丢用户的收起选择）
  useEffect(() => {
    const panel = sessionsRef.current
    if (panel === null) return
    if (sessionsCollapsed && !panel.isCollapsed()) panel.collapse()
    if (!sessionsCollapsed && panel.isCollapsed()) panel.expand()
  }, [showSessions, sessionsCollapsed])

  function toggleSessions(): void {
    const panel = sessionsRef.current
    if (panel === null) return
    if (panel.isCollapsed()) {
      panel.expand()
      setSessionsCollapsed(false)
    } else {
      panel.collapse()
      setSessionsCollapsed(true)
    }
  }

  function toggleDetail(): void {
    const panel = detailRef.current
    if (panel === null) return
    if (panel.isCollapsed()) {
      panel.expand()
      setDetailCollapsed(false)
    } else {
      panel.collapse()
      setDetailCollapsed(true)
    }
  }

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
        <div className="ml-auto flex items-center gap-0.5 pr-2" style={NO_DRAG}>
          <div className="flex items-center gap-0.5 pr-1">
            {showSessions && (
              <Hint tip={sessionsCollapsed ? '展开会话栏' : '折叠会话栏'}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className={CHROME_HOVER}
                  aria-label={sessionsCollapsed ? '展开会话栏' : '折叠会话栏'}
                  aria-expanded={!sessionsCollapsed}
                  onClick={toggleSessions}
                >
                  {sessionsCollapsed ? (
                    <IconLayoutSidebarLeftExpand className="size-[17px]" />
                  ) : (
                    <IconLayoutSidebarLeftCollapse className="size-[17px]" />
                  )}
                </Button>
              </Hint>
            )}
            <Hint tip={detailCollapsed ? '展开信息栏' : '折叠信息栏'}>
              <Button
                variant="ghost"
                size="icon-sm"
                className={CHROME_HOVER}
                aria-label={detailCollapsed ? '展开信息栏' : '折叠信息栏'}
                aria-expanded={!detailCollapsed}
                onClick={toggleDetail}
              >
                {detailCollapsed ? (
                  <IconLayoutSidebarRightExpand className="size-[17px]" />
                ) : (
                  <IconLayoutSidebarRightCollapse className="size-[17px]" />
                )}
              </Button>
            </Hint>
          </div>
          <div ref={controlsSlide.containerRef} className={cn(controlsSlide.containerClassName, 'flex items-center gap-0.5')} style={NO_DRAG}>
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
              <ResizablePanel
                defaultSize="232px"
                minSize="180px"
                maxSize="340px"
                collapsible
                collapsedSize="0"
                panelRef={sessionsRef}
                onResize={() => setSessionsCollapsed(sessionsRef.current?.isCollapsed() ?? false)}
                inert={sessionsCollapsed}
                className="console-sessions-card"
                style={CARD_CLIP}
              >
                <ConsoleSidebar />
              </ResizablePanel>
              <GlowResizeHandle className={cn(CARD_GAP, sessionsCollapsed && 'pointer-events-none w-0')} />
            </>
          )}
          <ResizablePanel className="console-content-card" style={CONTENT_CARD}>
            <ConsoleTelemetry />
            {/* h-auto 覆盖 PanelGroup 默认的 h-full：纵向 flex 子项按 flex-1 占余量，
                否则 100% 高度叠在遥测条下面，把两栏的底部推出卡外 */}
            <ResizablePanelGroup orientation="horizontal" className="h-auto min-h-0 min-w-0 flex-1">
              <ResizablePanel minSize="320px">
                <ConsoleTimeline view={view} onViewChange={setView} />
              </ResizablePanel>
              <GlowResizeHandle
                withHandle
                className={cn(PANE_GAP, detailCollapsed && 'pointer-events-none w-0')}
              />
              <ResizablePanel
                defaultSize="400px"
                minSize="320px"
                maxSize="720px"
                collapsible
                collapsedSize="0"
                panelRef={detailRef}
                onResize={() => setDetailCollapsed(detailRef.current?.isCollapsed() ?? false)}
                inert={detailCollapsed}
              >
                <ConsoleDetail />
              </ResizablePanel>
            </ResizablePanelGroup>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    </div>
  )
}
