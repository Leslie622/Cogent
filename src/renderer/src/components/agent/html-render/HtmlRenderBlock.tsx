/**
 * 对话内的可视化块（对话内 HTML 可视化）：一张已发布的页面与悬浮工具栏，位于过程折叠之外。
 * 引用只认 html_render 的成功结果（Host 签发）；页面字节与展示授权都不在引用里，授权在块挂载时按会话申请。
 *
 * - 装载：只在靠近可见范围时申请授权、挂载页面，离开就卸载——未查看的旧页面不在后台执行。卸载后按最近
 *   报出的真实高度占位，重挂时先按它撑开，页面报出高度之前不跳。
 * - 高度：贴合内容。页面上报的实时高度优先，其次是随引用的多宽测量初值，最后是工具给的提示值
 *  （shared/html-render/reference.ts）；超过上限转帧内滚动，主文档不外溢。
 * - 滚动只有一个 owner（消息流的跟随意图）：页面里的滚轮与翻页键经桥转给它；读者刚在页面里操作过、
 *   页面因此长高时放开吸底，读到的位置交给浏览器的滚动锚定。
 * - 网络查看器没有桌面壳：只显示标题占位，不申请授权、不请求页面字节。
 */
import { useEffect, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Maximize2, Monitor, RotateCw, TriangleAlert } from 'lucide-react'
import type { HtmlRenderReference } from '@/env.d'
import { HTML_RENDER_COLUMN_WIDTH, htmlRenderFrameHeight } from '@shared/html-render/reference'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Spinner } from '@/components/ui/spinner'
import { showErrorToast } from '@/components/ui/sonner'
import { useMessageScrollerInput } from '@/components/agent/message-scroller'
import { useHtmlRenderTheme } from '@/lib/html-render/theme'
import { htmlRenderBridge } from '@/lib/html-render/client'
import { recalledHtmlRenderHeight, rememberHtmlRenderHeight } from '@/lib/html-render/heights'
import { requestHtmlRenderMeasure, type HtmlRenderFrameHandlers } from '@/lib/html-render/frame'
import { humanizeError } from '@/lib/ipc'
import { HtmlRenderPage } from './HtmlRenderPage'
import { HtmlRenderFullscreen } from './HtmlRenderFullscreen'
import { HtmlRenderSourceButton } from './HtmlRenderSourceDialog'
import { HtmlRenderSaveButton } from './HtmlRenderSaveButton'
import { HtmlRenderImageDialog } from './HtmlRenderImageDialog'
import { useHtmlRenderLease } from './use-html-render-lease'
import { useNearViewport } from './use-near-viewport'

/** 读者在页面里操作之后这段时间内页面长高，算作这次操作的结果 */
const INTERACTION_WINDOW_MS = 4000
/** 占位与失败提示的高度：块不塌陷，也不在对话里空出一大片 */
const NOTICE_HEIGHT = 120

export function HtmlRenderBlock({ reference, sessionId }: { reference: HtmlRenderReference; sessionId?: string }) {
  const { renderId, title } = reference
  const root = useRef<HTMLElement | null>(null)
  const pageFrame = useRef<HTMLIFrameElement | null>(null)
  const [scope, setScope] = useState<HTMLElement | null>(null)
  const attach = useCallback((node: HTMLElement | null) => {
    root.current = node
    setScope(node)
  }, [])
  const bridge = htmlRenderBridge()
  const near = useNearViewport(root)
  // 网络查看器没有 preload；没有会话身份也无从申请授权
  const desktop = bridge !== undefined && sessionId !== undefined
  const projection = useHtmlRenderTheme(scope)
  const scroller = useMessageScrollerInput()
  const lease = useHtmlRenderLease(
    desktop && near,
    { sessionId: sessionId ?? '', renderId },
    projection?.theme
  )
  const { view, initialTheme, error, generation, stalled } = lease

  const [width, setWidth] = useState<number>(HTML_RENDER_COLUMN_WIDTH)
  // 初值取这个页面在列宽下记得的高度：重挂的帧一开始就是上次的真实高度
  const [contentHeight, setContentHeight] = useState<number | undefined>(() => recalledHtmlRenderHeight(renderId, HTML_RENDER_COLUMN_WIDTH))
  const [fullscreen, setFullscreen] = useState(false)
  const [image, setImage] = useState<number>()
  // 授权撤销或离场卸载时关闭全屏与图片浮层，避免滚动回来后已关闭的弹层意外重开。
  useEffect(() => {
    if (view === undefined || !near) {
      setFullscreen(false)
      setImage(undefined)
    }
  }, [view, near])
  // 回调里读最新值：页面的处理器必须是稳定引用，换了引用页面就重载
  const latest = useRef({ width, scroller, view })
  useLayoutEffect(() => {
    latest.current = { width, scroller, view }
  })
  const interactedAt = useRef(Number.NEGATIVE_INFINITY)
  const measured = useRef<number | null>(null)

  useLayoutEffect(() => {
    const element = root.current
    if (element === null) return
    const measure = (): void => {
      const next = Math.round(element.getBoundingClientRect().width)
      const resized = measured.current !== null && measured.current !== next
      measured.current = next
      // 回调里读的最新宽度立刻跟上：随后的高度上报按它记
      latest.current = { ...latest.current, width: next }
      setWidth(next)
      // 换了宽度先按这个宽度下记得的高度占位；页面若挂着，随后会报出新的
      setContentHeight(recalledHtmlRenderHeight(renderId, next))
      // 不在视口里的页面收不到自己的尺寸变化（浏览器节流它的渲染）：挂着的页面由这里请它重量
      if (resized) requestHtmlRenderMeasure(pageFrame.current)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [renderId])

  const handlers = useMemo<HtmlRenderFrameHandlers>(() => ({
    onHeight: (height) => {
      rememberHtmlRenderHeight(renderId, latest.current.width, height)
      setContentHeight(height)
    },
    onOpenLink: (request) => {
      const leaseId = latest.current.view?.leaseId
      // 页面经桥请求的外链：Main 只收 http(s) 绝对地址，交给系统浏览器
      if (leaseId === undefined || bridge === undefined) return
      void bridge.openLink({ leaseId, url: request.url }).catch((cause: unknown) => {
        showErrorToast(humanizeError(cause), '链接未能打开')
      })
    },
    onOpenImage: (index) => setImage(index),
    onEscape: () => root.current?.focus({ preventScroll: true }),
    onScrollIntent: (direction) => latest.current.scroller?.wheelIntent(direction),
    onInput: () => {
      interactedAt.current = performance.now()
    }
  }), [renderId, bridge])

  const height = htmlRenderFrameHeight(reference, width, contentHeight)
  // 读者刚在页面里操作过、页面因此长高：不再把聊天拉回末尾（放开吸底要赶在滚动壳贴底之前，所以放在布局阶段）
  const previousHeight = useRef(height)
  useLayoutEffect(() => {
    const grown = height - previousHeight.current
    previousHeight.current = height
    if (grown > 1 && performance.now() - interactedAt.current < INTERACTION_WINDOW_MS) scroller?.release()
  }, [height, scroller])

  const page = view !== undefined && initialTheme !== undefined && projection !== undefined && error === undefined && !stalled
  // 载入中与已装载的块都按（记得的或测量的）高度占位；只有提示替代页面时收成一行
  const boxHeight = desktop && error === undefined && !stalled ? height : NOTICE_HEIGHT

  return (
    <section
      ref={attach}
      data-html-render={renderId}
      aria-label={`可视化：${title}`}
      tabIndex={-1}
      className="group/html-render relative min-w-0 overflow-hidden rounded-xl outline-none"
      style={{ height: boxHeight, ...projection?.surface }}
    >
      {!desktop && (
        <HtmlRenderNotice title={title} detail="需在桌面应用中查看" icon={<Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />} />
      )}
      {desktop && error !== undefined && (
        <HtmlRenderNotice
          title={title}
          detail={error}
          alert
          icon={<TriangleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />}
          action={<Button variant="outline" size="xs" onClick={lease.retry}>重试</Button>}
        />
      )}
      {desktop && error === undefined && stalled && (
        <HtmlRenderNotice
          title={title}
          detail="页面没有正常装载（它把自己导到了不允许的地址）"
          alert
          icon={<TriangleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />}
          action={<Button variant="outline" size="xs" onClick={lease.reload}><RotateCw />重新装载</Button>}
        />
      )}
      {desktop && error === undefined && !stalled && !page && (
        <div className="flex size-full items-center justify-center" role="status" aria-label="正在载入可视化">
          <Spinner className="text-muted-foreground" />
        </div>
      )}
      {page && (
        <>
          <HtmlRenderPage
            key={generation}
            view={view}
            initialTheme={initialTheme}
            theme={projection.theme}
            handlers={handlers}
            title={title}
            className="block size-full"
            frameRef={pageFrame}
          />
          {/* 轻量悬浮：停在块上或键盘聚焦时出现；触屏没有悬停，常显 */}
          <div
            data-slot="html-render-toolbar"
            className="absolute end-1.5 top-1.5 flex items-center gap-0.5 rounded-[var(--radius-md)] bg-popover/85 p-0.5 opacity-0 shadow-sm ring-1 ring-foreground/10 backdrop-blur-sm transition-opacity duration-150 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/html-render:opacity-100"
          >
            <Hint tip="全屏查看">
              <Button variant="ghost" size="icon-xs" aria-label="全屏查看" onClick={() => setFullscreen(true)}>
                <Maximize2 />
              </Button>
            </Hint>
            <HtmlRenderSourceButton leaseId={view.leaseId} title={title} />
            <HtmlRenderSaveButton leaseId={view.leaseId} />
          </div>
        </>
      )}
      {fullscreen && view !== undefined && initialTheme !== undefined && (
        <HtmlRenderFullscreen
          key={generation}
          view={view}
          initialTheme={initialTheme}
          reference={reference}
          onOpenLink={handlers.onOpenLink}
          onOpenImage={handlers.onOpenImage}
          onClose={() => setFullscreen(false)}
        />
      )}
      {image !== undefined && view !== undefined && (
        <HtmlRenderImageDialog src={`${view.imageUrlBase}${image}`} onClose={() => setImage(undefined)} />
      )}
    </section>
  )
}

/** 块内的一段提示（占位、失败、需要重装）：标题在上，原因在下，可选一个动作。 */
function HtmlRenderNotice({ title, detail, alert = false, icon, action }: {
  title: string
  detail: string
  alert?: boolean
  icon: ReactNode
  action?: ReactNode
}) {
  return (
    <div
      role={alert ? 'alert' : undefined}
      className="flex size-full flex-col items-start justify-center gap-1.5 rounded-xl border border-border px-4 py-3"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
        {icon}
        <span className="truncate">{title}</span>
      </span>
      <span className="text-xs text-muted-foreground">{detail}</span>
      {action}
    </div>
  )
}
