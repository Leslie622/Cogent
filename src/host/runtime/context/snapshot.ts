/**
 * 上下文快照：把活会话 / 惰性会话 / 历史请求统一成「模型当时看到的消息」。
 *
 * - 活会话当前：`pi.agent.state.messages` + `pi.systemPrompt` + `agent.state.tools`；
 * - 惰性会话：读转录分支，交给 `PiSessionManager.inMemory` 现建投影（压缩、L1 裁剪、重试省略已应用）；
 * - 历史请求 `at`：同一批条目 `branch(该请求条目)` 后取投影，= 当时发送的消息 + 这次回复，已用即该次
 *   实报（与走势点同值）；系统提示词与工具声明没有历史快照，回放用当前值（界面标「回放」）。
 */
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { SessionManager as PiSessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'
import { estimateContextTokens, estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate'
import { readInlineShellOrigin, type ContextPoint } from '../../../protocol'
import { convertToLlmMessages } from '../compaction'
import { piTriggerRatio } from '../compaction'
import { findPiTranscriptFile, readSessionBranch } from '../../kernel/transcript'
import type { Session } from '../session/state'
import type { ToolDeclLike } from '../session/prompt'

export interface ContextSnapshot {
  messages: AgentMessage[]
  systemPrompt: string
  tools: readonly ToolDeclLike[]
  /** 已用 token（实报优先；压缩后没有新实报时为估算） */
  tokens: number
  counted: boolean
  approximate: boolean
  window: number | null
  model: { provider: string; id: string } | null
  threshold: number | null
  series: ContextPoint[]
  cache: { read: number; total: number } | null
  cacheAverage: number | null
  detail: 'live' | 'replayed'
  /** 快照锚点（null = 当前） */
  at: string | null
  reply: AgentMessage | undefined
  /** 结构化标识的前置/同轮后台 Shell 内部提醒下标（turn !== true），不计为用户对话轮。 */
  shellReminderIndices: ReadonlySet<number>
}

interface LoadInput {
  session: Session
  cwd: string
  hostRoot: string
  at?: string
  systemPromptOf: (session: Session) => string
  toolDeclarations: () => readonly ToolDeclLike[]
  /** 惰性会话没有 pi.model 时，按末条消息的模型回查目录窗口。 */
  windowOf?: (model: { provider: string; id: string }) => number | null
}

const usageTokens = (usage: { input: number; output: number; cacheRead: number; cacheWrite: number }): number =>
  usage.input + usage.output + usage.cacheRead + usage.cacheWrite

export function loadContextSnapshot(input: LoadInput): ContextSnapshot {
  const { session, at } = input
  const live = session.pi !== undefined && at === undefined
  const entries: SessionEntry[] = live
    ? (session.pi!.sessionManager.getEntries())
    : readEntries(session, input)
  const leafMessages: AgentMessage[] = live ? session.pi!.agent.state.messages : []

  let messages = leafMessages
  const detail: 'live' | 'replayed' = live ? 'live' : 'replayed'
  const anchor = at === undefined ? undefined : entries.find((candidate) => candidate.id === at)
  if (!live && entries.length > 0) {
    const manager = PiSessionManager.inMemory(input.cwd, undefined, entries)
    // 叶子落在该请求条目本身（不是它的父条目）：投影里才有这次回复，末条 assistant 实报也才是这次请求的用量。
    if (anchor !== undefined) manager.branch(anchor.id)
    messages = manager.buildSessionProjection().messages
  }

  const systemPrompt = input.systemPromptOf(session)
  const tools = live ? (session.pi!.agent.state.tools as unknown as readonly ToolDeclLike[]) : input.toolDeclarations()
  const model =
    live && session.pi?.model !== undefined
      ? { provider: session.pi.model.provider, id: session.pi.model.id }
      : modelOf(messages)
  const window =
    (live ? session.pi?.model?.contextWindow : undefined) ??
    (model !== null && input.windowOf !== undefined ? input.windowOf(model) : null)

  // 已用：末条 assistant 实报；压缩条更新时回落 tokensAfter（≈）
  let lastUsage: { timestamp: number; model: string; provider: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } } | undefined
  let lastCompaction: { timestamp: number; tokensAfter?: number } | undefined
  let cacheRead = 0
  let cacheDen = 0
  for (const message of messages) {
    if (message.role === 'assistant') {
      lastUsage = { timestamp: message.timestamp, model: message.model, provider: message.provider, usage: message.usage }
      cacheRead += message.usage.cacheRead
      cacheDen += message.usage.input + message.usage.cacheRead + message.usage.cacheWrite
    }
    if (message.role === 'compactionSummary') {
      lastCompaction = message
    }
  }
  const compactedEstimate = lastCompaction !== undefined && lastCompaction.tokensAfter !== undefined && (lastUsage === undefined || lastCompaction.timestamp > lastUsage.timestamp)
  const usageMatchesModel = lastUsage !== undefined && (model === null || (lastUsage.provider === model.provider && lastUsage.model === model.id))
  const approximate = compactedEstimate || (lastUsage !== undefined && !usageMatchesModel)
  const tokens = compactedEstimate
    ? lastCompaction!.tokensAfter!
    : usageMatchesModel && lastUsage !== undefined
      ? usageTokens(lastUsage.usage)
      : lastUsage !== undefined && !usageMatchesModel
        ? convertToLlmMessages(messages).reduce((total, message) => total + estimateMessageTokens(message), 0)
        : estimateContextTokens(convertToLlmMessages(messages)).tokens
  const counted = !approximate && usageMatchesModel

  const series = buildSeries(entries, messages, window)
  const shellReminderIndices = findShellReminderIndices(entries, messages)
  // 回放锚点是一次 assistant 请求时，回复就是这条消息自己（不从投影里取末条，避免带上下文编辑时错位）。
  const reply = anchor !== undefined && anchor.type === 'message' && anchor.message.role === 'assistant' ? anchor.message : undefined

  return {
    messages,
    systemPrompt,
    tools,
    tokens,
    counted,
    approximate,
    window,
    model,
    threshold: window !== null && window > 0 && Number.isFinite(piTriggerRatio(window)) ? piTriggerRatio(window) : null,
    series,
    cache: cacheRead > 0 && cacheDen > 0 ? { read: cacheRead, total: cacheDen } : null,
    cacheAverage: cacheRead > 0 && cacheDen > 0 ? cacheRead / cacheDen : null,
    detail,
    at: at ?? null,
    reply,
    shellReminderIndices
  }
}

function userTextKey(message: AgentMessage): string {
  if (message.role !== 'user') return ''
  const text = typeof message.content === 'string'
    ? message.content
    : message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
  return `${message.timestamp}\u0000${text}`
}

/** 仅凭结构化 cogent.shell-origin.v1（且非独立合成回合 turn: true）定位前置及同轮提醒，不误伤用户手输前缀。 */
function findShellReminderIndices(entries: readonly SessionEntry[], messages: readonly AgentMessage[]): Set<number> {
  const reminderEntryIds = new Set<string>()
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === 'cogent.shell-origin.v1') {
      const data = entry.data as { userEntryId?: unknown; turn?: unknown } | null
      if (typeof data?.userEntryId === 'string' && data.turn !== true) {
        reminderEntryIds.add(data.userEntryId)
      }
    } else if (entry.type === 'message' && entry.message.role === 'user') {
      const inline = readInlineShellOrigin(entry.message)
      if (inline !== undefined && inline.turn !== true) {
        reminderEntryIds.add(entry.id)
      }
    }
  }
  const indices = new Set<number>()
  if (reminderEntryIds.size === 0) return indices
  const reminderRefs = new WeakSet<AgentMessage>()
  const reminderKeys = new Map<string, number>()
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message.role !== 'user') continue
    if (!reminderEntryIds.has(entry.id)) continue
    reminderRefs.add(entry.message)
    const key = userTextKey(entry.message)
    reminderKeys.set(key, (reminderKeys.get(key) ?? 0) + 1)
  }
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (message.role !== 'user') continue
    const key = userTextKey(message)
    if (reminderRefs.has(message)) {
      const remaining = reminderKeys.get(key) ?? 0
      if (remaining > 0) reminderKeys.set(key, remaining - 1)
      indices.add(i)
      continue
    }
    const remaining = reminderKeys.get(key) ?? 0
    if (remaining > 0) {
      reminderKeys.set(key, remaining - 1)
      indices.add(i)
    }
  }
  return indices
}

function readEntries(session: Session, input: LoadInput): SessionEntry[] {
  if (session.pi !== undefined) return session.pi.sessionManager.getEntries()
  const file = findPiTranscriptFile(input.cwd, input.hostRoot, session.summary.id)
  if (file !== undefined) {
    try {
      return readSessionBranch(file, input.cwd, session.summary.id)
    } catch {
      return []
    }
  }
  return []
}

function modelOf(messages: readonly AgentMessage[]): { provider: string; id: string } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    // 目录身份是请求时配置的 model；responseModel 是网关返回的上游模型名，
    // 可能是别名（如 group/auto-…），拿它回查窗口会落空，也会把实报误判成旧模型估算。
    if (message.role === 'assistant') return { provider: message.provider, id: message.model }
  }
  return null
}

/** 走势：当前分支每次主对话请求的已用 token；压缩后接着记（呈锯齿）。 */
function buildSeries(entries: readonly SessionEntry[], messages: readonly AgentMessage[], window: number | null): ContextPoint[] {
  const points: ContextPoint[] = []
  const source = entries.length > 0 ? entries : []
  for (const entry of source) {
    if (entry.type !== 'message') continue
    const message = entry.message
    if (message.role !== 'assistant') continue
    if (message.stopReason === 'error' || message.stopReason === 'aborted') continue
    points.push({
      id: entry.id,
      t: Date.parse(entry.timestamp) || message.timestamp,
      tokens: usageTokens(message.usage),
      window
    })
  }
  if (points.length > 0) return points
  // 无条目（v1 旧转录/内存态）时按消息序回退，id 用序号（不可快照）
  return messages.flatMap((message, index) =>
    message.role === 'assistant'
      ? [{ id: `msg-${index}`, t: message.timestamp, tokens: usageTokens(message.usage), window }]
      : []
  )
}
