/** 原生联网工具的展示与诊断最小化脱敏 helper（不影响真实请求）。 */
import { stripUrlSensitiveQuery } from '../../../shared/browser'
import type { WebToolResult } from '../../../protocol'

export function sanitizeWebUrl(rawUrl: string): string {
  return stripUrlSensitiveQuery(rawUrl).slice(0, 2_048)
}

const TEXT_URL_RE = /https?:\/\/[^\s<>"'\u0000-\u001f)\]}，。；：、！？“”‘’]+/gi
const TRAILING_PUNCT_RE = /[.,;:!?]+$/

/** 对文本内嵌的 http(s) URL 做敏感查询参数与凭据脱敏，保留普通文本与句末标点。 */
export function redactSensitiveUrlsInText(text: string): string {
  return text.replace(TEXT_URL_RE, (raw) => {
    const trailingMatch = TRAILING_PUNCT_RE.exec(raw)
    const trailing = trailingMatch?.[0] ?? ''
    const core = trailing === '' ? raw : raw.slice(0, -trailing.length)
    return `${stripUrlSensitiveQuery(core)}${trailing}`
  })
}

export function sanitizeWebToolArgs(args: unknown): { url?: string; queryCount?: number; hasDomainFilter?: boolean; omitted?: string } {
  if (typeof args !== 'object' || args === null) return { omitted: 'invalid-args' }
  const rec = args as { url?: unknown; queries?: unknown; allowed_domains?: unknown; blocked_domains?: unknown }
  if (typeof rec.url === 'string') return { url: sanitizeWebUrl(rec.url) }
  if (Array.isArray(rec.queries)) {
    const hasDomainFilter = (Array.isArray(rec.allowed_domains) && rec.allowed_domains.length > 0)
      || (Array.isArray(rec.blocked_domains) && rec.blocked_domains.length > 0)
    return {
      queryCount: rec.queries.length,
      ...(hasDomainFilter && { hasDomainFilter: true }),
      omitted: 'web-search-queries-minimized'
    }
  }
  return { omitted: 'web-args-minimized' }
}

/** 从工具结果 details.webResult 提取有界脱敏诊断字段，正文与原始响应头永不入 inspect。 */
export function extractWebResult(result: unknown): WebToolResult | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const details = (result as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const candidate = (details as { webResult?: unknown }).webResult
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const record = candidate as Record<string, unknown>
  if ((record.kind !== 'fetch' && record.kind !== 'search') || typeof record.provider !== 'string' || typeof record.target !== 'string') {
    return undefined
  }
  const status = record.status
  if (status !== 'ok' && status !== 'partial' && status !== 'empty' && status !== 'error' && status !== 'blocked') {
    return undefined
  }
  return {
    kind: record.kind,
    provider: record.provider,
    target: sanitizeWebUrl(record.target),
    status,
    ...(typeof record.httpStatus === 'number' && { httpStatus: record.httpStatus }),
    ...(record.scope === 'public' || record.scope === 'private' || record.scope === 'loopback' ? { scope: record.scope } : {}),
    ...(record.sourceTruncated === true && { sourceTruncated: true }),
    ...(record.inlineTruncated === true && { inlineTruncated: true }),
    ...(record.spilled === true && { spilled: true }),
    ...(typeof record.reason === 'string' && { reason: redactSensitiveUrlsInText(record.reason).slice(0, 200) }),
    ...(typeof record.queryCount === 'number' && Number.isInteger(record.queryCount) && record.queryCount >= 0 && { queryCount: record.queryCount }),
    ...(typeof record.executedQueries === 'number' && Number.isInteger(record.executedQueries) && record.executedQueries >= 0 && { executedQueries: record.executedQueries }),
    ...(typeof record.serverSearchCount === 'number' && Number.isInteger(record.serverSearchCount) && record.serverSearchCount >= 0 && { serverSearchCount: record.serverSearchCount }),
    ...(typeof record.serverSearchCountMissing === 'number' && Number.isInteger(record.serverSearchCountMissing) && record.serverSearchCountMissing > 0 && { serverSearchCountMissing: record.serverSearchCountMissing }),
    ...(typeof record.serverSearchSuccessCount === 'number' && Number.isInteger(record.serverSearchSuccessCount) && record.serverSearchSuccessCount >= 0 && { serverSearchSuccessCount: record.serverSearchSuccessCount }),
    ...(typeof record.serverSearchSuccessCountMissing === 'number' && Number.isInteger(record.serverSearchSuccessCountMissing) && record.serverSearchSuccessCountMissing > 0 && { serverSearchSuccessCountMissing: record.serverSearchSuccessCountMissing }),
    ...(record.partialFailure === true && { partialFailure: true }),
    ...(typeof record.unexecutedCount === 'number' && Number.isInteger(record.unexecutedCount) && record.unexecutedCount >= 0 && { unexecutedCount: record.unexecutedCount }),
    ...(Array.isArray(record.sources) && {
      sources: record.sources
        .filter((s): s is { url: string; title?: string } => typeof s === 'object' && s !== null && typeof (s as { url?: unknown }).url === 'string')
        .slice(0, 20)
        .map((s) => ({
          url: sanitizeWebUrl(s.url),
          ...(typeof s.title === 'string' && { title: redactSensitiveUrlsInText(s.title).slice(0, 120) })
        }))
    })
  }
}

export function sanitizeWebToolResultForInspect(result: unknown, isError: boolean): Record<string, unknown> {
  const web = extractWebResult(result)
  if (web === undefined) return { isError, omitted: '网页工具正文不入 inspect' }
  return {
    isError,
    kind: web.kind,
    provider: web.provider,
    target: web.target,
    status: web.status,
    ...(web.httpStatus !== undefined && { httpStatus: web.httpStatus }),
    ...(web.scope !== undefined && { scope: web.scope }),
    ...(web.sourceTruncated && { sourceTruncated: true }),
    ...(web.inlineTruncated && { inlineTruncated: true }),
    ...(web.spilled && { spilled: true }),
    ...(web.reason !== undefined && { reason: web.reason }),
    ...(web.queryCount !== undefined && { queryCount: web.queryCount }),
    ...(web.executedQueries !== undefined && { executedQueries: web.executedQueries }),
    ...(web.serverSearchCount !== undefined && { serverSearchCount: web.serverSearchCount }),
    ...(web.serverSearchCountMissing !== undefined && { serverSearchCountMissing: web.serverSearchCountMissing }),
    ...(web.serverSearchSuccessCount !== undefined && { serverSearchSuccessCount: web.serverSearchSuccessCount }),
    ...(web.serverSearchSuccessCountMissing !== undefined && { serverSearchSuccessCountMissing: web.serverSearchSuccessCountMissing }),
    ...(web.partialFailure && { partialFailure: true }),
    ...(web.unexecutedCount !== undefined && { unexecutedCount: web.unexecutedCount }),
    omitted: '网页正文不入 inspect'
  }
}

const WEB_TOOL_NAMES = new Set(['web_fetch', 'web_search'])
const OMITTED_WEB_RESULT_TEXT = '[网页工具结果已从观测记录中脱敏]'
const OMITTED_WEB_ARGS_DELTA = '[网页工具参数已从观测记录中脱敏]'

/** 脱敏 turn.completed / subagentTurn 中 AssistantMessage.content 里的网页工具调用参数，不修改原对象。 */
export function sanitizeWebTurnSnapshotForInspect<T extends { content?: ReadonlyArray<{ type: string; name?: string; arguments?: unknown }> }>(snapshot: T): T {
  const content = snapshot.content
  if (content === undefined || !content.some((block) => block.type === 'toolCall' && typeof block.name === 'string' && WEB_TOOL_NAMES.has(block.name))) {
    return snapshot
  }
  return {
    ...snapshot,
    content: content.map((block) => {
      if (block.type === 'toolCall' && typeof block.name === 'string' && WEB_TOOL_NAMES.has(block.name)) {
        return { ...block, arguments: sanitizeWebToolArgs(block.arguments) }
      }
      return block
    })
  }
}

/**
 * 脱敏 api.stream 原始分片里的 web_fetch/web_search 调用参数（兼容跨分片拆开的查询串）：
 * 两遍扫描先收集所属分片槽位/调用 ID，再统一改写参数增量与完整参数，不修改原对象。
 */
export function sanitizeWebStreamChunksForInspect(chunks: readonly unknown[]): unknown[] {
  const anthropicWebIndices = new Set<number>()
  const openaiWebSlots = new Set<string>()
  const responsesWebItemIds = new Set<string>()
  const responsesWebOutputIndices = new Set<number>()
  const piWebContentIndices = new Set<number>()

  for (const chunk of chunks) {
    if (typeof chunk !== 'object' || chunk === null) continue
    const rec = chunk as Record<string, unknown>
    if (rec.type === 'content_block_start' && typeof rec.index === 'number') {
      const block = rec.content_block
      if (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_use') {
        const name = (block as { name?: unknown }).name
        if (typeof name === 'string' && WEB_TOOL_NAMES.has(name)) anthropicWebIndices.add(rec.index)
      }
    }
    if ((rec.type === 'response.output_item.added' || rec.type === 'response.output_item.done') && typeof rec.item === 'object' && rec.item !== null) {
      const item = rec.item as { type?: unknown; name?: unknown; id?: unknown }
      if (item.type === 'function_call' && typeof item.name === 'string' && WEB_TOOL_NAMES.has(item.name)) {
        if (typeof item.id === 'string') responsesWebItemIds.add(item.id)
        if (typeof rec.output_index === 'number') responsesWebOutputIndices.add(rec.output_index)
      }
    }
    if (Array.isArray(rec.choices)) {
      for (const rawChoice of rec.choices) {
        if (typeof rawChoice !== 'object' || rawChoice === null) continue
        const choice = rawChoice as { index?: unknown; delta?: { tool_calls?: unknown }; message?: { tool_calls?: unknown } }
        const choiceIndex = typeof choice.index === 'number' ? choice.index : 0
        const lists = [choice.delta?.tool_calls, choice.message?.tool_calls]
        for (const list of lists) {
          if (!Array.isArray(list)) continue
          for (const rawTc of list) {
            if (typeof rawTc !== 'object' || rawTc === null) continue
            const tc = rawTc as { index?: unknown; function?: { name?: unknown } }
            if (typeof tc.function?.name === 'string' && WEB_TOOL_NAMES.has(tc.function.name)) {
              openaiWebSlots.add(`${choiceIndex}:${typeof tc.index === 'number' ? tc.index : 0}`)
            }
          }
        }
      }
    }
    if ((rec.type === 'toolcall_start' || rec.type === 'toolcall_end') && typeof rec.contentIndex === 'number') {
      const toolCall = rec.toolCall
      if (typeof toolCall === 'object' && toolCall !== null && typeof (toolCall as { name?: unknown }).name === 'string' && WEB_TOOL_NAMES.has((toolCall as { name: string }).name)) {
        piWebContentIndices.add(rec.contentIndex)
      }
    }
  }

  const hasTracked = anthropicWebIndices.size > 0
    || openaiWebSlots.size > 0
    || responsesWebItemIds.size > 0
    || responsesWebOutputIndices.size > 0
    || piWebContentIndices.size > 0

  return chunks.map((chunk) => {
    if (typeof chunk !== 'object' || chunk === null) return chunk
    if (!hasTracked && !containsWebToolReference(chunk)) return chunk
    const rec = chunk as Record<string, unknown>
    // Anthropic SSE
    if (rec.type === 'content_block_start' && typeof rec.index === 'number' && anthropicWebIndices.has(rec.index) && typeof rec.content_block === 'object' && rec.content_block !== null) {
      const block = rec.content_block as Record<string, unknown>
      return { ...rec, content_block: { ...block, input: sanitizeWebToolArgs(block.input) } }
    }
    if (rec.type === 'content_block_delta' && typeof rec.index === 'number' && anthropicWebIndices.has(rec.index) && typeof rec.delta === 'object' && rec.delta !== null) {
      const delta = rec.delta as Record<string, unknown>
      if (delta.type === 'input_json_delta' || typeof delta.partial_json === 'string') {
        return { ...rec, delta: { ...delta, partial_json: OMITTED_WEB_ARGS_DELTA } }
      }
    }
    // OpenAI Responses SSE
    if ((rec.type === 'response.output_item.added' || rec.type === 'response.output_item.done') && typeof rec.item === 'object' && rec.item !== null) {
      const item = rec.item as Record<string, unknown>
      if (item.type === 'function_call' && typeof item.name === 'string' && WEB_TOOL_NAMES.has(item.name)) {
        return {
          ...rec,
          item: {
            ...item,
            arguments: typeof item.arguments === 'string' ? sanitizeToolInputString(item.arguments) : sanitizeWebToolArgs(item.arguments)
          }
        }
      }
    }
    if (rec.type === 'response.function_call_arguments.delta' || rec.type === 'response.function_call_arguments.done') {
      const matched = (typeof rec.item_id === 'string' && responsesWebItemIds.has(rec.item_id))
        || (typeof rec.output_index === 'number' && responsesWebOutputIndices.has(rec.output_index))
      if (matched) {
        return {
          ...rec,
          ...(typeof rec.delta === 'string' && { delta: OMITTED_WEB_ARGS_DELTA }),
          ...(typeof rec.arguments === 'string' && { arguments: sanitizeToolInputString(rec.arguments) })
        }
      }
    }
    if (rec.type === 'response.completed' || rec.type === 'response.done') {
      return sanitizeWebPayloadForInspect(rec)
    }
    // OpenAI Chat Completions SSE
    if (Array.isArray(rec.choices) && openaiWebSlots.size > 0) {
      const results = (rec.choices as unknown[]).map((rawChoice): { value: unknown; changed: boolean } => {
        if (typeof rawChoice !== 'object' || rawChoice === null) return { value: rawChoice, changed: false }
        const choice = rawChoice as Record<string, unknown>
        const choiceIndex = typeof choice.index === 'number' ? choice.index : 0
        const patchToolCalls = (rawList: unknown): { list: unknown; changed: boolean } => {
          if (!Array.isArray(rawList)) return { list: rawList, changed: false }
          const items = (rawList as unknown[]).map((rawTc): { value: unknown; changed: boolean } => {
            if (typeof rawTc !== 'object' || rawTc === null) return { value: rawTc, changed: false }
            const tc = rawTc as Record<string, unknown>
            const slot = `${choiceIndex}:${typeof tc.index === 'number' ? tc.index : 0}`
            if (!openaiWebSlots.has(slot) || typeof tc.function !== 'object' || tc.function === null) return { value: rawTc, changed: false }
            const fn = tc.function as Record<string, unknown>
            if (!('arguments' in fn)) return { value: rawTc, changed: false }
            return { value: { ...tc, function: { ...fn, arguments: OMITTED_WEB_ARGS_DELTA } }, changed: true }
          })
          return { list: items.map((item) => item.value), changed: items.some((item) => item.changed) }
        }
        const delta = typeof choice.delta === 'object' && choice.delta !== null ? choice.delta as Record<string, unknown> : undefined
        const message = typeof choice.message === 'object' && choice.message !== null ? choice.message as Record<string, unknown> : undefined
        const patchedDelta = delta !== undefined && Array.isArray(delta.tool_calls) ? patchToolCalls(delta.tool_calls) : undefined
        const patchedMessage = message !== undefined && Array.isArray(message.tool_calls) ? patchToolCalls(message.tool_calls) : undefined
        if (patchedDelta?.changed !== true && patchedMessage?.changed !== true) return { value: rawChoice, changed: false }
        return {
          value: {
            ...choice,
            ...(delta !== undefined && patchedDelta?.changed === true && { delta: { ...delta, tool_calls: patchedDelta.list } }),
            ...(message !== undefined && patchedMessage?.changed === true && { message: { ...message, tool_calls: patchedMessage.list } })
          },
          changed: true
        }
      })
      if (results.some((item) => item.changed)) return { ...rec, choices: results.map((item) => item.value) }
    }
    // pi 归一化流分片
    if (rec.type === 'toolcall_delta' && typeof rec.contentIndex === 'number' && piWebContentIndices.has(rec.contentIndex)) {
      return { ...rec, ...(typeof rec.delta === 'string' && { delta: OMITTED_WEB_ARGS_DELTA }) }
    }
    if (rec.type === 'toolcall_end' && typeof rec.contentIndex === 'number' && piWebContentIndices.has(rec.contentIndex) && typeof rec.toolCall === 'object' && rec.toolCall !== null) {
      const toolCall = rec.toolCall as Record<string, unknown>
      return { ...rec, toolCall: { ...toolCall, arguments: sanitizeWebToolArgs(toolCall.arguments) } }
    }
    // Google Gemini 等带内联 functionCall 的分片
    return sanitizeWebPayloadForInspect(rec)
  })
}

function sanitizeToolInputString(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw)
    return JSON.stringify(sanitizeWebToolArgs(parsed))
  } catch {
    return JSON.stringify({ omitted: 'web-args-minimized' })
  }
}

function containsWebToolReference(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === 'string') return value === 'web_fetch' || value === 'web_search'
  if (typeof value !== 'object' || value === null || seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some((item) => containsWebToolReference(item, seen))
  return Object.values(value).some((item) => containsWebToolReference(item, seen))
}

/**
 * 脱敏发送给模型的 api.request 观测副本中 web_fetch/web_search 的参数与结果正文；
 * 不修改原始 payload 对象，也不影响未涉及网页工具的普通请求。
 */
export function sanitizeWebPayloadForInspect(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || !containsWebToolReference(payload)) return payload
  const webCallIds = new Set<string>()
  // 第一遍先收集本请求内网页工具调用 ID，以兼容 OpenAI Completions / Responses 结果块仅带 ID 的形状。
  const collectIds = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return
    if (Array.isArray(node)) { for (const item of node) collectIds(item); return }
    const rec = node as Record<string, unknown>
    if (rec.type === 'tool_use' && typeof rec.name === 'string' && WEB_TOOL_NAMES.has(rec.name) && typeof rec.id === 'string') {
      webCallIds.add(rec.id)
    }
    if (rec.type === 'function_call' && typeof rec.name === 'string' && WEB_TOOL_NAMES.has(rec.name) && typeof rec.call_id === 'string') {
      webCallIds.add(rec.call_id)
    }
    if (Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        if (typeof tc !== 'object' || tc === null) continue
        const call = tc as { id?: unknown; function?: { name?: unknown } }
        if (typeof call.id === 'string' && typeof call.function?.name === 'string' && WEB_TOOL_NAMES.has(call.function.name)) {
          webCallIds.add(call.id)
        }
      }
    }
    for (const val of Object.values(rec)) collectIds(val)
  }
  collectIds(payload)

  const rewrite = (node: unknown): unknown => {
    if (typeof node !== 'object' || node === null) return node
    if (Array.isArray(node)) return node.map(rewrite)
    const rec = node as Record<string, unknown>
    // Anthropic tool_use / tool_result
    if (rec.type === 'tool_use' && typeof rec.name === 'string' && WEB_TOOL_NAMES.has(rec.name)) {
      return { ...rec, input: sanitizeWebToolArgs(rec.input) }
    }
    if (rec.type === 'tool_result' && typeof rec.tool_use_id === 'string' && webCallIds.has(rec.tool_use_id)) {
      return { ...rec, content: OMITTED_WEB_RESULT_TEXT }
    }
    // OpenAI Responses function_call / function_call_output
    if (rec.type === 'function_call' && typeof rec.name === 'string' && WEB_TOOL_NAMES.has(rec.name)) {
      return { ...rec, arguments: typeof rec.arguments === 'string' ? sanitizeToolInputString(rec.arguments) : sanitizeWebToolArgs(rec.arguments) }
    }
    if (rec.type === 'function_call_output' && typeof rec.call_id === 'string' && webCallIds.has(rec.call_id)) {
      return { ...rec, output: OMITTED_WEB_RESULT_TEXT }
    }
    // OpenAI Completions tool message
    if (rec.role === 'tool' && typeof rec.tool_call_id === 'string' && webCallIds.has(rec.tool_call_id)) {
      return { ...rec, content: OMITTED_WEB_RESULT_TEXT }
    }
    // Google Gemini functionCall / functionResponse
    if (typeof rec.functionCall === 'object' && rec.functionCall !== null) {
      const fc = rec.functionCall as { name?: unknown; args?: unknown }
      if (typeof fc.name === 'string' && WEB_TOOL_NAMES.has(fc.name)) {
        return { ...rec, functionCall: { ...fc, args: sanitizeWebToolArgs(fc.args) } }
      }
    }
    if (typeof rec.functionResponse === 'object' && rec.functionResponse !== null) {
      const fr = rec.functionResponse as { name?: unknown }
      if (typeof fr.name === 'string' && WEB_TOOL_NAMES.has(fr.name)) {
        return { ...rec, functionResponse: { ...fr, response: { omitted: OMITTED_WEB_RESULT_TEXT } } }
      }
    }
    const next: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(rec)) {
      if (key === 'tool_calls' && Array.isArray(val)) {
        next[key] = (val as unknown[]).map((tc): unknown => {
          if (typeof tc !== 'object' || tc === null) return tc
          const call = tc as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }
          if (typeof call.function?.name === 'string' && WEB_TOOL_NAMES.has(call.function.name)) {
            return {
              ...call,
              function: {
                ...call.function,
                arguments: typeof call.function.arguments === 'string' ? sanitizeToolInputString(call.function.arguments) : sanitizeWebToolArgs(call.function.arguments)
              }
            }
          }
          return tc
        })
      } else {
        next[key] = rewrite(val)
      }
    }
    return next
  }
  return rewrite(payload)
}
