/**
 * 从 pi 转录分支提取请求行与会话行为（用户提示、工具调用、技能调用、活跃时段、思考档）。
 * 首字耗时不在转录里，由 Host 事件侧单独记入账本的 timings 表（按会话 + 请求时间戳）。
 */
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { readInlineShellOrigin, type UsageRequestRow } from '../../../protocol'
import { isHostInternalMessage } from '../prompts/reminders'

export interface UsagePromptRow {
  sessionId: string
  entryId: string
  ts: number
  provider: string | null
  model: string | null
  requestedModel: string | null
}

export interface UsageToolRow {
  sessionId: string
  ts: number
  name: string
  count: number
  provider: string | null
  model: string | null
  requestedModel: string | null
}

export interface UsageSkillRow {
  sessionId: string
  ts: number
  name: string
  count: number
  provider: string | null
  model: string | null
  requestedModel: string | null
}

export interface UsageActiveRow {
  sessionId: string
  ts: number
  activeMs: number
  provider: string | null
  model: string | null
  requestedModel: string | null
}

export interface ExtractedSessionUsage {
  requests: UsageRequestRow[]
  prompts: UsagePromptRow[]
  tools: UsageToolRow[]
  skills: UsageSkillRow[]
  active: UsageActiveRow[]
  thinkingLevel: string | null
  lastTs: number
}

/** 连续两条日志间隔 < 5 分钟才计入实际工作时长（对齐 magpie idleGap）。 */
const IDLE_GAP_MS = 5 * 60_000
/** 活跃时间按 15 分钟整段聚合：兼容 +05:30/+05:45 等非整点时区，同时显著压缩行数。 */
const ACTIVE_BUCKET_MS = 15 * 60_000

const tsOf = (entry: SessionEntry): number => {
  const parsed = Date.parse(entry.timestamp)
  return Number.isFinite(parsed) ? parsed : 0
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: string } =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
    )
    .map((block) => block.text)
    .join('\n')
}

const isInternalUserMessage = (content: unknown): boolean => {
  const trimmed = textOf(content).trim()
  if (trimmed === '') return true
  if (isHostInternalMessage(trimmed)) return true
  return trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>')
}

/** 兼容旧会话：模型通过 read 工具直接读 SKILL.md 时的技能名识别（对齐 magpie piSkillRead）。 */
function skillFromReadPath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/')
  if (!normalized.endsWith('/SKILL.md')) return null
  const parent = normalized.slice(0, -'/SKILL.md'.length)
  const slash = parent.lastIndexOf('/')
  const folder = slash >= 0 ? parent.slice(slash + 1) : parent
  return folder.trim() === '' || folder === '.' || folder === '..' ? null : folder.trim()
}

const rowOf = (
  entry: SessionEntry,
  kind: string,
  provider: string,
  model: string,
  requestedModel: string | null,
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total: number; totalFromProvider?: boolean } },
  stopReason: string | null,
  durationMs: number | null,
  omitted: Set<string>,
  windows: Record<string, number>
): UsageRequestRow => {
  const key = `${provider}/${model}`
  const fallbackKey = requestedModel !== null && requestedModel !== '' ? `${provider}/${requestedModel}` : ''
  return {
    sessionId: '',
    entryId: entry.id,
    ts: tsOf(entry),
    kind,
    provider: provider === '' ? null : provider,
    model: model === '' ? null : model,
    requestedModel,
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cost: usage.cost?.total ?? 0,
    costFromProvider: usage.cost?.totalFromProvider === true,
    stopReason,
    durationMs,
    promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
    contextWindow: Object.hasOwn(windows, key)
      ? windows[key]
      : (fallbackKey !== '' && Object.hasOwn(windows, fallbackKey) ? windows[fallbackKey] : 0),
    omitted: omitted.has(entry.id)
  }
}

function initialModelOf(entries: readonly SessionEntry[]): { provider: string | null; model: string | null; requestedModel: string | null } {
  for (const entry of entries) {
    if (entry.type === 'model_change') {
      const id = entry.modelId || null
      return { provider: entry.provider || null, model: id, requestedModel: id }
    }
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      const m = entry.message
      return {
        provider: m.provider || null,
        model: (m.responseModel ?? m.model) || null,
        requestedModel: m.model || null
      }
    }
  }
  return { provider: null, model: null, requestedModel: null }
}

export interface ExtractSessionUsageOptions {
  /** 子会话条目 id 前缀，防止并入父会话账本时与父或其他子会话撞主键 */
  entryIdPrefix?: string
  /** 子会话 assistant 请求类型映射（默认 'main'，子会话记为 'subagent' 避免虚增主回复数） */
  mainKind?: string
  /** 是否提取用户提示词（子会话的用户条目是父模型指令，默认 true，子会话传 false） */
  includePrompts?: boolean
  /** 是否提取活跃时段（子会话可能与父会话并发，默认 true，子会话传 false 避免重复累加墙钟） */
  includeActive?: boolean
}

export function extractSessionUsage(
  sessionId: string,
  entries: readonly SessionEntry[],
  windows: Record<string, number>,
  options: ExtractSessionUsageOptions = {}
): ExtractedSessionUsage {
  const entryIdPrefix = options.entryIdPrefix ?? ''
  const mainKind = options.mainKind ?? 'main'
  const includePrompts = options.includePrompts ?? true
  const includeActive = options.includeActive ?? true
  const omitted = new Set<string>()
  const shellOriginIds = new Set<string>()
  for (const entry of entries) {
    if (entry.type === 'context_edit' && entry.replacement === null) omitted.add(entry.targetId)
    if (entry.type === 'custom' && entry.customType === 'cogent.shell-origin.v1') {
      const userEntryId = (entry.data as { userEntryId?: unknown } | null)?.userEntryId
      if (typeof userEntryId === 'string') shellOriginIds.add(userEntryId)
    }
  }

  const initial = initialModelOf(entries)
  let currentProvider = initial.provider
  let currentModel = initial.model
  let currentRequestedModel = initial.requestedModel
  let thinkingLevel: string | null = null
  let prevTs = 0
  let lastTs = 0

  const requests: UsageRequestRow[] = []
  const prompts: UsagePromptRow[] = []
  const toolBuckets = new Map<string, UsageToolRow>()
  const skillBuckets = new Map<string, UsageSkillRow>()
  const activeBuckets = new Map<string, UsageActiveRow>()

  const addTool = (ts: number, name: string, provider: string | null, model: string | null, requestedModel: string | null) => {
    const key = `${ts}\u0000${name}\u0000${provider ?? ''}\u0000${model ?? ''}\u0000${requestedModel ?? ''}`
    const existing = toolBuckets.get(key)
    if (existing !== undefined) { existing.count += 1; return }
    toolBuckets.set(key, { sessionId, ts, name, count: 1, provider, model, requestedModel })
  }

  const addSkill = (ts: number, name: string, provider: string | null, model: string | null, requestedModel: string | null) => {
    const key = `${ts}\u0000${name}\u0000${provider ?? ''}\u0000${model ?? ''}\u0000${requestedModel ?? ''}`
    const existing = skillBuckets.get(key)
    if (existing !== undefined) { existing.count += 1; return }
    skillBuckets.set(key, { sessionId, ts, name, count: 1, provider, model, requestedModel })
  }

  const reqIdOf = (entryId: string): string => (entryIdPrefix === '' ? entryId : `${entryIdPrefix}${entryId}`)

  for (const entry of entries) {
    const ts = tsOf(entry)
    if (ts > 0) {
      if (includeActive && prevTs > 0 && ts > prevTs && ts - prevTs < IDLE_GAP_MS) {
        const bucketTs = Math.floor(ts / ACTIVE_BUCKET_MS) * ACTIVE_BUCKET_MS
        const key = `${bucketTs}\u0000${currentProvider ?? ''}\u0000${currentModel ?? ''}\u0000${currentRequestedModel ?? ''}`
        const existing = activeBuckets.get(key)
        if (existing !== undefined) existing.activeMs += ts - prevTs
        else activeBuckets.set(key, { sessionId, ts: bucketTs, activeMs: ts - prevTs, provider: currentProvider, model: currentModel, requestedModel: currentRequestedModel })
      }
      prevTs = ts
      if (ts > lastTs) lastTs = ts
    }

    if (entry.type === 'thinking_level_change') {
      if (entry.thinkingLevel !== '') thinkingLevel = entry.thinkingLevel
      continue
    }
    if (entry.type === 'model_change') {
      currentProvider = entry.provider || null
      currentModel = entry.modelId || null
      currentRequestedModel = entry.modelId || null
      continue
    }
    if (entry.type === 'message') {
      const message = entry.message
      if (message.role === 'user') {
        // 仅凭结构化来源（正文内嵌 cogentShellOrigin 或 cogent.shell-origin.v1）排除后台 Shell 通知，保留用户本人输入的同前缀文本。
        if (includePrompts && !shellOriginIds.has(entry.id) && readInlineShellOrigin(message) === undefined && !isInternalUserMessage(message.content)) {
          prompts.push({ sessionId, entryId: reqIdOf(entry.id), ts, provider: currentProvider, model: currentModel, requestedModel: currentRequestedModel })
        }
        continue
      }
      if (message.role === 'assistant') {
        const reqModel = message.model || null
        const srvModel = (message.responseModel ?? message.model) || null
        const prov = message.provider || null
        currentProvider = prov
        currentModel = srvModel
        currentRequestedModel = reqModel
        const msgThinking = (message as { thinkingLevel?: unknown }).thinkingLevel
        if (typeof msgThinking === 'string' && msgThinking !== '') thinkingLevel = msgThinking
        const row = rowOf(entry, mainKind, message.provider, message.responseModel ?? message.model, reqModel, message.usage, message.stopReason, message.durationMs ?? null, omitted, windows)
        requests.push({ ...row, sessionId, entryId: reqIdOf(row.entryId) })
        if (!omitted.has(entry.id) && Array.isArray(message.content)) {
          for (const block of message.content as Array<{ type?: unknown; name?: unknown; arguments?: unknown }>) {
            if (block.type !== 'toolCall' || typeof block.name !== 'string' || block.name === '') continue
            addTool(ts, block.name, prov, srvModel, reqModel)
            const args = typeof block.arguments === 'object' && block.arguments !== null ? block.arguments as Record<string, unknown> : null
            if (block.name === 'skill' && args !== null && typeof args.name === 'string' && args.name.trim() !== '') {
              addSkill(ts, args.name.trim(), prov, srvModel, reqModel)
            } else if ((block.name === 'read' || block.name === 'read_file' || block.name === 'view') && args !== null && typeof args.path === 'string') {
              const skillName = skillFromReadPath(args.path)
              if (skillName !== null) addSkill(ts, skillName, prov, srvModel, reqModel)
            }
          }
        }
        continue
      }
      if (message.role === 'toolResult') {
        if (message.usage !== undefined) {
          const row = rowOf(entry, 'tool', currentProvider ?? '', currentModel ?? '', currentRequestedModel, message.usage, null, message.durationMs ?? null, omitted, windows)
          requests.push({ ...row, sessionId, entryId: reqIdOf(row.entryId) })
        }
        const nested = (message as { nestedCalls?: { calls?: Array<{ name?: unknown }> } }).nestedCalls
        if (!omitted.has(entry.id) && Array.isArray(nested?.calls)) {
          for (const call of nested.calls) {
            if (typeof call.name === 'string' && call.name !== '') {
              addTool(ts, call.name, currentProvider, currentModel, currentRequestedModel)
            }
          }
        }
      }
      continue
    }
    if (entry.type === 'usage') {
      const reqModel = entry.model || null
      const row = rowOf(entry, entry.kind, entry.provider, entry.model, reqModel, entry.usage, null, null, omitted, windows)
      requests.push({ ...row, sessionId, entryId: reqIdOf(row.entryId) })
      continue
    }
    if (entry.type === 'compaction' && entry.usage !== undefined) {
      const row = rowOf(entry, 'compaction', currentProvider ?? '', currentModel ?? '', currentRequestedModel, entry.usage, null, null, omitted, windows)
      requests.push({ ...row, sessionId, entryId: reqIdOf(row.entryId) })
      continue
    }
    if (entry.type === 'branch_summary' && entry.usage !== undefined) {
      const row = rowOf(entry, 'summary', currentProvider ?? '', currentModel ?? '', currentRequestedModel, entry.usage, null, null, omitted, windows)
      requests.push({ ...row, sessionId, entryId: reqIdOf(row.entryId) })
    }
  }

  return {
    requests,
    prompts,
    tools: [...toolBuckets.values()],
    skills: [...skillBuckets.values()],
    active: [...activeBuckets.values()],
    thinkingLevel,
    lastTs
  }
}

export function extractUsage(sessionId: string, entries: readonly SessionEntry[], windows: Record<string, number>): UsageRequestRow[] {
  return extractSessionUsage(sessionId, entries, windows).requests
}
