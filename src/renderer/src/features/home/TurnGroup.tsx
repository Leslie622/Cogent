/**
 * 回合分组与容器（ZCode 式两态呈现的装配层，见 docs/模块/消息呈现.md）：
 * store 的消息列表保持平铺（事件流逻辑不动），本件在渲染期按相邻关系分组 ——
 * 用户消息到下一用户消息 = 一个回合（run）。回合内两态：
 *   进行中：全部项（工具卡/中间正文/活跃占位）在同一平级列表按序直播（各行
 *   单行化，上方高度恒定），正文段 key 用回合内段序数（跨封段/跨终态稳定，
 *   见 docs/模块/消息呈现.md）+ 流内 WorkingLine；
 *   终态：过程收进 RunTrace 头条（用时 X 秒/已停止/出错了），末条有正文段 =
 *   终答常驻头条之下，用量聚合一行（过程各段的请求明细按显示偏好呈现）。
 * 无过程回合（单段纯文本）也恒挂头条（2026-11-11 修订，ZCode 对齐：
 * 慢本身是信号），只是过程体为空不可展开。
 * 切分/聚合全是纯函数；TurnGroup memo 按项引用比较 —— 流式 delta 只重渲染
 * 活动回合，历史回合零重渲染。
 */
import { useSearchStore } from '@/stores/search'

import { memo, useMemo, useRef, type ReactNode } from 'react'
import { cn } from 'cn'
import type { FileReference } from '@shared/files'
import { FileLinkContext } from '@/components/files/FileLink'
import { MessageScrollerItem } from '@/components/agent/message-scroller'
import { Reasoning } from '@/components/agent/reasoning'
import { RunTrace, WorkingLine } from '@/components/agent/run-trace'
import { ToolCard } from '@/components/agent/tool'
import { SubagentRow } from '@/components/agent/subagent/subagent-row'
import { SubagentLaunchCard, type BoundSubagentTool } from '@/components/agent/subagent/subagent-launch-card'
import { SubagentDeliveryHeader } from '@/components/agent/subagent/subagent-delivery-header'
import { HtmlRenderBlocks } from '@/components/agent/html-render/HtmlRenderBlocks'
import { SUBAGENT_TURN_SURFACE, resolveTurnSubagent } from '@/lib/subagents'
import type { ChatMessage, MessageUsage, RetryState, SubagentState, SubagentTurnOrigin, TurnOrigin } from '@/env.d'
import type { ApprovalItem, MessageItem, ToolItem } from '@/stores/chat'
import { MessageRow, UsageLine, type MessageLike } from './MessageRow'
import { ApprovalCard } from './panels/ApprovalCard'
import { CompactionBar, PrunedBar } from './CompactionBar'
import { OutputCards } from './files/OutputCards'
import { TurnChangesBar } from './files/TurnChangesBar'
import { useChatStore } from '@/stores/chat'

/** 回合（一问一答 + 其间全部过程项）；user 缺省 = 无提问头组（历史投影尾部
 *  前导的兜底组）。startedAt = 无 user 头组的墙钟起点（继承最近 user 的
 *  timestamp —— 不继承的话 turnDurationMs 无起点、头条只剩「用时」没秒数）。
 *  压缩折叠条是**回合内的过程行**：不截断回合、不自成组
 *  —— 一条用户消息恒一个「用时」头与一份总时长（bar 自成组曾被验收否决：
 *  一回合被多条 bar 切出多个工作头，形似多次独立工作） */
export interface ChatTurn {
  user?: ChatMessage
  items: MessageItem[]
  startedAt?: number
}

/** 渲染期分组：用户消息开新
 *  回合（user 存 turn.user 槽、不进 items），其后到下一用户消息前的项归本
 *  回合。压缩条分两形（判据 = bar 之后、下一 user 前是否还有工作项 ——
 *  轮间 bar 必然晚于上一轮收尾，时间比较分不出两形，只能向后看）：
 *  - **轮间自动压缩**（run 内 checkpoint / 恢复路 continue，之后还有轮次）
 *    → 行内过程条，按时间序插在过程流里（ProcessItem 的 compaction 分支）；
 *  - **回合外压缩**（手动「立即压缩」/ idle，之后直到下一 user 无工作项）
 *    → **独立成行**直接可见 —— 它不是该回合过程的一部分，塞进「用时」
 *    折叠体等于把用户的显式动作藏起来。
 */
export function groupTurns(items: MessageItem[]): ChatTurn[] {
  const turns: ChatTurn[] = []
  let current: ChatTurn | undefined
  // 最近一次 user 的 timestamp：无头兜底组的墙钟起点
  let lastUserAt: number | undefined
  const isWorkItem = (x: MessageItem): boolean =>
    x.type === 'tool' || x.type === 'approval' || (x.type === undefined && x.role !== 'compaction' && x.role !== 'user')
  const originOf = (x: MessageItem) => (x.type === 'tool' || x.type === undefined ? x.origin : undefined)
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.type === undefined && item.role === 'user') {
      lastUserAt = item.timestamp
      current = { user: item, items: [] }
      turns.push(current)
    } else if (item.type === undefined && item.role === 'compaction' && current !== undefined && current.items.length > 0) {
      // 向后看到下一个 user 或合成回合起点（origin）：还有工作项 = 轮间（行内）；没有 = 回合外（独立行）
      let hasWorkInTurn = false
      for (let j = i + 1; j < items.length; j++) {
        const next = items[j]
        if ((next.type === undefined && next.role === 'user') || originOf(next) !== undefined) break
        if (isWorkItem(next)) {
          hasWorkInTurn = true
          break
        }
      }
      if (!(item.compactionInRun ?? hasWorkInTurn)) {
        turns.push({ items: [item] })
        continue
      }
      current.items.push(item)
    } else if (originOf(item) !== undefined && !(current?.user?.hidden === true && current.items.length === 0)) {
      // 历史回放没有隐藏 user 边界条目（session.messages 不落它们）：合成回合靠首项携带的 origin 另起一回合，
      // 避免与上一回合的回答并在一起；起点时间取当前项时刻，不借用上一轮用户的旧时间戳
      current = {
        items: [item],
        startedAt: item.type === 'tool' ? item.startedAt : item.type === undefined ? item.timestamp : undefined
      }
      turns.push(current)
    } else {
      if (current === undefined) {
        current = { items: [], startedAt: lastUserAt }
        turns.push(current)
      }
      current.items.push(item)
    }
  }
  return turns
}

/** 回合相位：live覆盖当前运行，stopped/failed来自所属用户回合的已知终态。 */
export type TurnPhase = 'live' | 'done' | 'stopped' | 'failed'

/**
 * 过程 vs 终答切分（仅终态相位使用 —— live 全项平铺，见 live 分支）：
 * 末条有正文的段 = 终答；answer 剥 thinking（归过程伪段）与 usage/durationMs
 * （回合聚合行与头条已表达，不双记）；answerOriginal 保留原文给**无过程直出
 * 分支** —— 该分支没有聚合行，自带用量/耗时不能丢。终答之后若还有工具项
 * （模型末轮只调工具没收尾的边角）留在过程体，顺序小让步。
 */
function splitTurn(
  items: MessageItem[]
): { process: MessageItem[]; answer?: ChatMessage; answerOriginal?: ChatMessage } {
  let answerRaw: ChatMessage | undefined
  let answerIndex = -1
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    // 压缩条有 content（摘要）但不是回答 —— 行内条进过程流
    if (item.type === undefined && item.role !== 'compaction' && item.content !== '') {
      answerRaw = item
      answerIndex = i
      break
    }
  }
  if (answerRaw === undefined) return { process: items }
  const process = items.filter((_, i) => i !== answerIndex)
  if (answerRaw.thinking !== undefined) {
    process.push({
      ...answerRaw,
      id: `${answerRaw.id}-thinking`,
      content: '',
      usage: undefined
      // durationMs 保留：思考行的「持续了 Xs」尾标数据源
    })
  }
  return {
    process,
    answer: { ...answerRaw, thinking: undefined, usage: undefined, durationMs: undefined },
    answerOriginal: answerRaw
  }
}

/**
 * 回合墙钟时长：提问 timestamp → 回合收尾时刻。
 * 段 timestamp 是**请求开口径**（与历史回查对齐、重启不漂移），
 * 不再天然包含末段自身的模型耗时 —— 收尾 = 末段 timestamp + 该段
 * durationMs（无 durationMs 的旧数据退化为开口径）；末条是纯工具段时取
 * 工具卡 endedAt（执行收尾打点）。各段 durationMs 求和不含工具执行与
 * 轮间隙，会虚低，不用。无 user 头组（压缩条截断的续组）用继承的
 * startedAt 起点 —— 墙钟口径不变："用户等了多久"
 */
function turnDurationMs(turn: ChatTurn): number | undefined {
  const start = turn.user?.timestamp ?? turn.startedAt
  if (start === undefined) return undefined
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i]
    if (item.type === 'tool') {
      if (item.endedAt !== undefined) return Math.max(item.endedAt - start, 0)
      continue
    }
    if (item.type === undefined) {
      // 压缩条跳过：run 后压缩的 bar 时间戳晚于末段（含摘要调用耗时），
      // 计入会把「用时」撑到下一个 run 的边界 —— 压缩是记账不是工作
      if (item.role === 'compaction') continue
      return Math.max(item.timestamp + (item.durationMs ?? 0) - start, 0)
    }
  }
  return undefined
}

/**
 * 回合用量聚合：各段求和（工具卡行无 usage 跳过）；成本只在全部段
 * 端点实报时才标实报（任一估价 → 聚合也估价 ≈）
 */
function sumUsage(items: MessageItem[]): MessageUsage | undefined {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let totalTokens = 0
  let reasoning = 0
  let totalCost: number | undefined
  let allFromProvider = true
  let any = false
  // 子会话用量单列的一笔（MessageUsage.subagents）：父自己的口径不变，回合合计里另加
  let subagents: MessageUsage['subagents']
  for (const item of items) {
    if (item.type !== undefined) continue
    const u = item.usage
    if (u === undefined) continue
    any = true
    input += u.input
    output += u.output
    cacheRead += u.cacheRead
    cacheWrite += u.cacheWrite
    totalTokens += u.totalTokens
    reasoning += u.reasoning ?? 0
    if (u.totalCost !== undefined) {
      totalCost = (totalCost ?? 0) + u.totalCost
      allFromProvider = allFromProvider && u.totalCostFromProvider !== false
    }
    if (u.subagents !== undefined) {
      const current = subagents
      subagents = current === undefined ? { ...u.subagents } : {
        calls: current.calls + u.subagents.calls,
        input: current.input + u.subagents.input,
        output: current.output + u.subagents.output,
        cacheRead: current.cacheRead + u.subagents.cacheRead,
        cacheWrite: current.cacheWrite + u.subagents.cacheWrite,
        totalTokens: current.totalTokens + u.subagents.totalTokens,
        ...((current.totalCost !== undefined || u.subagents.totalCost !== undefined) && { totalCost: (current.totalCost ?? 0) + (u.subagents.totalCost ?? 0) }),
        ...(current.totalCostFromProvider === true && u.subagents.totalCostFromProvider === true && { totalCostFromProvider: true })
      }
    }
  }
  if (!any) return undefined
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    reasoning,
    totalCost,
    totalCostFromProvider: totalCost === undefined ? undefined : allFromProvider,
    ...(subagents !== undefined && { subagents })
  }
}

/**
 * 回合接口时长聚合（2026-11-11 修订）：各段 durationMs 求和（工具卡行无此
 * 字段跳过；undefined 段不计 —— 与头条墙钟双口径并存，见终态分支注释）
 */
function sumDurationMs(items: MessageItem[]): number | undefined {
  let total: number | undefined
  for (const item of items) {
    if (item.type !== undefined) continue
    if (item.durationMs !== undefined) total = total === undefined ? item.durationMs : total + item.durationMs
  }
  return total
}

/**
 * 回合工具时长聚合：各工具 [startedAt, endedAt] 区间求**并集**而非简单相加 ——
 * pi 并行执行同批工具（实测 3 个 glob 同毫秒启动），逐个求和会按 CPU 时间口径
 * 重复计墙钟（1.58s 之和 vs 0.55s 实占），与「用时」墙钟对不上账。并集后
 * 模型 + 工具 ≈ 墙钟（残差 = 引擎开销，毫秒级）。缺打点的工具（blocked /
 * 旧转录 / 流式期事件项）自然跳过；无任何打点返回 undefined（不显示工具项）
 */
function sumToolMs(items: MessageItem[]): number | undefined {
  const spans: Array<[number, number]> = []
  for (const item of items) {
    if (item.type !== 'tool') continue
    const { startedAt, endedAt } = item
    // 零/负跨度 = 数据异常（终点先于起点），丢弃而非负进总量
    if (startedAt === undefined || endedAt === undefined || endedAt <= startedAt) continue
    spans.push([startedAt, endedAt])
  }
  if (spans.length === 0) return undefined
  spans.sort((a, b) => a[0] - b[0])
  let total = 0
  let cursor = spans[0][0] // 已合并区间的右端
  for (const [start, end] of spans) {
    if (end <= cursor) continue // 完全落在已合并区间内（并行工具）
    total += end - Math.max(start, cursor)
    cursor = end
  }
  return total
}

function isBoundSubagentCall(item: MessageItem): item is BoundSubagentTool {
  return item.type === 'tool' && (item.name === 'subagent' || item.name === 'skill') && item.subagent !== undefined
}

function turnOrigin(turn: ChatTurn): TurnOrigin | undefined {
  if (turn.user?.origin !== undefined) return turn.user.origin
  for (const item of turn.items) {
    if ((item.type === 'tool' || item.type === undefined) && item.origin !== undefined) {
      return item.origin
    }
  }
  return undefined
}

/** 过程项渲染：工具卡 / 审批卡 / 纯思考段（终答思考剥出的伪段）/ 中间正文段
 *  （后者带自己的用量小字 —— 展开过程的逐段透明度） */
const ProcessItem = memo(function ProcessItem({ item, approval, sessionId }: { item: MessageItem; approval?: ApprovalItem['status']; sessionId?: string }) {
  if (item.type === 'tool') {
    // subagent 调用是一行（子智能体图标 + 类型 + 任务概要），状态跟随子会话；技能 fork（声明
    // context: fork 的技能经 skill 工具在子会话里执行）同一行。其余四个委派工具是通用单行卡
    //（文档给出「其余四个工具是通用单行卡」）
    if (isBoundSubagentCall(item)) {
      return <SubagentRow record={item.subagent} sessionId={sessionId} />
    }
    return (
      <ToolCard
        name={item.name}
        summary={item.summary}
        status={item.status}
        result={item.resultSummary}
        mcpResult={item.mcpResult}
        webResult={item.webResult}
        progress={item.progress}
        diff={item.diff}
        approval={approval}
      />
    )
  }
  if (item.type === 'approval') {
    return <ApprovalCard item={item} />
  }
  // 裁剪副行：折叠条同区的一行「已裁剪 N 处工具输出」
  if (item.type === 'pruned') {
    return <PrunedBar item={item} />
  }
  // 压缩条：回合内的过程行 —— 与工具卡同区，按时间序
  // 原位插在压缩发生的位置；折叠体收起时随过程一起藏（留痕在，展开可见）
  if (item.role === 'compaction') {
    return <CompactionBar message={item} />
  }
  if (item.content === '' && item.thinking !== undefined) {
    return <Reasoning text={item.thinking} running={false} durationMs={item.durationMs} />
  }
  return <MessageRow message={item} />
})

const EMPTY_SUBAGENTS: SubagentState[] = []

/** 合成回合（「子智能体对话块」）外层浅底容器：-mx-4 px-4 py-3.5 外扩涂色、保持文本列与普通回合左右平级对齐 */
function SubagentTurnShell({ origin, sessionId, children }: { origin: SubagentTurnOrigin; sessionId?: string; children: ReactNode }) {
  const subagents = useChatStore((s) => (sessionId === undefined ? EMPTY_SUBAGENTS : s.bySession[sessionId]?.subagents ?? EMPTY_SUBAGENTS))
  const { color } = resolveTurnSubagent(origin, subagents)
  return (
    <div
      data-subagent-turn
      data-subagent-color={color}
      className={cn('-mx-4 flex min-w-0 flex-col gap-3 rounded-xl px-4 py-3.5', SUBAGENT_TURN_SURFACE[color])}
    >
      {children}
    </div>
  )
}

function TurnGroupBody({ turn, phase, stopping = false, retry, sessionId, error, onRewind, rewindDisabled }: {
  turn: ChatTurn
  phase: TurnPhase
  stopping?: boolean
  retry?: RetryState
  sessionId?: string
  error?: string | null
  /** 对话回退入口：主页活动会话传，子会话过程页不传 */
  onRewind?: (message: MessageLike) => void
  rewindDisabled?: boolean
}) {
  const revealKey = useSearchStore((state) => state.target !== null && turn.items.some((item) =>
    item.type === undefined && item.sources?.some((source) => source.id === state.target!.hit.anchor.sourceId)) ? state.target.serial : undefined)
  // 原始裁决继续留在会话桶；只合并有调用 ID 且工具仍在本回合的痕迹，按工具实例绑定
  // （优先配对审批痕迹之后的最近同名 callId 工具卡，防同回合复用 ID 时双卡串标）。
  const { approvals, items, split } = useMemo(() => {
    const matched = new Set<ApprovalItem>()
    const approvalByTool = new WeakMap<ToolItem, ApprovalItem['status']>()
    for (let i = 0; i < turn.items.length; i++) {
      const item = turn.items[i]
      if (item.type !== 'approval' || item.callId === undefined) continue
      let target: ToolItem | undefined
      for (let j = i + 1; j < turn.items.length; j++) {
        const candidate = turn.items[j]
        if (candidate.type === 'tool' && candidate.id === item.callId && !approvalByTool.has(candidate)) {
          target = candidate
          break
        }
      }
      if (target === undefined) {
        for (let j = turn.items.length - 1; j >= 0; j--) {
          const candidate = turn.items[j]
          if (candidate.type === 'tool' && candidate.id === item.callId) {
            target = candidate
            break
          }
        }
      }
      if (target !== undefined) {
        approvalByTool.set(target, item.status)
        matched.add(item)
      }
    }
    const filtered = turn.items.filter((item) => item.type !== 'approval' || !matched.has(item))
    return { approvals: approvalByTool, items: filtered, split: splitTurn(filtered) }
  }, [turn.items])
  // 段身份（渲染 key）：assistant 正文段用回合内段序数 —— live 占位的 id 是
  // renderer 自造 uuid，终态被权威快照整段替换后对不上；序数在两条来源间天然
  // 对齐（占位只在收到 delta 时建 = 段化只在有正文/思考时落段，flatten.ts）。
  // 封段只翻 placeholder、终态换 id，序数都不变：正文段跨封段零重挂，终答行
  // 跨终态保留旧 DOM（尾部渐显得以自然收完，见 turn-terminal 回归）。工具/审批/
  // 裁剪/压缩条同回合内若复用 id 则追加序号防 React key 撞车。
  // 须置于提前返回分支之前（独立压缩条分支也消费 keyOf 与 approvalOf）。
  const keyOf = new WeakMap<MessageItem, string>()
  const seenIds = new Map<string, number>()
  let segmentSeq = 0
  const itemKeys = items.map((item) => {
    let key: string
    if (item.type === undefined && item.role === 'assistant') {
      key = `seg-${segmentSeq++}`
    } else {
      const count = seenIds.get(item.id) ?? 0
      seenIds.set(item.id, count + 1)
      key = count === 0 ? item.id : `${item.id}#${count}`
    }
    keyOf.set(item, key)
    return key
  })
  const tailKey = `seg-${segmentSeq - 1}`
  const approvalOf = (item: MessageItem): ApprovalItem['status'] | undefined =>
    item.type === 'tool' ? approvals.get(item) : undefined
  // 可视化块由 html_render 的成功结果派生（写入转录后才带引用），按调用顺序排列、排在最终答复之前。
  // 常驻外层、不进过程折叠，挂在回合的列里（下面每个分支都是）：直播到终态它是同一个实例，页面不重载。
  // 直播态末尾正在流式的那段正文排在块之后 —— 与终态「块在终答之前」同一个次序，换相时块和它都不动
  const renders = items.filter((item): item is ToolItem => item.type === 'tool' && item.htmlRender !== undefined)
  const renderBlocks = renders.length > 0 && <HtmlRenderBlocks key="html-renders" items={renders} sessionId={sessionId} />
  const streamingTail = items.at(-1)
  const tail = streamingTail !== undefined && streamingTail.type === undefined && streamingTail.role === 'assistant' ? streamingTail : undefined
  // 合成回合的边界条目（子会话座的宿主消息，hidden）不出用户泡，由 SubagentDeliveryHeader
  // 呈现后台交付摘要头并支持点击跳转过程页
  const visibleUser = turn.user !== undefined && turn.user.hidden !== true ? turn.user : undefined
  const origin = visibleUser === undefined ? turnOrigin(turn) : undefined
  // 回合外压缩条独立行（手动「立即压缩」/idle，groupTurns 按「bar 之后
  // 无工作项」判出）：不套「用时」头条/统计行 —— 那是一个 run 的语义，
  // 压缩不是 run，且它是用户的显式动作、要直接可见。组内可带 L1 prune
  // 副行（completed 手术一起插入）；其余项走 ProcessItem 兜底（无 user
  // 兜底组以 bar 开头的旧转录边角）
  const first = items.at(0)
  if (turn.user === undefined && first !== undefined && first.type === undefined && first.role === 'compaction') {
    return (
      <div className="flex flex-col gap-2">
        {items.map((item) => (
          <MessageScrollerItem key={keyOf.get(item) ?? item.id} messageId={item.id}>
            {item.type === undefined && item.role === 'compaction' ? (
              <CompactionBar message={item} />
            ) : (
              <ProcessItem item={item} approval={approvalOf(item)} sessionId={sessionId} />
            )}
          </MessageScrollerItem>
        ))}
        {renderBlocks}
      </div>
    )
  }
  // 零内容组的 done 相位不渲染过程件（截断的副产物：压缩条把回合拆成
  // [user|空组] + [续组]，空组只剩用户泡 ——"纯文本恒挂头条"落在它头上
  // 就是凭空的「用时」空壳，验收实测双头条）。live 例外：乐观消息刚上屏
  // 的工作中行还得有；stopped/failed 不走此路 —— 零产出的中止/失败头条
  // 是有效信息，保留
  if (items.length === 0 && phase === 'done') {
    return visibleUser !== undefined ? (
      <><MessageScrollerItem messageId={visibleUser.id}>
        <MessageRow message={visibleUser} sessionId={sessionId} onRewind={onRewind} rewindDisabled={rewindDisabled} />
      </MessageScrollerItem><OutputCards /><TurnChangesBar /></>
    ) : null
  }
  const buildHeaderSlot = () =>
    visibleUser !== undefined ? (
      <MessageScrollerItem messageId={visibleUser.id}>
        <MessageRow message={visibleUser} sessionId={sessionId} onRewind={onRewind} rewindDisabled={rewindDisabled} />
      </MessageScrollerItem>
    ) : origin?.kind === 'subagent' ? (
      <SubagentDeliveryHeader origin={origin} sessionId={sessionId} />
    ) : origin?.kind === 'shell' ? (
      <div data-shell-turn className="text-xs text-muted-foreground">
        后台 Shell 作业通知{origin.summary ? ` · ${origin.summary}` : ''}
      </div>
    ) : null

  const wrapTurn = (content: ReactNode) =>
    origin?.kind === 'subagent' ? (
      <SubagentTurnShell origin={origin} sessionId={sessionId}>{content}</SubagentTurnShell>
    ) : content

  // 直播态的列：过程项 → 可视化块 → 正在流式的末段正文。三者放进同一个数组按 key 对位：末段后来
  // 又跟了工具、挪回过程时，或换相到终态（块在终答之前）时，它们的 DOM 都不重挂
  const liveColumn: ReactNode[] = [
    ...items.map((item, index) => (item === tail ? null : (
      <MessageScrollerItem key={itemKeys[index]} messageId={item.id}>
        {item.type === undefined && item.role === 'assistant' ? (
          <MessageRow message={item} />
        ) : (
          <ProcessItem item={item} approval={approvalOf(item)} sessionId={sessionId} />
        )}
      </MessageScrollerItem>
    ))),
    renderBlocks,
    tail !== undefined && (
      <MessageScrollerItem key={itemKeys[items.length - 1]} messageId={tail.id}>
        <MessageRow message={tail} />
      </MessageScrollerItem>
    )
  ]
  if (phase === 'live') {
    return wrapTurn(
      <>
        {/* 保持 Slot 1 与终态分支对齐：普通回合是用户泡，合成回合是交付通知头，不改变后续段容器位置 */}
        {buildHeaderSlot()}
        {items.length > 0 && (
          <div className="flex min-w-0 flex-col gap-3">{liveColumn}</div>
        )}
        <OutputCards />
        <TurnChangesBar />
        <div data-slot="live-working-line-source">
          <WorkingLine startTs={turn.user?.timestamp ?? turn.startedAt ?? Date.now()} stopping={stopping} retry={retry} />
        </div>
      </>
    )
  }
  const { process, answer, answerOriginal } = split
  const launchedCalls: BoundSubagentTool[] = []
  const traceProcess: MessageItem[] = []
  for (const item of process) {
    if (isBoundSubagentCall(item)) {
      launchedCalls.push(item)
    } else {
      traceProcess.push(item)
    }
  }
  if (phase === 'done' && traceProcess.length === 0 && launchedCalls.length === 0) {
    // 无过程回合（2026-11-11 修订）：纯文本也恒挂「用时」头条（ZCode
    // 实测对齐：无思考无工具的问候也显示耗时 —— 慢本身是信号，
    // 原"直出不挂条"让用户看着计时器数到 5s 后整行消失）；空过程体在
    // RunTrace 内退化为不可展开单行。统计行渲染**原文**（自带 usage/接口
    // 时长 —— 此分支没有聚合行，剥过的副本会丢统计，首验即栽过）
    return wrapTurn(
      <>
        {buildHeaderSlot()}
        {/* 与 live 同一个平级容器 + 段 key 对齐 = 终答行跨终态保留旧 DOM；
            RunTrace 显式 key：容器子级在 live 是段/工具 key 数组，隐式位置
            匹配会有歧义 */}
        <div className="flex min-w-0 flex-col gap-3">
          <RunTrace key="trace" phase="done" durationMs={turnDurationMs(turn)} />
          {renderBlocks}
          {answer !== undefined && (
            <MessageScrollerItem key={tailKey} messageId={answer.id}>
              <MessageRow message={answer} />
            </MessageScrollerItem>
          )}
        </div>
        <OutputCards />
        <TurnChangesBar />
        <UsageLine usage={answerOriginal?.usage} durationMs={answerOriginal?.durationMs} />
      </>
    )
  }
  // 终态：常规过程收进头条折叠体，本轮启动的子智能体常驻外层摘要卡，终答常驻，用量聚合一行
  return wrapTurn(
    <>
      {buildHeaderSlot()}
      <div className="flex min-w-0 flex-col gap-3">
        {/* 折叠体条目**不套** MessageScrollerItem：见下方说明，保持纯 div 避免收起卡顿 */}
        <RunTrace key="trace" phase={phase} durationMs={turnDurationMs(turn)} revealKey={revealKey} error={phase === 'failed' ? error : undefined}>
          {traceProcess.length > 0
            ? traceProcess.map((item) => (
                <ProcessItem key={keyOf.get(item) ?? item.id} item={item} approval={approvalOf(item)} sessionId={sessionId} />
              ))
            : undefined}
        </RunTrace>
        {launchedCalls.length > 0 && (
          <SubagentLaunchCard key="subagent-launch-card" calls={launchedCalls} sessionId={sessionId} />
        )}
        {renderBlocks}
        {answer !== undefined && (
          <MessageScrollerItem key={tailKey} messageId={answer.id}>
            <MessageRow message={answer} />
          </MessageScrollerItem>
        )}
      </div>
      <OutputCards />
      <TurnChangesBar />
      <UsageLine
        usage={sumUsage(turn.items)}
        durationMs={sumDurationMs(turn.items)}
        toolMs={sumToolMs(turn.items)}
      />
    </>
  )
}

/** 比较按项引用：groupTurns 每次渲染重建数组/回合对象，但历史回合的项引用
 *  稳定 —— 流式 delta 只让活动回合比较失败重渲染，历史回合全部短路 */
function TurnGroupImpl(props: {
  turn: ChatTurn
  phase: TurnPhase
  stopping?: boolean
  retry?: RetryState
  sessionId?: string
  error?: string | null
  onRewind?: (message: MessageLike) => void
  rewindDisabled?: boolean
}) {
  const stableItemsRef = useRef(props.turn.items)
  if (
    stableItemsRef.current.length !== props.turn.items.length ||
    props.turn.items.some((item, index) => item !== stableItemsRef.current[index])
  ) {
    stableItemsRef.current = props.turn.items
  }
  const stableItems = stableItemsRef.current
  const stableTurn = useMemo(
    () => ({ ...props.turn, items: stableItems }),
    [props.turn.user, props.turn.startedAt, stableItems]
  )
  const source = stableItems.find((item): item is ChatMessage => item.type === undefined && item.turnId !== undefined)
  const turnId = props.turn.user?.turnId ?? source?.turnId
  const outputs = useChatStore((state) => props.sessionId === undefined || turnId === undefined ? undefined : state.bySession[props.sessionId]?.outputs[turnId])
  const outputRefs = useMemo(() => (outputs?.active ?? []).map(item => ({ path: item.sourcePath, turnId })), [outputs?.active, turnId])
  const candidates = [...stableItems.flatMap(item => item.type === 'tool' ? item.fileRefs ?? [] : []), ...outputRefs]
  const stable = useRef<FileReference[]>([])
  if (stable.current.length !== candidates.length || candidates.some((item, index) => item !== stable.current[index])) stable.current = candidates
  const refs = stable.current
  const scope = useMemo(() => props.sessionId === undefined ? null : { sessionId: props.sessionId, turnId, refs }, [props.sessionId, turnId, refs])
  return <FileLinkContext.Provider value={scope}><TurnGroupBody {...props} turn={stableTurn} /></FileLinkContext.Provider>
}

export const TurnGroup = memo(
  TurnGroupImpl,
  (prev, next) =>
    prev.phase === next.phase &&
    prev.sessionId === next.sessionId &&
    prev.stopping === next.stopping &&
    prev.retry === next.retry &&
    prev.error === next.error &&
    prev.onRewind === next.onRewind &&
    prev.rewindDisabled === next.rewindDisabled &&
    prev.turn.user === next.turn.user &&
    prev.turn.items.length === next.turn.items.length &&
    prev.turn.items.every((item, i) => item === next.turn.items[i])
)
