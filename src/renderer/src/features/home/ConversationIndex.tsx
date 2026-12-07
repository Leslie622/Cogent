/**
 * 对话索引轨道（content-main 首页会话视图 → 对话流 MessageScroller 左侧的
 * 绝对定位刻度列）：架构位置 = ChatMessages 内的覆盖层；职责边界 = 轮级索引
 * 的呈现 + 激活轮判定（自读视口几何）+ 点击经 message-scroller 的
 * scrollToMessage 定位 —— 消息由 HomeChat 单向传入，本件不读 store、不持
 * 会话数据；激活态是纯视口派生量（不落 store）。
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { cn } from 'cn'
import { useMessageScroller, useMessageScrollerFollowing } from '@/components/agent/message-scroller'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import type { MessageLike } from './MessageRow'

const EMPTY_ANSWERS: ReadonlyMap<string, string> = new Map()

/** 摘要只保留可读纯文本，不把代码围栏、图片地址与 Markdown 标记带进窄卡片。 */
export function conversationPreviewText(content: string): string {
  return content.replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#*_>`~|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 240)
}

/**
 * 对话索引轨道（参考稿动画）：短横线刻度一列，宽度/颜色 transition ——
 * 索引粒度 = 一轮问答（一问一答一个刻度，锚在该轮提问消息上）：刻度语义是
 * "第几轮对话"而非"第几条消息"，回复不单独占刻度。① 静止态：当前轮的刻度
 * 伸长加深；② hover 阶梯（用户对标 ChatGPT）：悬停刻度最长、两侧按距离依次
 * 变短（24/17/14/10px），颜色同步减淡 —— 宽度差即"指针位置感"。items-start
 * 让加长向右伸，同参考稿。点击刻度经 message-scroller 的 scrollToMessage
 * 平滑居中定位（库的强项，直接用）。
 * 激活轮自算而不用库的 visibility/scrollable 快照：快照要等真实滚动才提交
 * （挂载默认吸底后是空），且 content-visibility 裁剪的占位高度会让 scrollable
 * 的"还能滚"判断在真到底时仍为真 —— 自算只有两条稳定规则：视口顶边压着的
 * 最后一条提问消息所在轮为当前；按真实 scrollHeight 口径已吸底时点亮末轮。
 */
export const ConversationIndex = memo(function ConversationIndex({ messages, answers = EMPTY_ANSWERS }: { messages: MessageLike[]; answers?: ReadonlyMap<string, string> }) {
  const { scrollToMessage } = useMessageScroller()
  const following = useMessageScrollerFollowing()
  // 刻度 = 每轮的提问（user 消息）；turnIds 供激活判定时从全部消息条目里筛提问。
  // turns 随 messages 每 delta 换引用（流式），但轮集合只在新增提问时真变 ——
  // turnIds 以 id 串（值相等）为 memo 键稳住 Set 引用，下方 effect 依赖
  // [turnIds] 才能做到"轮数变化才重跑"，而非每个 token 都重跑
  const turns = useMemo(() => messages.filter((m) => m.role === 'user'), [messages])
  const turnKey = turns.map((m) => m.id).join('\n')
  const turnIds = useMemo(() => new Set(turnKey.split('\n')), [turnKey])
  const [activeId, setActiveId] = useState<string | null>(null)
  // hover 的刻度序号：进刻度置值、轨道整体移出清空（刻度间移动不闪断）
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  // turns 只进 ref 不进 effect 依赖：流式期间依赖 turns/messages 会让滚动
  // 监听被每个 delta 反复拆装 + 刻度全量重测（getBoundingClientRect 风暴）；
  // effect 只在轮集合变化时重建，measure 经 ref 读最新 turns
  const turnsRef = useRef(turns)
  turnsRef.current = turns

  useEffect(() => {
    // 跟随状态由滚动 owner 维护；逐帧读取 scrollHeight 会强制布局整段流式正文。
    if (following || turnsRef.current.length <= 1) {
      setActiveId(turnsRef.current.at(-1)?.id ?? null)
      return
    }
    const vp = document.querySelector<HTMLElement>('[data-slot=message-scroller-viewport]')
    if (!vp) return
    const measure = () => {
      const latest = turnsRef.current
      const items = [
        ...vp.querySelectorAll<HTMLElement>('[data-slot=message-scroller-item]'),
      ]
      if (items.length === 0) return
      // 吸底特判：滚到底用户看的是结尾（scrollHeight 是真实口径，不受裁剪影响）
      if (vp.scrollTop + vp.clientHeight >= vp.scrollHeight - 8) {
        setActiveId(latest[latest.length - 1]?.id ?? null)
        return
      }
      // 常规：顶边压着的最后一条提问 = 当前轮（回复消息归属其前面的提问轮，
      // 不参与判定，只按顺序扫、命中提问才更新 —— 不能见非提问条目就 break）
      let current: string | null = latest[0]?.id ?? null
      const viewportTop = vp.getBoundingClientRect().top
      for (const item of items) {
        const id = item.dataset.messageId
        if (!id || !turnIds.has(id)) continue
        if (item.getBoundingClientRect().top <= viewportTop + 0.5) current = id
      }
      setActiveId(current)
    }
    let frame: number | undefined
    const schedule = () => { frame ??= requestAnimationFrame(() => { frame = undefined; measure() }) }
    measure()
    vp.addEventListener('scroll', schedule, { passive: true })
    return () => { vp.removeEventListener('scroll', schedule); if (frame !== undefined) cancelAnimationFrame(frame) }
  }, [turnIds, following])

  return (
    <div
      // z-30：高于停靠输入卡时滚动根上的顶部渐隐叠层（z-25）。轨道在视口外，遮罩时代不受渐隐影响。
      className="conversation-index absolute top-1/2 left-3 z-30 -translate-y-1/2"
      onMouseLeave={() => setHoverIndex(null)}
    >
      <div className="flex w-6 flex-col items-start">
      {turns.map((message, index) => {
        const active = message.id === activeId
        // 宽度阶梯保留；降低常态与悬停色深，避免索引抢正文的注意力。
        const dist = hoverIndex === null ? null : Math.abs(index - hoverIndex)
        const [width, shade] =
          dist === null
            ? active
              ? ['w-5', 'bg-foreground/35']
              : ['w-2.5', 'bg-foreground/15']
            : dist === 0
              ? ['w-6', 'bg-foreground/40']
              : dist === 1
                ? ['w-[17px]', 'bg-foreground/30']
                : dist === 2
                  ? ['w-3.5', 'bg-foreground/20']
                  : ['w-2.5', 'bg-foreground/15']
        const answer = conversationPreviewText(answers.get(message.id) ?? '')
        return (
          <HoverCard key={message.id} onOpenChange={(open) => {
            if (open) setHoverIndex(index)
            else setHoverIndex((current) => current === index ? null : current)
          }}>
            <HoverCardTrigger delay={200} closeDelay={80} render={
              <button type="button" className="flex h-2.5 w-6 items-center" aria-label={`定位消息：${message.content.slice(0, 12)}`}
                aria-current={active ? 'location' : undefined}
                onMouseEnter={() => setHoverIndex(index)}
                onClick={() => scrollToMessage(message.id, { align: 'center', behavior: 'smooth' })} />
            }>
              <span aria-hidden="true" className={cn('block h-[3px] rounded-full transition-all duration-200', width, shade)} />
            </HoverCardTrigger>
            <HoverCardContent side="right" align="center" sideOffset={12} className="max-w-[calc(100vw-2rem)]">
              <p className="line-clamp-2 font-medium wrap-break-word">{conversationPreviewText(message.content)}</p>
              {answer !== '' && <p className="mt-1 line-clamp-3 leading-relaxed wrap-break-word text-muted-foreground">{answer}</p>}
            </HoverCardContent>
          </HoverCard>
        )
      })}
      </div>
    </div>
  )
})
