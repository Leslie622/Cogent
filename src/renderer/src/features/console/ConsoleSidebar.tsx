/**
 * 控制台会话块：会话列表（点选 = 时间线数据源切换）+ 搜索。
 * 行配方照 UI布局.md 列表行（h-8）；运行中的会话带呼吸点，当前会话行尾给条目数。
 * 层过滤不在这里 —— 它是时间线的读法，留在中栏工具条（ConsoleTimeline）。
 */
import { useMemo, useState } from 'react'
import { IconFolderOpen, IconSearch } from '@tabler/icons-react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { useConsoleStore } from '@/stores/console'
import { cn } from 'cn'
import { useHoverSlide } from '@/hooks/use-hover-slide'

export function ConsoleSidebar() {
  // 会话行之间的悬停滑动（当前会话行自带底色，不停上去）
  const slide = useHoverSlide()
  const sessions = useConsoleStore((s) => s.sessions)
  const sessionId = useConsoleStore((s) => s.sessionId)
  const entries = useConsoleStore((s) => s.entries)
  const runningBySession = useConsoleStore((s) => s.runningBySession)
  const selectSession = useConsoleStore((s) => s.selectSession)
  const [keyword, setKeyword] = useState('')
  /** 打开落盘目录失败的错误串（就地呈现；控制台窗口没有 Toaster） */
  const [openError, setOpenError] = useState<string | null>(null)

  const visible = useMemo(() => {
    const text = keyword.trim()
    return text === '' ? sessions : sessions.filter((session) => session.title.includes(text))
  }, [sessions, keyword])

  async function openInspectDir(): Promise<void> {
    setOpenError(null)
    const failure = await window.cogent.openPath({ kind: 'inspect' })
    if (failure !== null) setOpenError(failure)
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-4 pt-4 pb-2 text-xs">
        <span className="font-semibold text-sidebar-foreground/55">会话</span>
        <span className="tabular-nums text-sidebar-foreground/45">{sessions.length}</span>
      </div>

      {/* 搜索框与设置侧栏同配方：5% 前景软叠底 + 前置图标；不使用悬停层的白色柔光，
          否则静态控件看起来像一直悬停着的行 */}
      <div className="px-3 pb-2">
        <div className="flex h-8 items-center gap-2 rounded-lg bg-sidebar-foreground/5 px-3">
          <IconSearch className="size-4 shrink-0 text-sidebar-foreground/45" aria-hidden="true" />
          <Input
            variant="embedded"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索会话"
            aria-label="搜索会话"
            className="h-full text-sm"
          />
        </div>
      </div>

      <div className="scroll-fade-y scroll-fade-edges min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {visible.length === 0 ? (
          <p className="px-2 py-6 text-xs leading-relaxed text-sidebar-foreground/55">
            {sessions.length === 0 ? '暂无会话。去主窗口发一条消息，这里就会出现观测记录。' : '没有匹配的会话。'}
          </p>
        ) : (
          <ul ref={slide.containerRef} className={cn(slide.containerClassName, 'flex flex-col gap-0.5')}>
            {slide.pill}
            {visible.map((session) => (
              <li key={session.id}>
                <button
                  type="button"
                  data-hover-slide
                  data-active={session.id === sessionId}
                  className="console-session-row flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm"
                  onClick={() => void selectSession(session.id)}
                >
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      runningBySession[session.id] === true ? 'animate-pulse bg-emerald-500' : 'bg-sidebar-foreground/25'
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">{session.title}</span>
                  {session.id === sessionId && (
                    <span
                      aria-hidden="true"
                      title={`本会话已加载 ${entries.length} 条观测记录（每个会话保留尾部 500 条）`}
                      className="shrink-0 text-xs tabular-nums text-sidebar-foreground/50"
                    >
                      {entries.length} 条
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="px-4 pt-2 pb-3.5 text-xs leading-relaxed text-sidebar-foreground/45">
        <div className="flex items-center justify-between gap-2">
          <p>记录落盘 ~/.cogent/inspect</p>
          <Hint tip="在资源管理器中打开记录目录" side="top">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="在资源管理器中打开记录目录"
              className="shrink-0 text-sidebar-foreground/55 hover:bg-[color:var(--chrome-hover)] hover:text-sidebar-foreground"
              onClick={() => void openInspectDir()}
            >
              <IconFolderOpen />
            </Button>
          </Hint>
        </div>
        <p>每个会话保留尾部 500 条</p>
        {openError !== null && (
          <p role="alert" className="mt-1 text-destructive">
            {openError}
          </p>
        )}
      </div>
    </div>
  )
}
