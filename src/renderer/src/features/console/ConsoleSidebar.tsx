/**
 * 控制台会话块：会话列表（点选 = 时间线数据源切换）+ 搜索。
 * 行配方照 UI布局.md 列表行（h-8）；运行中的会话带呼吸点，当前会话行尾给条目数。
 * 层过滤不在这里 —— 它是时间线的读法，留在中栏工具条（ConsoleTimeline）。
 */
import { useMemo, useState } from 'react'
import { Input } from '@/components/ui/input'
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

  const visible = useMemo(() => {
    const text = keyword.trim()
    return text === '' ? sessions : sessions.filter((session) => session.title.includes(text))
  }, [sessions, keyword])

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-4 pt-4 pb-2 text-xs">
        <span className="font-semibold text-sidebar-foreground/55">会话</span>
        <span className="tabular-nums text-sidebar-foreground/45">{sessions.length}</span>
      </div>

      <div className="px-3 pb-2">
        <Input
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          placeholder="搜索会话"
          aria-label="搜索会话"
          className="border-0 bg-[color:var(--chrome-hover)] text-sm placeholder:text-sidebar-foreground/45"
        />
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
                    <span aria-hidden="true" className="shrink-0 text-xs tabular-nums text-sidebar-foreground/50">
                      {entries.length}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="px-4 pt-2 pb-3.5 text-xs leading-relaxed text-sidebar-foreground/45">
        记录落盘 ~/.cogent/inspect
        <br />
        每个会话保留尾部 500 条
      </p>
    </div>
  )
}
