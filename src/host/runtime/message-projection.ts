/** 历史呈现与搜索共用的纯投影；不装配模型、不做磁盘或上下文估算。 */
import type { Usage } from '@earendil-works/pi-ai'
import { webStatusLabel, htmlRenderOf, isSubagentUsage, readInlineHostOrigin, type ChatMessage, type HtmlRenderReference, type InlineHostOrigin, type MessageUsage, type SubagentStatus, type SubagentTurnOrigin, type SubagentUsage, type SubagentUsageSummary, type ToolCallRecord, type TurnOrigin } from '../../protocol'
import type { AttachmentMessage, CompactionBarSource } from '../kernel/transcript'
import { toolMeta } from './tool-meta'
import { extractWebResult, redactSensitiveUrlsInText } from './web/redact'
import type { McpToolPresentation, ToolKind, WebToolResult } from '../../protocol'

/** 用户消息的纯文本（pi 的字符串正文与文本块数组两种形态；steer 进队列的消息是后者） */
export function userMessageText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  return typeof content === 'string' ? content : content.map((block) => (block.type === 'text' ? block.text ?? '' : '')).join('')
}
/** MCP 富内容来自工具结果；只投影声明的图像/链接字段，不执行服务器返回的标记。 */
export function extractMcpResult(result: unknown, name: string): McpToolPresentation | undefined {
  if (!name.startsWith('mcp__') || typeof result !== 'object' || result === null) return undefined
  const source = result as { content?: unknown[]; details?: { mcpApp?: McpToolPresentation['app']; structuredContent?: unknown; mcpContent?: unknown[] }; structuredContent?: { content?: unknown[]; structuredContent?: unknown } }
  const content = source.details?.mcpContent ?? source.structuredContent?.content ?? source.content ?? []
  const images: NonNullable<McpToolPresentation['images']> = []
  const resourceLinks: NonNullable<McpToolPresentation['resourceLinks']> = []
  for (const value of content) {
    if (typeof value !== 'object' || value === null) continue
    const block = value as Record<string, unknown>
    if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string' && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(block.mimeType)) images.push({ data: block.data, mimeType: block.mimeType })
    if (block.type === 'resource' && typeof block.resource === 'object' && block.resource !== null) {
      const resource = block.resource as Record<string, unknown>
      if (typeof resource.blob === 'string' && typeof resource.mimeType === 'string' && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(resource.mimeType)) images.push({ data: resource.blob, mimeType: resource.mimeType })
    }
    if (block.type === 'resource_link' && typeof block.uri === 'string' && typeof block.name === 'string') resourceLinks.push({ uri: block.uri, name: block.name, ...(typeof block.description === 'string' && { description: block.description }) })
  }
  const structuredContent = source.details?.structuredContent ?? source.structuredContent?.structuredContent
  const app = source.details?.mcpApp
  if (structuredContent === undefined && images.length === 0 && resourceLinks.length === 0 && app === undefined) return undefined
  return { ...(app !== undefined && { app }), ...(structuredContent !== undefined && { structuredContent }), ...(images.length > 0 && { images }), ...(resourceLinks.length > 0 && { resourceLinks }) }
}
function persistedMcpKind(details: unknown): ToolKind | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const meta = (details as { mcpMeta?: { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } } }).mcpMeta
  if (meta === undefined) return undefined
  return meta.annotations?.readOnlyHint === true && meta.annotations.destructiveHint !== true ? 'read' : 'exec'
}

function toolResultText(result: unknown, separator: string): string {
  if (typeof result !== 'object' || result === null) return ''
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join(separator)
}

function formatWebToolSummary(web: WebToolResult): string {
  const parts: string[] = [webStatusLabel(web)]
  if (web.httpStatus !== undefined) parts.push(`HTTP ${web.httpStatus}`)
  const title = web.sources?.[0]?.title
  if (title !== undefined && title !== '') parts.push(title)
  if (web.reason !== undefined && web.reason !== '') parts.push(web.reason)
  parts.push(web.target)
  const text = redactSensitiveUrlsInText(parts.join(' · ')).replace(/\s+/g, ' ').trim()
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/**
 * 工具结果 → 展示摘要（tool.completed 事件与 ToolCallRecord.resultSummary 共用）。
 * - 常规工具：压平单行并截 200 字符（"一眼看懂发生了什么"）；
 * - `skill` 工具：保留换行并放宽至 4000 字符，供技能卡展开查阅 `<skill_content>`；
 * - `web_fetch` / `web_search`：有 `details.webResult` 时仅投影脱敏元数据（不把网页正文或回显参数带入摘要），否则对文本内嵌 URL 脱敏。
 */
export function summarizeToolResult(result: unknown, toolName?: string): string {
  if (toolName === 'skill') {
    const text = toolResultText(result, '\n').trim()
    return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text
  }
  if (toolName === 'web_fetch' || toolName === 'web_search') {
    const web = extractWebResult(result)
    if (web !== undefined) return formatWebToolSummary(web)
  }
  const raw = toolResultText(result, ' ').replace(/\s+/g, ' ').trim()
  const text = toolName === 'web_fetch' || toolName === 'web_search' ? redactSensitiveUrlsInText(raw) : raw
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/** 进度窗口逐帧替换，保留换行与最新输出，不经过历史摘要的首部裁剪。 */
export function tailToolResult(result: unknown): string {
  const text = toolResultText(result, '\n').trimEnd()
  const start = text.length - 2000
  if (start <= 0) return text
  // 预算按 UTF-16 码元计算，截断点落在代理对中间时从下一个字符开始。
  return text.slice(text.codePointAt(start - 1)! > 0xffff ? start + 1 : start)
}

/**
 * 工具结果 details → 展示 diff（edit 工具专用，定稿进协议）。流式路径从
 * tool_execution_end 的 result 取，历史回查从 toolResult 消息的 details 取
 * （pi 转录持久化 details）—— 两条路径同源同形。非 edit / 无 diff 自然
 * 返回 undefined（协议 optional，UI 不渲染）。
 */
export function extractResultDiff(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const details = (result as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const diff = (details as { diff?: unknown }).diff
  return typeof diff === 'string' ? diff : undefined
}

/** pi Usage → 协议 MessageUsage：只投影 UI 所需（cost 明细不带，total 一项即总账） */
export function projectUsage(usage: Usage): MessageUsage {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    reasoning: usage.reasoning,
    totalTokens: usage.totalTokens,
    totalCost: usage.cost.total,
    // 显式存布尔而非透传 optional：pi 里缺省与 false 同为"估价"，归一后落盘形状稳定
    totalCostFromProvider: usage.cost.totalFromProvider ?? false
  }
}

/** optional 数值相加：双侧缺省保持缺省（"没报告" ≠ "报告了 0"） */
export function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)
}

/**
 * 子会话用量相加（子会话跨激活累计、通知合批、回合内归集共用）。缺省项保持缺省：没报告 ≠ 报告了 0。
 * 成本口径跟随求和：任何一次是估价，总和就只能是估价
 */
function sumSubagentUsage(a: SubagentUsage, b: SubagentUsage): SubagentUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    reasoning: sumOptional(a.reasoning, b.reasoning),
    totalCost: sumOptional(a.totalCost, b.totalCost),
    totalCostFromProvider: a.totalCostFromProvider === true && b.totalCostFromProvider === true
  }
}

export function addSubagentUsage(a: SubagentUsage | undefined, b: SubagentUsage | undefined): SubagentUsage | undefined {
  return a === undefined ? b : b === undefined ? a : sumSubagentUsage(a, b)
}

/** 归到一个父回合的子会话用量合计相加：calls 也相加（结算的激活次数） */
export function addSubagentUsageSummary(a: SubagentUsageSummary | undefined, b: SubagentUsageSummary | undefined): SubagentUsageSummary | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return { ...sumSubagentUsage(a, b), calls: a.calls + b.calls }
}

/** 父自己的用量加上单列的子会话用量（没归集到就原样返回同一个对象） */
export function withSubagentUsage(usage: MessageUsage, subagents: SubagentUsageSummary | undefined): MessageUsage {
  return subagents === undefined ? usage : { ...usage, subagents }
}

/**
 * 工具结果 details.subagent 里投影要读的事实（写入方是 subagents/result.ts 的 SubagentDetails：subagent 的
 * 前台报告与技能 fork 都用它；历史回查读的是盘上 JSON，逐字段校验）。形状不符返回 undefined。
 */
export interface SubagentFacts {
  childSessionId: string
  name: string
  type: string
  usage?: SubagentUsage
}

export function extractSubagentDetails(result: unknown): SubagentFacts | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const details = (result as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const subagent = (details as { subagent?: unknown }).subagent
  if (typeof subagent !== 'object' || subagent === null) return undefined
  const record = subagent as Record<string, unknown>
  if (typeof record.childSessionId !== 'string' || typeof record.name !== 'string' || typeof record.type !== 'string') return undefined
  const usage = record.usage
  return {
    childSessionId: record.childSessionId,
    name: record.name,
    type: record.type,
    ...(isSubagentUsage(usage) && { usage })
  }
}

/**
 * 用量累加（工具循环多轮时 turn_end 逐轮到达，当前无工具 = 恒单轮直通）。
 * 口径 = 各轮之和：每轮请求都携带全量上下文重发，端点账单就是逐轮相加，
 * 这也是"本次回答共消耗多少"的计费真相，而非只看末轮。
 * 子会话用量是单列的一笔（MessageUsage.subagents）：任一侧带了就相加，父自己的口径不变。
 */
export function accumulateUsage(current: MessageUsage | undefined, add: MessageUsage): MessageUsage {
  if (!current) return add
  const subagents = addSubagentUsageSummary(current.subagents, add.subagents)
  return {
    input: current.input + add.input,
    output: current.output + add.output,
    cacheRead: current.cacheRead + add.cacheRead,
    cacheWrite: current.cacheWrite + add.cacheWrite,
    reasoning: sumOptional(current.reasoning, add.reasoning),
    totalTokens: current.totalTokens + add.totalTokens,
    totalCost: sumOptional(current.totalCost, add.totalCost),
    // 成本口径跟随求和：任何一轮是估价，总和就只能是估价（缺省按估价参与 AND）
    totalCostFromProvider:
      (current.totalCostFromProvider ?? false) && (add.totalCostFromProvider ?? false),
    ...(subagents !== undefined && { subagents })
  }
}

/** 合并多笔子智能体结算/通知的来源快照（并行合批、合流进同一合成回合、前缀代送共用） */
export function mergeSubagentTurnOrigin(
  current: SubagentTurnOrigin | undefined,
  incoming: { names: readonly string[]; status?: SubagentStatus; summary?: string }
): SubagentTurnOrigin {
  const names = [...new Set([...(current?.names ?? []), ...incoming.names])]
  const statuses = [...new Set([current?.status, incoming.status].filter((value): value is SubagentStatus => value !== undefined))]
  const status =
    statuses.length === 1
      ? statuses[0]
      : statuses.includes('failed')
        ? 'failed'
        : statuses.includes('lost')
          ? 'lost'
          : statuses.includes('interrupted')
            ? 'interrupted'
            : statuses.includes('max_turns')
              ? 'max_turns'
              : undefined
  const summaries = [...new Set([current?.summary, incoming.summary].filter((value): value is string => value !== undefined && value !== ''))]
  const joined = summaries.join('；')
  const summary = joined === '' ? undefined : joined.length > 160 ? `${joined.slice(0, 160).trimEnd()}…` : joined
  return {
    kind: 'subagent',
    names,
    ...(status !== undefined && { status }),
    ...(summary !== undefined && { summary })
  }
}

/**
 * pi Message[] → ChatMessage[]：取 user/assistant 的纯文本内容 + assistant
 * 用量三件套 + 工具调用投影。system 消息（prompt 载体）与 toolResult 消息
 * （配对进 toolCalls）不单独产出 —— 工具结果对 UI 是工具卡的尾部信息，
 * 不是独立消息（对模型才回灌成消息）。
 *
 * 输入源：pi 会话树投影（pi.agent.state.messages，压缩条以
 * compactionSummary 角色存活，session-manager 投影实证）或 v1 旧转录 ——
 * 两源同为 AgentMessage[]，投影规则不变。
 *
 * 2026-11-12 提为模块级导出函数（原 session 类私有方法，无实例状态）：
 * 单测直测（tests：时间序落点/延迟 flush 的引擎侧回归钉），session
 * 内调用点不变。
 */
export function toChatMessages(messages: Array<AttachmentMessage | CompactionBarSource>): ChatMessage[] {
  const result: ChatMessage[] = []
  // 宿主消息（子会话座）开启的合成回合：其后的首条 assistant 带 origin 与这次结算的子会话用量，
  // 与事件路径（run.started.origin、段上的 usage.subagents）同形
  let pendingOrigin: TurnOrigin | undefined
  let currentTurnOriginIndex: number | undefined
  let pendingUsage: SubagentUsageSummary | undefined
  // 宿主消息隔断相邻 assistant 合并：它开启的是一个独立的可见回合，不与之前的回答并成一条
  let barrier = false
  // 保留式呈现位 = 时间序（压缩时刻），非转录切点：压缩条在转录里插在
  // 切点（影子区/活区的语义边界，保留区 20K 之前），但 UI 上应落在压缩
  // **发生**的地方（Codex 标记行形态，与渲染层 completed 手术同规则）——
  // 先暂存，遇到 timestamp 晚于它的首条消息前再落；转录其余部分本就
  // 时间序追加，此规则恰为"按时间序归位"。末尾 flush 兜底（压缩后无新
  // 回合的会话）。防御：两条 bar 间无消息时先落旧的保序（正常流不发生
  // —— 刚压完时间戳守卫拒绝无新内容的再压缩）
  let pendingBar: Omit<ChatMessage, 'id'> | undefined
  const flushBar = (): void => {
    if (pendingBar !== undefined) {
      result.push({ ...pendingBar, id: `c-${result.length}` })
      pendingBar = undefined
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    // pi Message 联合类型按 role 收窄
    if (message.role === 'compactionSummary') {
      flushBar()
      // 投影源的压缩条可能带 usage（readPiTranscript 自 CompactionEntry 补挂，
      // 见 CompactionBarSource）—— 历史折叠条的小字账由此与事件侧同源；
      // tokensAfter 树里无存（pi 只在 compaction_end 事件携带），保持缺省
      const bar = message as CompactionBarSource
      pendingBar = {
        role: 'compaction',
        content: message.summary,
        compaction: {
          tokensBefore: message.tokensBefore,
          ...(bar.usage !== undefined && { summaryUsage: projectUsage(bar.usage) })
        },
        timestamp: message.timestamp
      }
      continue
    }
    if (pendingBar !== undefined && message.timestamp > pendingBar.timestamp) flushBar()
    if (message.role === 'user') {
      const text = userMessageText(message.content)
      const typed = message as AttachmentMessage
      // 宿主内部消息只认结构化来源契约（hostOrigin / 内嵌 cogentHostOrigin / shellOrigin / subagentOrigin），
      // 绝不凭 `[cogent:continue]` / `[cogent:subagent]` / `[cogent:shell]` 文本前缀误隐普通用户输入。
      const hostOrigin: InlineHostOrigin | undefined = typed.hostOrigin ?? readInlineHostOrigin(message) ?? (
        typed.shellOrigin !== undefined
          ? {
              version: 1,
              kind: 'shell',
              jobIds: typed.shellOrigin.jobIds,
              ...(typed.shellOrigin.turn === true && { turn: true as const }),
              ...(typed.shellOrigin.status !== undefined && { status: typed.shellOrigin.status }),
              ...(typed.shellOrigin.summary !== undefined && { summary: typed.shellOrigin.summary })
            }
          : typed.subagentOrigin !== undefined
            ? {
                version: 1,
                kind: 'subagent',
                names: typed.subagentOrigin.names,
                ...(typed.subagentOrigin.turn === true && { turn: true as const }),
                ...(typed.subagentOrigin.status !== undefined && { status: typed.subagentOrigin.status }),
                ...(typed.subagentOrigin.summary !== undefined && { summary: typed.subagentOrigin.summary }),
                ...(typed.subagentOrigin.usage !== undefined && { usage: typed.subagentOrigin.usage })
              }
            : undefined
      )
      if (hostOrigin !== undefined) {
        if (hostOrigin.kind === 'continue') continue
        if (hostOrigin.kind === 'shell') {
          if (hostOrigin.turn === true) {
            pendingOrigin = {
              kind: 'shell',
              jobIds: [...hostOrigin.jobIds],
              ...(hostOrigin.status !== undefined && { status: hostOrigin.status }),
              ...(hostOrigin.summary !== undefined && { summary: hostOrigin.summary })
            }
            currentTurnOriginIndex = undefined
          }
          barrier = true
          continue
        }
        if (hostOrigin.turn === true) {
          pendingOrigin = {
            kind: 'subagent',
            names: [...hostOrigin.names],
            ...(hostOrigin.status !== undefined && { status: hostOrigin.status }),
            ...(hostOrigin.summary !== undefined && { summary: hostOrigin.summary })
          }
          currentTurnOriginIndex = undefined
        } else if (hostOrigin.names.length > 0 || hostOrigin.status !== undefined || hostOrigin.summary !== undefined) {
          if (pendingOrigin?.kind === 'subagent') {
            pendingOrigin = mergeSubagentTurnOrigin(pendingOrigin, hostOrigin)
          } else if (currentTurnOriginIndex !== undefined) {
            const anchor = result.at(currentTurnOriginIndex)
            if (anchor?.origin?.kind === 'subagent') {
              result[currentTurnOriginIndex] = { ...anchor, origin: mergeSubagentTurnOrigin(anchor.origin, hostOrigin) }
            }
          }
        }
        if (hostOrigin.usage !== undefined) pendingUsage = addSubagentUsageSummary(pendingUsage, hostOrigin.usage)
        barrier = true
        continue
      }
      pendingOrigin = undefined
      currentTurnOriginIndex = undefined
      barrier = false
      const attach = (message as AttachmentMessage).attachmentInput
      const reference = message.referenceInput
      const skillIn = (message as AttachmentMessage).skillInput
      const displayText = reference?.text ?? attach?.text ?? skillIn?.text ?? message.mcpInput?.text ?? message.agentInput?.text ?? text
      result.push({
        // 位置式 id（同 assistant 的 a-N 手法）：timestamp 在同一毫秒内可撞
        // （React key 重复），投影位置在单写者下稳定且跨加载不变
        id: `u-${result.length}`,
        sources: message.sourceId === undefined ? undefined : [{ id: message.sourceId, start: 0, end: displayText.length }],
        role: 'user',
        turnId: message.fileContext?.turnId,
        fileContext: message.fileContext,
        content: displayText,
        ...(reference !== undefined && { references: reference.references }),
        ...(message.referenceError === true && { referenceError: '此消息的引用记录不可用' }),
        ...(message.referencePicturesOmitted && { referencePicturesOmitted: true }),
        ...(attach !== undefined && { attachments: attach.attachments }),
        ...(attach?.directories !== undefined && { directories: attach.directories }),
        ...(skillIn?.skills !== undefined && skillIn.skills.length > 0 && { skills: skillIn.skills }),
        ...(skillIn?.command !== undefined && { command: skillIn.command }),
        timestamp: message.timestamp
      })
    } else if (message.role === 'assistant') {
      // 思考块拼整段挂 thinking（历史回查与流式结束态共用此映射）；正文仍取 text 块
      const thinking = message.content
        .map((block) => (block.type === 'thinking' ? block.thinking : ''))
        .join('')
      // 工具调用块 → ToolCallRecord（kind/摘要取静态元数据表；状态/结果摘要
      // 由 toolResult 配对 —— 历史工具卡与流式期事件路径同一形状）
      const toolCalls: ToolCallRecord[] = []
      const refsByCall = new Map<string, NonNullable<ToolCallRecord['fileRefs']>>()
      for (const [id, refs] of Object.entries(message.toolFileRefs ?? {})) {
        // 子工具引用仍归父调用；每条只展开自身层级，避免每个调用都扫描全部引用。
        for (let end = id.length; end >= 0; end = id.lastIndexOf('/', end - 1)) {
          const key = id.slice(0, end)
          const group = refsByCall.get(key) ?? []
          group.push(...refs)
          refsByCall.set(key, group)
          if (end === 0) break
        }
      }
      // 局部轮次配对：只扫描本条 assistant 之后、下一条 assistant/user 之前的 toolResult，
      // 防止跨轮次复用同一 toolCallId 时把后续轮次的结果倒填给前面未执行的调用。
      const localResults = new Map<
        string,
        { isError: boolean; text: string; diff?: string; startedAt?: number; endedAt?: number; kind?: ToolKind; mcpResult?: McpToolPresentation; webResult?: WebToolResult; subagent?: SubagentFacts; htmlRender?: HtmlRenderReference }
      >()
      for (let j = i + 1; j < messages.length; j++) {
        const follower = messages[j]
        if (follower.role === 'assistant' || follower.role === 'user') break
        if (follower.role !== 'toolResult') continue
        // 可视化引用只认 html_render 的成功结果：转录里有了它，就是 Host 签发并已持久发布的页面
        const htmlRender = follower.isError ? undefined : htmlRenderOf(follower.toolName, follower.details)
        localResults.set(follower.toolCallId, {
          isError: follower.isError,
          text: summarizeToolResult({ content: follower.content, details: follower.details }, follower.toolName),
          diff: extractResultDiff({ details: follower.details }),
          kind: follower.toolName.startsWith('mcp__') ? persistedMcpKind(follower.details) : undefined,
          mcpResult: extractMcpResult(follower, follower.toolName),
          webResult: follower.toolName === 'web_fetch' || follower.toolName === 'web_search' ? extractWebResult({ details: follower.details }) : undefined,
          subagent: extractSubagentDetails({ details: follower.details }),
          ...(htmlRender !== undefined && { htmlRender }),
          endedAt: follower.timestamp,
          startedAt: follower.durationMs !== undefined ? follower.timestamp - follower.durationMs : undefined
        })
      }
      // 前台 subagent 调用与技能 fork（skill 工具）的报告用量：随工具结果 details 落在转录里，归到这次调用所在的这条消息
      let toolUsage: SubagentUsageSummary | undefined
      for (const block of message.content) {
        if (block.type !== 'toolCall') continue
        const meta = toolMeta(block.name)
        const paired = localResults.get(block.id)
        const subagent = block.name === 'subagent' || block.name === 'skill' ? paired?.subagent : undefined
        if (subagent?.usage !== undefined) toolUsage = addSubagentUsageSummary(toolUsage, { ...subagent.usage, calls: 1 })
        const status: ToolCallRecord['status'] = paired !== undefined
          ? (paired.isError ? 'error' : 'ok')
          : 'error'
        const resultSummary = paired?.text ?? (
          message.stopReason === 'aborted'
            ? '未执行（已停止）'
            : message.stopReason === 'error'
              ? '未执行（回答中断）'
              : '未执行（缺少工具结果）'
        )
        toolCalls.push({
          callId: block.id,
          fileRefs: refsByCall.get(block.id) ?? [],
          name: block.name,
          kind: paired?.kind ?? meta?.kind ?? 'read',
          summary: meta !== undefined ? meta.summarize(block.arguments) : `${block.name}(?)`,
          status,
          resultSummary,
          ...(paired?.mcpResult !== undefined && { mcpResult: paired.mcpResult }),
          ...(paired?.webResult !== undefined && { webResult: paired.webResult }),
          ...(paired?.htmlRender !== undefined && { htmlRender: paired.htmlRender }),
          ...(subagent !== undefined && { subagent: { childSessionId: subagent.childSessionId, name: subagent.name, type: subagent.type } }),
          diff: paired?.diff,
          startedAt: paired?.startedAt,
          endedAt: paired?.endedAt
        })
      }
      const content = message.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
      // 相邻 assistant 合并（R6③ 续写的历史投影形态）：跳过 [cogent:continue]
      // 指令泡后，截断段与续写段在 result 里直接相邻 → 并回前一条（正文无缝
      // 拼接、用量/耗时相加），与事件路径的段合并同形态，重启前后不漂移。
      // 门 = 双方都无工具卡：工具轮后的文本轮（转录里有 toolResult 隔开、
      // 投影里天然相邻）是正常交错形态，不许并；宿主消息刚隔断过也不许并
      const prev = result.at(-1)
      if (
        !barrier &&
        prev !== undefined &&
        prev.role === 'assistant' &&
        (prev.toolCalls ?? []).length === 0 &&
        toolCalls.length === 0
      ) {
        const offset = prev.content.length
        if (message.sourceId !== undefined) prev.sources = [...(prev.sources ?? []), { id: message.sourceId, start: offset, end: offset + content.length }]
        prev.content += content
        if (thinking !== '') prev.thinking = (prev.thinking ?? '') + thinking
        // 相邻门保证双方都无工具卡,这里只并正文/思考/账目
        prev.usage = accumulateUsage(prev.usage, projectUsage(message.usage))
        prev.durationMs = sumOptional(prev.durationMs, message.durationMs)
        prev.model = message.model
        continue
      }
      if (pendingOrigin !== undefined) currentTurnOriginIndex = result.length
      result.push({
        id: `a-${result.length}`,
        sources: message.sourceId === undefined ? undefined : [{ id: message.sourceId, start: 0, end: content.length }],
        role: 'assistant',
        turnId: message.fileContext?.turnId,
        fileContext: message.fileContext,
        content,
        thinking: thinking || undefined,
        // 用量三件套同投影：pi 转录的 assistant 消息 usage 必有，历史会话与
        // 流式结束态同一套数据源，老会话 UI 上也可见统计
        usage: withSubagentUsage(projectUsage(message.usage), addSubagentUsageSummary(pendingUsage, toolUsage)),
        ...(pendingOrigin !== undefined && { origin: pendingOrigin }),
        durationMs: message.durationMs,
        model: message.model,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        // 真实请求时间戳（pi AssistantMessage.timestamp = 请求开始时刻）；
        // 此前取 Date.now() 在恢复历史时会漂移成回查时刻
        timestamp: message.timestamp
      })
      pendingOrigin = undefined
      pendingUsage = undefined
      barrier = false
    }
  }
  flushBar()
  return result
}
