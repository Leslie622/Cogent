/** 聊天滚动壳：controller 独占跟随与贴底，工作行单节点按跟随意图切换定位。
 *  嵌入文档（对话内可视化页面这类帧）里的滚轮与翻页键不经过视口：经 useMessageScrollerInput 交回同一个跟随意图。 */
import * as React from "react"
import {
  MessageScroller as MessageScrollerPrimitive,
  useMessageScroller as usePrimitiveMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
} from "@shadcn/react/message-scroller"
import { cn } from "cn"

import { Button } from "@/components/ui/button"
import { ArrowDownIcon } from "lucide-react"

/** Provider 级跟随意图：发送、索引和回底按钮共用。 */
type FollowingStore = {
  get: () => boolean
  subscribe: (listener: () => void) => () => void
  set: (next: boolean) => void
}

function createFollowingStore(): FollowingStore {
  let current = true
  const listeners = new Set<() => void>()
  return {
    get: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set: (next) => {
      if (current === next) return
      current = next
      listeners.forEach((listener) => listener())
    },
  }
}

const NOOP_PIN = () => {}

type ScrollPosition = { top: number; height: number; viewportHeight: number; viewportWidth: number }
type ReadingIntent = ScrollPosition & { source: "wheel" | "keyboard" | "touch" | "scrollbar"; moved: boolean }

const ScrollerRefsContext = React.createContext<{
  following: FollowingStore
  pin: React.RefObject<() => void>
  readingIntent: React.RefObject<ReadingIntent | null>
  programmaticScroll: React.RefObject<"none" | "smooth" | "interrupted">
  /** 滚动意图（带符号的 deltaY）：视口上的滚轮与嵌入文档转来的滚轮、翻页键共用同一套规则 */
  wheelIntent: React.RefObject<(deltaY: number) => void>
  release: () => void
} | null>(null)

const ScrollerNodesContext = React.createContext<{
  viewport: HTMLDivElement | null
  content: HTMLDivElement | null
  setViewport: (node: HTMLDivElement | null) => void
  setContent: (node: HTMLDivElement | null) => void
} | null>(null)

/** RO 只把真实尺寸变化交给同一个 pin owner。
 * 不用平移抵消小数坐标：几何归零可能反而破坏图标像素稳定，见 docs/技术笔记/呈现与调研/流式呈现动效.md。
 */
function useStreamingBottomPin() {
  const refs = React.useContext(ScrollerRefsContext)!
  const { viewport, content } = React.useContext(ScrollerNodesContext)!
  const primitive = usePrimitiveMessageScroller()
  React.useLayoutEffect(() => {
    // null 是 DOM 撤销/尚未提交的生命周期信号；节点就绪会重新注册，而非跳过初始化。
    if (viewport === null || content === null) return
    const position = (): ScrollPosition => ({ top: viewport.scrollTop, height: viewport.scrollHeight,
      viewportHeight: viewport.clientHeight, viewportWidth: viewport.clientWidth })
    const sameLayout = (a: ScrollPosition, b: ScrollPosition): boolean =>
      a.height === b.height && a.viewportHeight === b.viewportHeight && a.viewportWidth === b.viewportWidth
    const interruptProgrammaticScroll = () => {
      if (refs.programmaticScroll.current !== "smooth") return
      refs.programmaticScroll.current = "interrupted"
      // 只中断本地API发起的旧平滑目标；capture之后浏览器仍执行本次原生输入。
      viewport.scrollTo({ top: viewport.scrollTop, behavior: "instant" })
    }
    const towardBottom = (source: ReadingIntent["source"]) => {
      if (refs.following.get()) return
      const current = position()
      // 已到底时原生输入不会再产生位移/scroll；明确向下就是主动回底。
      // 滚动条按下尚无方向，仍须等后面的真实下行位移。
      if (source !== "scrollbar" && current.height - current.top - current.viewportHeight <= 2) {
        refs.readingIntent.current = null
        refs.following.set(true)
        pin()
        return
      }
      refs.readingIntent.current = { ...current, source, moved: false }
    }
    const pin = () => {
      // 库的定位 spacer 会在内容末尾追加空白（scrollToMessage 给目标留居中的滚动行程）：
      // 内容本来就放得下、或已在跟随底部时，它只会把停靠输入卡顶离视口底边，留下一条空白。
      // 让库走它自己的 scrollToEnd 把 spacer 归零（内部 ref 一并复位），再回底。
      const spacer = content.querySelector<HTMLElement>('[data-message-scroller-spacer]')
      const spacerHeight = spacer !== null && spacer.hidden !== true ? spacer.offsetHeight : 0
      if (spacerHeight > 0 && (refs.following.get() || content.scrollHeight - spacerHeight <= viewport.clientHeight + 1)) {
        primitive.scrollToEnd({ behavior: 'instant' })
        if (refs.following.get()) return
      }
      if (!refs.following.get()) {
        const intent = refs.readingIntent.current
        if (intent !== null && !sameLayout(intent, position())) refs.readingIntent.current = null
        return
      }
      viewport.scrollTop = viewport.scrollHeight
    }
    refs.pin.current = pin
    // spacer 由库在 scrollToMessage 等定位时写入；内容槽 border-box 因显式 min-height
    // 不因此变化，RO 不会响。直接盯 spacer 的 hidden/style，一写入就把不需要的空白清掉。
    const spacerNode = content.querySelector<HTMLElement>('[data-message-scroller-spacer]')
    const spacerObserver = new MutationObserver(pin)
    if (spacerNode !== null) spacerObserver.observe(spacerNode, { attributes: true, attributeFilter: ['hidden', 'style'] })
    const onScroll = () => {
      const intent = refs.readingIntent.current
      if (intent === null || refs.following.get()) return
      const current = position()
      // RO/终态折叠改变的滚动范围不算用户回底，旧程序scroll也没有输入资格。
      if (!sameLayout(intent, current)) {
        refs.readingIntent.current = null
        return
      }
      const toward = current.top > intent.top
      refs.readingIntent.current = { ...current, source: intent.source, moved: intent.moved || toward }
      if (toward && current.height - current.top - current.viewportHeight <= 2) {
        refs.readingIntent.current = null
        refs.following.set(true)
        pin()
      }
    }
    // 向上翻是读者要往回看：放开吸底；向下翻记下回底意图，到底即恢复跟随
    refs.wheelIntent.current = (deltaY) => {
      if (deltaY === 0) return
      interruptProgrammaticScroll()
      if (deltaY < 0) refs.release()
      else towardBottom("wheel")
    }
    const onWheel = (event: WheelEvent) => refs.wheelIntent.current(event.deltaY)
    let scrollbarActive = false
    const onPointerDown = (event: PointerEvent) => {
      // 只在原生滚动条轨道交还阅读权，正文点击不改变跟随。
      const bounds = viewport.getBoundingClientRect()
      if (event.clientX >= bounds.left + viewport.clientWidth) {
        interruptProgrammaticScroll()
        refs.release()
        scrollbarActive = true
        towardBottom("scrollbar")
      }
    }
    const onPointerUp = () => {
      if (!scrollbarActive) return
      onScroll()
      scrollbarActive = false
      if (refs.readingIntent.current?.source === "scrollbar") refs.readingIntent.current = null
    }
    const onPointerMove = () => {
      if (scrollbarActive) towardBottom("scrollbar")
    }
    const onPointerCancel = () => {
      scrollbarActive = false
      if (refs.readingIntent.current?.source === "scrollbar") refs.readingIntent.current = null
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target !== viewport) return
      const away = ["PageUp", "Home", "ArrowUp"].includes(event.key) || (event.key === " " && event.shiftKey)
      const toward = ["PageDown", "End", "ArrowDown"].includes(event.key) || (event.key === " " && !event.shiftKey)
      if (!away && !toward) return
      interruptProgrammaticScroll()
      if (away) refs.release()
      else towardBottom("keyboard")
    }
    let touchY: number | null = null
    const onTouchStart = (event: TouchEvent) => {
      interruptProgrammaticScroll()
      refs.release()
      touchY = event.touches[0].clientY
    }
    const onTouchMove = (event: TouchEvent) => {
      const previousY = touchY
      touchY = event.touches[0].clientY
      if (previousY === null) return
      if (touchY > previousY) refs.release()
      else if (touchY < previousY) towardBottom("touch")
    }
    const onTouchEnd = () => { touchY = null }
    const onTouchCancel = () => {
      touchY = null
      if (refs.readingIntent.current?.source === "touch") refs.readingIntent.current = null
    }
    const onScrollEnd = () => {
      // 旧程序平滑被截停后可能迟到一个scrollend，不能撤销新登记的原生手势。
      if (refs.programmaticScroll.current !== "none") {
        refs.programmaticScroll.current = "none"
        return
      }
      const intent = refs.readingIntent.current
      if (intent !== null && intent.moved && !(intent.source === "scrollbar" && scrollbarActive)) {
        refs.readingIntent.current = null
      }
    }
    const observer = new ResizeObserver(pin)
    observer.observe(content)
    observer.observe(viewport)
    viewport.addEventListener("scroll", onScroll, { passive: true })
    viewport.addEventListener("wheel", onWheel, { passive: true, capture: true })
    viewport.addEventListener("touchstart", onTouchStart, { passive: true, capture: true })
    viewport.addEventListener("touchmove", onTouchMove, { passive: true, capture: true })
    viewport.addEventListener("touchend", onTouchEnd, { passive: true, capture: true })
    viewport.addEventListener("touchcancel", onTouchCancel, { passive: true, capture: true })
    viewport.addEventListener("keydown", onKeyDown, true)
    viewport.addEventListener("pointerdown", onPointerDown, true)
    viewport.addEventListener("scrollend", onScrollEnd, { passive: true })
    window.addEventListener("pointerup", onPointerUp, true)
    window.addEventListener("pointermove", onPointerMove, true)
    window.addEventListener("pointercancel", onPointerCancel, true)
    pin()
    return () => {
      spacerObserver.disconnect()
      observer.disconnect()
      if (refs.pin.current === pin) {
        refs.pin.current = NOOP_PIN
        refs.wheelIntent.current = NOOP_PIN
        refs.readingIntent.current = null
        refs.programmaticScroll.current = "none"
      }
      viewport.removeEventListener("scroll", onScroll)
      viewport.removeEventListener("wheel", onWheel, true)
      viewport.removeEventListener("touchstart", onTouchStart, true)
      viewport.removeEventListener("touchmove", onTouchMove, true)
      viewport.removeEventListener("touchend", onTouchEnd, true)
      viewport.removeEventListener("touchcancel", onTouchCancel, true)
      viewport.removeEventListener("keydown", onKeyDown, true)
      viewport.removeEventListener("pointerdown", onPointerDown, true)
      viewport.removeEventListener("scrollend", onScrollEnd)
      window.removeEventListener("pointerup", onPointerUp, true)
      window.removeEventListener("pointermove", onPointerMove, true)
      window.removeEventListener("pointercancel", onPointerCancel, true)
    }
  }, [refs, viewport, content, primitive])
}

/** 内容槽显式撑到视口高。百分比 min-height + 内层 flex-1 在窗口刚拉高、嵌套 flex
 *  或滚动库测量时机里不一定兼得：短内容的停靠卡会停在自己的自然末尾，下方留一条与
 *  “视口 − 内容”等高的空白（2026-12-08 用户实况）。像素值是同一事实的硬口径，
 *  随视口 RO 更新；内容本身更高时 min-height 不起作用，不压滚动范围。 */
function useContentFillToViewport() {
  const { viewport, content } = React.useContext(ScrollerNodesContext)!
  React.useLayoutEffect(() => {
    if (viewport === null || content === null) return
    let lastHeight = -1
    const apply = () => {
      // 侧栏与工作区开合/拖拽只改变视口宽度，高度未变时跳过写入 minHeight，避免多余样式变更。
      const height = viewport.getBoundingClientRect().height
      if (height === lastHeight) return
      lastHeight = height
      content.style.minHeight = `${height}px`
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(viewport)
    return () => {
      observer.disconnect()
      content.style.minHeight = ''
    }
  }, [viewport, content])
}

function MessageScrollerProvider({ children, ...props }: React.ComponentProps<typeof MessageScrollerPrimitive.Provider>) {
  const [viewport, updateViewport] = React.useState<HTMLDivElement | null>(null)
  const [content, updateContent] = React.useState<HTMLDivElement | null>(null)
  const [following] = React.useState(createFollowingStore)
  const pin = React.useRef<() => void>(NOOP_PIN)
  const readingIntent = React.useRef<ReadingIntent | null>(null)
  const programmaticScroll = React.useRef<"none" | "smooth" | "interrupted">("none")
  const wheelIntent = React.useRef<(deltaY: number) => void>(() => {})
  // 稳定 ref 避免普通父更新产生 detach；状态通知消费者处理真正的卸载和节点替换。
  const setViewport = React.useCallback((node: HTMLDivElement | null) => {
    updateViewport(node)
  }, [])
  const setContent = React.useCallback((node: HTMLDivElement | null) => {
    updateContent(node)
  }, [])
  const nodes = React.useMemo(() => ({ viewport, content, setViewport, setContent }), [viewport, content, setViewport, setContent])
  const refs = React.useMemo(() => ({
    following,
    pin,
    readingIntent,
    programmaticScroll,
    wheelIntent,
    release: () => {
      readingIntent.current = null
      following.set(false)
    },
  }), [following])
  return <ScrollerRefsContext.Provider value={refs}>
    <ScrollerNodesContext.Provider value={nodes}>
      <MessageScrollerPrimitive.Provider {...props} autoScroll={false}>{children}</MessageScrollerPrimitive.Provider>
    </ScrollerNodesContext.Provider>
  </ScrollerRefsContext.Provider>
}

/** 嵌入文档里的输入：帧内的滚轮与翻页键到不了视口，交回同一个跟随意图，规则与视口上的滚轮相同；
 *  读者在嵌入文档里操作、它因此长高时用 release 放开吸底，阅读位置交给浏览器的滚动锚定。
 *  跟随只有这一个 owner，嵌入方不自己改滚动位置。不在滚动壳内时返回 undefined。 */
function useMessageScrollerInput(): { wheelIntent: (deltaY: number) => void; release: () => void } | undefined {
  const refs = React.useContext(ScrollerRefsContext)
  return React.useMemo(() => refs === null ? undefined : {
    wheelIntent: (deltaY: number) => refs.wheelIntent.current(deltaY),
    release: refs.release,
  }, [refs])
}

/** 订阅 Provider 级跟随意图，不决定流内业务状态是否存在。 */
function useMessageScrollerFollowing(): boolean {
  const refs = React.useContext(ScrollerRefsContext)!
  return React.useSyncExternalStore(refs.following.subscribe, refs.following.get, refs.following.get)
}

/** 保留同一个状态节点和流内高度；仅跟随溢出内容时脱离滚动绘制坐标。
 * fixed 的位置由视口与内容尾距决定，不复制源的小数 y，也不接管 scrollTop。
 */
function MessageScrollerPinnedRow({ children }: { children: React.ReactNode }) {
  const refs = React.useContext(ScrollerRefsContext)!
  const { viewport, content } = React.useContext(ScrollerNodesContext)!
  const slotRef = React.useRef<HTMLDivElement>(null)
  const originRef = React.useRef<HTMLDivElement>(null)
  const rowRef = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (viewport === null || content === null) return
    const slot = slotRef.current!
    const row = rowRef.current!
    let previous: { top: number; left: number; width: number; height: number } | null = null
    const release = () => {
      previous = null
      slot.style.height = ""
      row.style.position = ""
      row.style.top = ""
      row.style.left = ""
      row.style.width = ""
    }
    const sync = () => {
      if (!refs.following.get() || viewport.scrollHeight <= viewport.clientHeight) {
        release()
        return
      }
      const slotBox = slot.getBoundingClientRect()
      const viewportBox = viewport.getBoundingClientRect()
      const height = row.getBoundingClientRect().height
      // 两个边沿同属内容坐标，贴底前后尾距不变；RO先后顺序不会把中间态抄给工作行。
      const inset = content.getBoundingClientRect().bottom - slotBox.bottom
      const top = viewportBox.bottom - inset - height
      if (height === 0 || top < viewportBox.top || top + height > viewportBox.bottom) {
        release()
        return
      }
      // inline-size 查询容器会成为 fixed 包含块；rect 是窗口坐标，
      // top/left 却相对此包含块。用同级零尺寸锚点测原点，避免聊天面板偏移被重复加算。
      const origin = originRef.current!.getBoundingClientRect()
      const fixedTop = top - origin.top
      const fixedLeft = slotBox.left - origin.left
      // 尾距相减有浮点噪声；同一落点不能因万分之一像素误差跨过绘制舍入边界。
      if (previous !== null && Math.abs(fixedTop - previous.top) < 1 / 64 &&
        Math.abs(fixedLeft - previous.left) < 1 / 64 &&
        Math.abs(slotBox.width - previous.width) < 1 / 64 && Math.abs(height - previous.height) < 1 / 64) return
      previous = { top: fixedTop, left: fixedLeft, width: slotBox.width, height }
      slot.style.height = `${height}px`
      row.style.position = "fixed"
      row.style.top = `${fixedTop}px`
      row.style.left = `${fixedLeft}px`
      row.style.width = `${slotBox.width}px`
    }
    const observer = new ResizeObserver(sync)
    observer.observe(viewport)
    observer.observe(content)
    observer.observe(row)
    observer.observe(slot)
    const unsubscribe = refs.following.subscribe(sync)
    sync()
    return () => {
      unsubscribe()
      observer.disconnect()
      release()
    }
  }, [refs, viewport, content])
  return <div ref={slotRef} data-slot="message-scroller-row-slot">
    <div ref={originRef} data-slot="message-scroller-fixed-origin" aria-hidden="true" className="pointer-events-none fixed left-0 top-0 size-0" />
    <div ref={rowRef} data-slot="message-scroller-pinned-row">{children}</div>
  </div>
}

function useMessageScroller() {
  const primitive = usePrimitiveMessageScroller()
  const refs = React.useContext(ScrollerRefsContext)!
  return React.useMemo(() => ({
    scrollToEnd: () => {
      refs.readingIntent.current = null
      refs.programmaticScroll.current = "none"
      refs.following.set(true)
      // 库清除定位 spacer；实际跟随仍只由 pin controller 接管。
      const result = primitive.scrollToEnd({ behavior: "instant" })
      refs.pin.current()
      return result
    },
    scrollToMessage: (...args: Parameters<typeof primitive.scrollToMessage>) => {
      refs.release()
      const result = primitive.scrollToMessage(...args)
      refs.programmaticScroll.current = result && args[1]?.behavior === "smooth" ? "smooth" : "none"
      return result
    },
    scrollToStart: (...args: Parameters<typeof primitive.scrollToStart>) => {
      refs.release()
      const result = primitive.scrollToStart(...args)
      refs.programmaticScroll.current = result && args[0]?.behavior === "smooth" ? "smooth" : "none"
      return result
    },
  }), [primitive, refs])
}

function MessageScroller({ className, ...props }: React.ComponentProps<typeof MessageScrollerPrimitive.Root>) {
  useStreamingBottomPin()
  useContentFillToViewport()
  return <MessageScrollerPrimitive.Root data-slot="message-scroller"
    className={cn("group/message-scroller relative flex min-h-0 w-full flex-1 flex-col overflow-hidden", className)} {...props} />
}

// 视口不设 containment：与小数滚动组合会引起工作行像素跳动，见 docs/技术笔记/呈现与调研/流式呈现动效.md。
function MessageScrollerViewport({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Viewport>) {
  const nodes = React.useContext(ScrollerNodesContext)!
  return (
    <MessageScrollerPrimitive.Viewport
      ref={nodes.setViewport}
      data-slot="message-scroller-viewport"
      className={cn(
        "min-h-0 min-w-0 flex-1 scroll-fade-y scroll-fade-edges scrollbar-thin scrollbar-gutter-stable overflow-y-auto overscroll-contain data-autoscrolling:scrollbar-thumb-transparent data-autoscrolling:scrollbar-track-transparent data-pending-scroll:invisible",
        className
      )}
      {...props}
    />
  )
}

function MessageScrollerContent({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Content>) {
  const nodes = React.useContext(ScrollerNodesContext)!
  return (
    <MessageScrollerPrimitive.Content
      ref={nodes.setContent}
      data-slot="message-scroller-content"
      className={cn("flex h-max min-h-full flex-col gap-6", className)}
      {...props}
    />
  )
}

function MessageScrollerItem({
  className,
  scrollAnchor = false,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Item>) {
  return (
    <MessageScrollerPrimitive.Item
      data-slot="message-scroller-item"
      scrollAnchor={scrollAnchor}
      className={cn(
        "min-w-0 shrink-0 [contain-intrinsic-size:auto_10rem] [content-visibility:auto]",
        className
      )}
      {...props}
    />
  )
}

function MessageScrollerButton({
  direction = "end",
  className,
  children,
  render,
  variant = "secondary",
  size = "icon-sm",
  onClick,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Button> &
  Pick<React.ComponentProps<typeof Button>, "variant" | "size">) {
  const controller = useMessageScroller()
  return (
    <MessageScrollerPrimitive.Button
      onClick={(event) => {
        onClick?.(event)
        if (event.defaultPrevented) return
        event.preventDefault()
        if (direction === "end") controller.scrollToEnd()
        else controller.scrollToStart()
      }}
      data-slot="message-scroller-button"
      data-direction={direction}
      data-variant={variant}
      data-size={size}
      direction={direction}
      className={cn(
        "absolute inset-s-1/2 -translate-x-1/2 border-border bg-background text-foreground transition-[translate,scale,opacity,outline-color] duration-200 hover:bg-muted hover:text-foreground data-[active=false]:pointer-events-none data-[active=false]:scale-95 data-[active=false]:opacity-0 data-[active=false]:duration-400 data-[active=false]:ease-[cubic-bezier(0.7,0,0.84,0)] data-[active=true]:translate-y-0 data-[active=true]:scale-100 data-[active=true]:opacity-100 data-[active=true]:ease-[cubic-bezier(0.23,1,0.32,1)] data-[direction=end]:bottom-4 data-[direction=end]:data-[active=false]:translate-y-full data-[direction=start]:top-4 data-[direction=start]:data-[active=false]:-translate-y-full rtl:translate-x-1/2 data-[direction=start]:[&_svg]:rotate-180",
        className
      )}
      render={render ?? <Button variant={variant} size={size} />}
      {...props}
    >
      {children ?? (
        <>
          <ArrowDownIcon />
          <span className="sr-only">
            {direction === "end" ? "Scroll to end" : "Scroll to start"}
          </span>
        </>
      )}
    </MessageScrollerPrimitive.Button>
  )
}

export {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
  MessageScrollerPinnedRow,
  useMessageScroller,
  useMessageScrollerFollowing,
  useMessageScrollerInput,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
}
