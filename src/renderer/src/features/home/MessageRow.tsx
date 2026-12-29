/**
 * 单条消息渲染件（自 HomeChat 拆出，2026-11-10 回合分组改造）：
 * 用户 = 灰气泡右挂 + 时间戳/复制（纯文本，主流一致）；助手 = 平铺
 * Markdown 正文（Streamdown）+ 思考流（Reasoning，先思考后正文）+ 用量统计行。
 * 与回合容器（TurnGroup）分工：容器管层级（过程体/终答/聚合行），本件管单条。
 * MessageLike 是这组会话视图件共享的消息渲染形状（ConversationIndex 等经
 * HomeChat 再导出使用），定义在此、经 props 单向下发。
 */
import { memo } from 'react'
import { IconCopy, IconPencil } from '@tabler/icons-react'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Message, MessageContent, MessageFooter } from '@/components/agent/message'
import { Bubble, BubbleContent } from '@/components/agent/bubble'
import { Markdown } from '@/components/agent/markdown'
import { Reasoning } from '@/components/agent/reasoning'
import { formatDuration } from '@/lib/format-duration'
import { formatCost } from '@/lib/format-cost'
import { useAppearanceStore } from '@/stores/appearance'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { formatTokens } from './ContextIndicator'
import { CompactionBar } from './CompactionBar'
import type { MessageUsage } from '@/env.d'
import type { AttachmentRef, DirectoryRef } from '@shared/attachments'
import { AttachmentCards } from './composer/AttachmentCards'
import { EntityChip } from './composer/ComposerEntityNode'
import { referenceTextSegments, type ReferenceInput } from '@shared/workspace-context'
import { referencePlainText } from '@/lib/composer/references'
import { HistoryReference } from './ReferenceHistory'

/** 消息的最小渲染形状（chat store 的 ChatMessage，props 单向传入；会话视图
    件 —— ConversationIndex 等 —— 共享，经 HomeChat 再导出）。role 含
    'compaction'（压缩折叠条）：MessageItem 联合随协议扩了角色，
    MessageRow 是其类型流的终点，跟上才有完备分支（常态由 TurnGroup 的
    独立行快路接管，进不到这里） */
export type MessageLike = {
  sources?: import('@shared/session-search').MessageSource[]
  attachments?: AttachmentRef[]
  directories?: DirectoryRef[]
  references?: ReferenceInput
  referenceError?: string
  referencePicturesOmitted?: true
  skills?: Array<{ name: string }>
  command?: { name: 'init' }
  id: string
  role: 'user' | 'assistant' | 'compaction'
  content: string
  thinking?: string
  /** 活跃流式占位标记（chat store 本地字段）：驱动 Reasoning/Markdown 的
   *  流式态 —— 不挂在 id 上，id 是渲染 key 素材（封段不换名，见
   *  docs/模块/消息呈现.md） */
  placeholder?: boolean
  usage?: MessageUsage
  durationMs?: number
  timestamp: number
}

/** 消息时间戳：HH:MM（气泡下小字） */
function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/**
 * assistant 消息元信息行（shadcn message 的 footer 位）：输入/输出 token +
 * 缓存读/写 + 成本 + 模型耗时（+ 工具耗时，回合聚合行）。数据无则整行不渲染 ——
 * 流式占位没有 usage，统计行随 run.completed 在回答完成时出现；简洁模式整行隐藏。
 * 过程中的单次请求另受 showProcessUsage 控制，默认隐藏；回合汇总不消费此开关。
 * 零值省略：
 * 无缓存命中的回答不显示缓存项、无定价模型不显示成本（"没发生"与"值为 0"
 * 在此同义，常显一排 0 是噪音）。时长呈现：单条消息/纯工具回合只有模型时长，
 * 裸数字（主流形态）；回合聚合行带工具打点时两者并挂标签（`5.7s 模型 ·
 * 1.4s 工具`）—— 三数分解对得上头条墙钟（模型 + 工具 + 引擎开销 ≈ 墙钟）。
 */
export function UsageLine({
  usage,
  durationMs,
  toolMs,
  scope = 'turn'
}: {
  usage?: MessageUsage
  durationMs?: number
  /** 工具执行墙钟（区间并集，TurnGroup sumToolMs）；仅回合聚合行传入 */
  toolMs?: number
  /** 由调用位置区分过程明细与最终汇总，不能靠是否有工具耗时推断。 */
  scope?: 'process' | 'turn'
}) {
  const precision = useAppearanceStore((state) => state.durationPrecision)
  const showDetails = useAppearanceStore((state) => state.outputVerbosity === 'high')
  const showProcessUsage = useAppearanceStore((state) => state.showProcessUsage)
  if (!showDetails || (scope === 'process' && !showProcessUsage)) return null
  const parts: string[] = []
  if (usage) {
    parts.push(`↑ ${formatTokens(usage.input)}`, `↓ ${formatTokens(usage.output)}`)
    if (usage.cacheRead > 0) parts.push(`缓存读 ${formatTokens(usage.cacheRead)}`)
    if (usage.cacheWrite > 0) parts.push(`缓存写 ${formatTokens(usage.cacheWrite)}`)
    const cost = usage.totalCost
    if (cost !== undefined && cost > 0) parts.push(formatCost(cost, !usage.totalCostFromProvider))
    // 子会话用量单列：只报结算的次数，详细账（token/成本）在子会话的过程页
    if (usage.subagents !== undefined && usage.subagents.calls > 0) parts.push(`子智能体 ${usage.subagents.calls} 次`)
  }
  if (durationMs !== undefined) {
    if (toolMs !== undefined) {
      parts.push(`${formatDuration(durationMs, precision)} 模型`, `${formatDuration(toolMs, precision)} 工具`)
    } else {
      parts.push(formatDuration(durationMs, precision))
    }
  }
  if (parts.length === 0) return null
  // select-none：统计行是 chrome（消息流容器放开的 select-text 只该落在
  // 正文上，UI 方针 5）—— 拖划正文不把数字行蓝选成片
  return <div className="text-xs text-muted-foreground tabular-nums select-none">{parts.join(' · ')}</div>
}

/** 用户消息行尾：时间戳 + 复制图标钮，钮之间接悬停滑动（2026-11-28）；
 *  时间戳不是行。胶囊读钮自己的 ghost 悬停底色，由外观「开启滑动动画」全局控制。
 *  整行是 chrome：静息透明、悬停消息（或键盘焦点进入）才显形（主流形态，2026-11-29 回归）——
 *  opacity 而非条件挂载，占位不变、显隐不推挤气泡；焦点路径靠 focus-within 兜住。 */
function UserMessageFooter({ message, onRewind, rewindDisabled }: {
  message: { content: string; timestamp: number }
  /** 回退入口：只在主页活动会话传；子会话过程页不传 = 不出现 */
  onRewind?: () => void
  rewindDisabled?: boolean
}) {
  const slide = useHoverSlide({ lazy: true })
  return (
    <MessageFooter
      ref={slide.containerRef}
      className={cn(
        slide.containerClassName,
        'gap-1 px-0 opacity-0 transition-opacity duration-(--hover-transition-duration) group-hover/message:opacity-100 group-focus-within/message:opacity-100',
      )}
    >
      {slide.pill}
      {/* 时间戳是 chrome：select-none（气泡正文保持可选，zcode 时间戳同款） */}
      <span className="text-xs text-muted-foreground select-none">{formatTime(message.timestamp)}</span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="size-6"
        data-hover-slide
        aria-label="复制"
        onClick={() => void navigator.clipboard.writeText(message.content).catch((error: unknown) => console.error('复制消息失败', error))}
      >
        <IconCopy className="size-3.5" />
      </Button>
      {onRewind !== undefined && (
        <Hint tip="从这里重新开始">
          <Button
            variant="ghost"
            size="icon-xs"
            className="size-6"
            data-hover-slide
            aria-label="从这里重新开始"
            disabled={rewindDisabled === true}
            onClick={onRewind}
          >
            <IconPencil className="size-3.5" />
          </Button>
        </Hint>
      )}
    </MessageFooter>
  )
}

/** 单条消息：用户 = 灰气泡右挂 + 时间戳/复制（纯文本，主流一致）；助手 =
 *  平铺 Markdown 正文（Streamdown）+ 用量统计行。memo：chat store 每 delta 全量
 *  setState 换数组，但历史消息对象引用稳定 —— memo 后逐 token 的重解析只落在
 *  流式占位这一条上（那条由 Streamdown 块级 memo 兜底），历史消息零重渲染 */
export const MessageRow = memo(function MessageRow({ message, sessionId, onRewind, rewindDisabled }: {
  message: MessageLike
  sessionId?: string
  /** 从这里重新开始：仅用户消息消费；入口的资格（pi 条目锚点、旧数据合成 id）在本件判定 */
  onRewind?: (message: MessageLike) => void
  rewindDisabled?: boolean
}) {
  // 压缩折叠条（类型完备分支，常态走 TurnGroup 独立行快路）
  if (message.role === 'compaction') {
    return <CompactionBar message={message} />
  }
  if (message.role === 'user') {
    const segments = referenceTextSegments(message.content, message.references)
    const pictures = new Set(message.references?.items.flatMap(reference => reference.image?.attachmentId ?? []))
    const attachments = message.attachments?.filter(ref => !pictures.has(ref.id))
    const hasAttachments = (attachments?.length ?? 0) + (message.directories?.length ?? 0) > 0
    const hasEntities =
      message.command !== undefined || (message.skills !== undefined && message.skills.length > 0)
    // 旧数据的合成锚点（legacy:/legacy-pi:）不是真实 pi 条目，Host 定位不到；不给入口。
    const entryId = message.sources?.[0]?.id
    const rewindable = onRewind !== undefined && entryId !== undefined && message.referenceError === undefined &&
      !entryId.startsWith('legacy:') && !entryId.startsWith('legacy-pi:')
    return (
      <Message align="end" data-search-message={message.id}
        className={cn(hasAttachments && 'mt-3')}>
        <MessageContent>
          {hasAttachments && <AttachmentCards history items={[
            ...(attachments ?? []).map((ref) => ({ key: ref.id, name: ref.name, size: ref.size, ref, status: 'ready' as const })),
            ...(message.directories ?? []).map((directory) => ({ key: `directory:${directory.path}`, name: directory.name, size: 0, directory, status: 'ready' as const }))
          ]} />}
          {(segments.length > 0 || hasEntities) && <Bubble variant="muted" align="end">
            <BubbleContent data-search-body className="content-typography flex flex-wrap items-baseline gap-1.5">
              {message.command !== undefined && <EntityChip kind="command" name={message.command.name} />}
              {message.skills?.map((skill) => (
                <EntityChip key={skill.name} kind="skill" name={skill.name} />
              ))}
              <span className="min-w-0 whitespace-pre-wrap break-words">{segments.map((part, index) =>
                typeof part === 'string' ? <span key={index}>{part}</span> : <HistoryReference key={part.refId} reference={part}
                  allReferences={message.references?.items} sessionId={sessionId} entryId={entryId} />)}</span>
            </BubbleContent>
          </Bubble>}
          {message.referenceError !== undefined && <p role="status" className="text-xs text-muted-foreground">{message.referenceError}</p>}
          {message.referencePicturesOmitted && <p role="status" className="text-xs text-muted-foreground">本轮有请求未附引用配图，原图保留在引用中。</p>}
          <UserMessageFooter
            message={{ ...message, content: segments.map(part => typeof part === 'string' ? part : referencePlainText(part)).join('') }}
            {...(rewindable && { onRewind: () => onRewind(message) })}
            rewindDisabled={rewindDisabled}
          />
        </MessageContent>
      </Message>
    )
  }
  return (
    <Message align="start" data-search-message={message.id}>
      {/* 行距/左缘对齐 live 容器（gap-3、零缩进，2026-11-18 用户验收）：段内
          思考行/正文/统计行与平级工具行同一节奏 —— 此前 gap-1 px-0.5 让段内
          行距 4px（思考→正文视觉 13px vs 思考→工具行 22px）且整体右移 2px
          （图标与工具行错位，违背决定 18 平级零缩进的逐像素对齐） */}
      <MessageContent className="gap-3">
        {/* 思考流：流式占位且正文未开始 = 还在思考阶段（收起单行 + 末行摘要
            滚动，docs/模块/消息呈现.md）；交错思考（commentary）
            的精确信号属 content blocks 件，当前模型思考都先于正文 */}
        {message.thinking && (
          <Reasoning
            text={message.thinking}
            running={message.placeholder === true && message.content.length === 0}
          />
        )}
        {/* 正文 Markdown 渲染（路线空位 4 前半）：活跃占位（placeholder）传
            streaming，未闭合的代码围栏在流式中即按代码块渲染（remend 修复）。
            空 content 不挂载：纯思考段的空 md-body 是 0 高 flex 子项，仍吃
            两侧 gap 的死空白（行距统一 gap-3 后从隐性 4px 变显性 12px，
            2026-11-18 用户验收）；首个正文 delta 到达时自然挂载 */}
        {message.content !== '' && (
          <Markdown content={message.content} streaming={message.placeholder === true} />
        )}
        <UsageLine usage={message.usage} durationMs={message.durationMs} scope="process" />
      </MessageContent>
    </Message>
  )
})
