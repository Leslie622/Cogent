/**
 * chat store 的纯函数层（2026-11-17 会话状态重构 P2 自 chat.ts 拆出）：
 * 段化消息 → 消息流元素的展平、run 终态整段替换与并回手术、发起调用的子会话实时绑定、
 * 工具事件与输入气泡的列表手术（主会话事件路径与子会话过程直播共用同一份）。全部无副作用，
 * 单测直测（flatten.test.ts）；事件层（events.ts）、子会话直播（subagent-stream.ts）与
 * 历史加载（store.ts selectSession）共用。
 */
import type { ChatMessage, EngineEvent, SubagentCallRecord, SubagentState } from '@/env.d'
import type { ApprovalItem, MessageItem, PrunedItem, ToolItem } from './types'

/**
 * 段化消息 → 消息流元素展平（终态替换与历史加载共用）：
 * 每段先落它的工具卡（toolCalls 按序），再落消息本体；纯工具段（无正文无思考）
 * 不落消息本体 —— 只留卡，避免空消息占行。
 * 2026-11-12 导出：单测直测（同上）。
 */
export function flattenSegments(segments: ChatMessage[]): MessageItem[] {
  const items: MessageItem[] = []
  const seen = new Set<string>()
  for (const segment of segments) {
    if (seen.has(segment.id)) continue
    seen.add(segment.id)
    // 合成回合的来源标注只留在本回合首项上：有工具卡就让首卡带走（避免纯工具段丢边界，也防止同段后续项重复拆回合）
    let pendingOrigin = segment.origin
    for (const call of segment.toolCalls ?? []) {
      const origin = pendingOrigin
      pendingOrigin = undefined
      items.push({
        id: call.callId,
        type: 'tool',
        name: call.name,
        toolKind: call.kind,
        summary: call.summary,
        status: call.status,
        resultSummary: call.resultSummary,
        ...(call.mcpResult !== undefined && { mcpResult: call.mcpResult }),
        ...(call.htmlRender !== undefined && { htmlRender: call.htmlRender }),
        diff: call.diff,
        fileRefs: call.fileRefs,
        startedAt: call.startedAt,
        endedAt: call.endedAt,
        ...(call.subagent !== undefined && { subagent: call.subagent }),
        ...(origin !== undefined && { origin })
      })
    }
    if (segment.content !== '' || segment.thinking !== undefined || (segment.attachments?.length ?? 0) > 0 || (segment.directories?.length ?? 0) > 0) {
      const message: ChatMessage = { ...segment, toolCalls: undefined }
      if (pendingOrigin === undefined) delete message.origin
      items.push(message)
    }
  }
  return items
}

/**
 * 发起调用的实时绑定（子会话座；subagents.updated 快照与历史加载共用）：前台调用
 * （技能 fork、前台的 subagent）要等子会话结束工具调用才返回，绑定记录随结果才到
 * （tool.completed 的 subagent、转录里的 ToolCallRecord.subagent）。这期间行按目录里的
 * parentCallId 先绑到子会话 —— 运行中就显示成子智能体行，状态跟随子会话。
 * 判据是「行还没绑 + 发起调用 id 命中」，不看行的 status：快照里的 ToolCallRecord 没有
 * running 一档，运行中的调用在历史水合时与已返回的同形。已绑的不动，结果里的记录是同一份事实。
 * 没有行要改时原样返回同一个数组（快照到达不换 messages 的引用）。
 */
export function bindCallRows(list: MessageItem[], subagents: readonly SubagentState[]): MessageItem[] {
  const byCall = new Map<string, SubagentCallRecord>()
  for (const subagent of subagents) {
    if (subagent.parentCallId !== undefined) byCall.set(subagent.parentCallId, { childSessionId: subagent.id, name: subagent.name, type: subagent.type })
  }
  if (byCall.size === 0) return list
  let bound: MessageItem[] | undefined
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (item.type !== 'tool' || item.subagent !== undefined || (item.name !== 'subagent' && item.name !== 'skill')) continue
    const record = byCall.get(item.id)
    if (record === undefined) continue
    bound ??= [...list]
    bound[i] = { ...item, subagent: record }
  }
  return bound ?? list
}

/**
 * 终态替换并回：审批痕迹行锚回各自工具卡之前（run.completed 内联逻辑提出，
 * 2026-11-12，行为不变 —— 单测直测）。kept = 替换区里要保留的痕迹行；
 * 新事件按 callId 精确关联，旧事件沿用名称与摘要锚位；配不上时退尾部保留。
 */
export function flatWithApprovals(flat: MessageItem[], kept: ApprovalItem[]): MessageItem[] {
  if (kept.length === 0) return flat
  const anchored = [...flat]
  for (const trace of kept) {
    const at = anchored.findIndex(
      (item) => item.type === 'tool' && (trace.callId !== undefined
        ? item.id === trace.callId
        : item.name === trace.toolName && item.summary === trace.summary)
    )
    anchored.splice(at >= 0 ? at : anchored.length, 0, trace)
  }
  return anchored
}

/** 并回行的时间序键：工具卡用执行终点（endedAt ?? startedAt），审批痕迹行无
 *  时间戳（undefined = 比较跳过、位置退化），其余用 timestamp */
function itemTime(item: MessageItem): number | undefined {
  if (item.type === 'tool') return item.endedAt ?? item.startedAt
  if (item.type === 'approval') return undefined
  return item.timestamp
}

/**
 * 终态替换并回：压缩条/裁剪副行按时间序并回替换区（压缩发生在 run
 * 边界/轮间，completed/pruned 事件插进替换区，run.completed 整段替换不得吞掉；
 * run.completed 内联逻辑提出，2026-11-12，行为不变 —— 单测直测）。
 */
export function flatWithCompaction(flat: MessageItem[], kept: Array<ChatMessage | PrunedItem>): MessageItem[] {
  if (kept.length === 0) return flat
  const merged = [...flat]
  for (const extra of kept) {
    let at = -1
    for (let i = 0; i < merged.length; i++) {
      const t = itemTime(merged[i])
      if (t !== undefined && t > extra.timestamp) {
        at = i
        break
      }
    }
    merged.splice(at >= 0 ? at : merged.length, 0, extra)
  }
  return merged
}

/**
 * run 终态整段替换（run.completed / run.failed(messages) 共用）：
 * 定位本次 run 的边界（列表里最后一条用户消息），其后的流式占位/封段/工具卡
 * 全部换成引擎分段终态 —— 审批痕迹行锚回各自工具卡之前（用户裁决痕迹，
 * 转录里无对应物），压缩条/裁剪副行按时间序并回（不是 run 的产物，
 * 替换不得吞掉；审批锚回在其后组合，卡匹配不受影响）。
 */
export function replaceRunTerminal(list: MessageItem[], segments: ChatMessage[]): MessageItem[] {
  let lastUser = -1
  for (let i = list.length - 1; i >= 0; i--) {
    // 先落局部再判别：元素访问（list[i]）不参与窄化，点号链才行
    const item = list[i]
    if (item.type === undefined && item.role === 'user') {
      lastUser = i
      break
    }
  }
  const keptApprovals: ApprovalItem[] =
    lastUser >= 0 ? list.slice(lastUser + 1).filter((m): m is ApprovalItem => m.type === 'approval') : []
  const keptCompaction = (
    lastUser >= 0
      ? list.slice(lastUser + 1).filter((m) => m.type === 'pruned' || (m.type === undefined && m.role === 'compaction'))
      : []
  ) as Array<ChatMessage | PrunedItem> // 谓词保证形状，联合收窄用断言（filter 不做类型谓词）
  const mergedOrigin = segments[0]?.origin
  const head = lastUser >= 0
    ? list.slice(0, lastUser + 1).map((item, idx) =>
        idx === lastUser && item.type === undefined && item.hidden === true && mergedOrigin !== undefined
          ? { ...item, origin: mergedOrigin }
          : item
      )
    : []
  return lastUser >= 0
    ? [
        ...head,
        ...flatWithApprovals(flatWithCompaction(flattenSegments(segments), keptCompaction), keptApprovals)
      ]
    : list
}

// ———— 工具事件与输入的列表手术（events.ts 的主会话路径与 subagent-stream.ts 共用同一份）————

/** tool.started 的载荷去掉 sessionId：主会话事件与子会话直播同形 */
export type ToolStartedParams = Omit<Extract<EngineEvent, { method: 'tool.started' }>['params'], 'sessionId'>

/** tool.completed 的载荷去掉 sessionId：主会话事件与子会话直播同形 */
export type ToolCompletedParams = Omit<Extract<EngineEvent, { method: 'tool.completed' }>['params'], 'sessionId'>

/**
 * 封段接力：尾部是活跃占位就翻 placeholder 定格在本位——id 不变（id 换名 = 渲染 key 变 =
 * 正文行重挂，见计划/正文衔接连续性修复）；后续轮次的 delta 会另起占位，文字与工具卡交错不失真
 */
function sealTrailingPlaceholder(list: MessageItem[]): MessageItem[] {
  const last = list.at(-1)
  return last !== undefined && last.type === undefined && last.role === 'assistant' && last.placeholder
    ? [...list.slice(0, -1), { ...last, placeholder: false }]
    : list
}

/** tool.started：封段之后落一张运行中的工具卡 */
export function appendToolStart(list: MessageItem[], { callId, name, kind, summary }: ToolStartedParams): MessageItem[] {
  const item: ToolItem = { id: callId, type: 'tool', name, toolKind: kind, summary: summary ?? `${name}()`, status: 'running' }
  return [...sealTrailingPlaceholder(list), item]
}

/** 一条输入进了对话（子会话直播的 input.delivered）：封段之后追加用户气泡——它开一个新回合 */
export function appendInput(list: MessageItem[], input: ChatMessage): MessageItem[] {
  return [...sealTrailingPlaceholder(list), input]
}

/** tool.completed：按 callId 把卡落成终态（结果摘要、diff、文件引用、MCP 富内容、嵌套子会话的绑定、可视化引用），流式尾部让位给结果 */
export function completeTool(list: MessageItem[], params: ToolCompletedParams): MessageItem[] {
  const { callId, isError, summary, diff, fileRefs, mcpResult, subagent, htmlRender } = params
  // 带注解的中间变量锚定字面量联合：spread 字面量的属性会被 TS 展宽成 string
  const status: ToolItem['status'] = isError ? 'error' : 'ok'
  return list.map((m): MessageItem =>
    m.type === 'tool' && m.id === callId
      ? { ...m, status, resultSummary: summary, diff, fileRefs, progress: undefined, ...(mcpResult !== undefined && { mcpResult }), ...(subagent !== undefined && { subagent }), ...(htmlRender !== undefined && { htmlRender }) }
      : m
  )
}

/** tool.progress：长时工具的流式尾部快照（整段替换非增量），只更新还在跑的卡 */
export function progressTool(list: MessageItem[], callId: string, text: string): MessageItem[] {
  return list.map((m): MessageItem =>
    m.type === 'tool' && m.id === callId && m.status === 'running' ? { ...m, progress: text } : m
  )
}

/**
 * 子会话直播的终态替换（subagents.stream 的 run.completed / run.failed）：转录是整份权威投影，
 * 整段换掉直播项。本次运行的输入气泡保留直播 id（`<runId>:<序号>`）——回合的 key 与终态归属
 * 都挂在用户消息的 id 上，换成转录 id 等于收尾那一刻整回合重挂。对位按正文：直播气泡与转录里的
 * 用户消息出自同一段文本（宿主两处同一个 userMessageText），按先后顺序各找各的；哪一条对不上
 * 就整体不改 id——宁可换一次 key，也不猜
 */
export function replaceSubagentTranscript(list: MessageItem[], segments: ChatMessage[], runId: string): MessageItem[] {
  const flat = flattenSegments(segments)
  const isUser = (item: MessageItem): item is ChatMessage => item.type === undefined && item.role === 'user'
  const firstLive = list.findIndex((item) => isUser(item) && item.id.startsWith(`${runId}:`))
  if (firstLive < 0) return flat
  const liveInputs = list.slice(firstLive).filter((item): item is ChatMessage => isUser(item) && item.id.startsWith(`${runId}:`))
  // 历史部分不动：桶里直播气泡之前的用户消息数 = 快照里的历史，转录从第这么多条用户消息之后才是本次运行的输入
  // （同一段任务文本在上一轮也出现过时，不会认到历史那条）
  const historyUsers = list.slice(0, firstLive).filter(isUser).length
  const settled = [...flat]
  let cursor = 0
  let seen = 0
  while (cursor < settled.length && !(isUser(settled[cursor]) && seen++ >= historyUsers)) cursor++
  for (const live of liveInputs) {
    const index = settled.findIndex((item, position) => position >= cursor && isUser(item) && item.content === live.content)
    if (index < 0) return flat
    settled[index] = { ...settled[index], id: live.id }
    cursor = index + 1
  }
  return settled
}
