/**
 * DeepSeek 官方托管搜索适配器（M1a，参考 deepseek-harness 841f76d3c519 web-search-deepseek/src/provider.ts）：
 * - 旁路单发调用 https://api.deepseek.com/anthropic/v1/messages，不改动主对话工具声明或 pi 内核；
 * - 仅接受经过核实的 DeepSeek 官方通道与绑定凭据，拒绝任意重定向与域名过滤（官方不支持）；
 * - 复用 M0 的企业代理策略与 CONNECT 隧道，严格解析 web_search_tool_result 块，不把模型正文当作搜索证据；
 * - 单次辅助请求的 token 与 usage.server_tool_use.web_search_requests 通过回调单独入账（aux_web_search）。
 */
import type { Usage } from '@earendil-works/pi-ai'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { hasDeepSeekSearchAdapter } from '../../../shared/models/hosted-search'
import { buildProxyAuthHeader, resolveWebProxyPolicy, routeWebUrl } from './proxy'
import { redactSensitiveUrlsInText, sanitizeWebUrl } from './redact'
import { createTunnelHttpsAgent, openProxyTunnel, signalAbortError, unbracketHost } from './tunnel'
import {
  DEEPSEEK_SEARCH_PROVIDER_ID,
  WEB_FETCH_MAX_HEADER_BYTES,
  WEB_SEARCH_MAX_RESPONSE_BYTES,
  WEB_SEARCH_TIMEOUT_MS,
  type WebCallContext,
  type WebReadinessContext,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResponse,
  type WebSearchSource
} from './types'

export { DEEPSEEK_SEARCH_DEFAULT_MODEL, isOfficialDeepSeekBaseUrl } from '../../../shared/models/hosted-search'

export const DEEPSEEK_SEARCH_MESSAGES_ENDPOINT = 'https://api.deepseek.com/anthropic/v1/messages'
export const DEEPSEEK_SEARCH_API_VERSION = '2023-06-01'
export const DEEPSEEK_SEARCH_MAX_TOKENS = 4_096
export const DEEPSEEK_SEARCH_DEFAULT_MAX_USES = 5

const USER_AGENT = 'Cogent-WebSearch/1.0'
const SAFE_ERROR_CODE_RE = /^[a-z0-9_-]{1,40}$/i

const SAFE_TOOL_ERROR_MESSAGES = new Map<string, string>([
  ['too_many_requests', '请求过于频繁'],
  ['invalid_input', '搜索参数无效'],
  ['max_uses_exceeded', '单次请求服务端搜索次数已达上限'],
  ['query_too_long', '查询过长'],
  ['unavailable', '搜索服务暂不可用']
])

interface AnthropicCitation {
  readonly type?: string
  readonly url?: string | null
  readonly cited_text?: string | null
}

interface AnthropicSearchResultItem {
  readonly type?: string
  readonly url?: string
  readonly title?: string | null
  readonly snippet?: string | null
  readonly page_age?: string | null
}

interface AnthropicContentBlock {
  readonly type?: string
  readonly text?: string | null
  readonly citations?: readonly AnthropicCitation[]
  readonly content?: unknown
}

interface AnthropicUsage {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
  readonly server_tool_use?: {
    readonly web_search_requests?: number
    readonly tool_search?: number
  }
}

interface AnthropicMessagesResponse {
  readonly stop_reason?: string
  readonly content?: readonly AnthropicContentBlock[]
  readonly usage?: AnthropicUsage
}

interface AnthropicErrorEnvelope {
  readonly error?: { readonly type?: string; readonly code?: string } | string | null
  readonly type?: string
}

function scrubSearchReason(raw: string, secrets: readonly (string | undefined)[] = []): string {
  let text = raw
  for (const secret of secrets) {
    if (secret !== undefined && secret.length >= 4) {
      text = text.replaceAll(secret, '[已隐藏]')
    }
  }
  return redactSensitiveUrlsInText(text).slice(0, 200)
}

function formatSafeToolError(rawCode: unknown): string {
  const code = typeof rawCode === 'string' && SAFE_ERROR_CODE_RE.test(rawCode) ? rawCode : 'unknown'
  const hint = SAFE_TOOL_ERROR_MESSAGES.get(code)
  return hint !== undefined ? `${code}：${hint}` : '未知错误'
}

function formatHttpSearchError(status: number, body: string): string {
  let errorType: string | undefined
  try {
    const err = JSON.parse(body) as AnthropicErrorEnvelope
    const rawType = typeof err.error === 'object' && err.error !== null ? (err.error.type ?? err.error.code) : err.type
    if (typeof rawType === 'string' && SAFE_ERROR_CODE_RE.test(rawType)) errorType = rawType
  } catch { /* 非 JSON 错误体仅保留状态码 */ }
  if (status === 401 || errorType === 'authentication_error') return `DeepSeek 鉴权失败（HTTP ${status}），请检查 API Key`
  if (status === 403 || errorType === 'permission_error') return `DeepSeek 拒绝访问（HTTP ${status}），请检查账号权限`
  if (status === 429 || errorType === 'rate_limit_error') return `DeepSeek 搜索请求过于频繁（HTTP ${status}）`
  if (status === 400 || errorType === 'invalid_request_error') return `DeepSeek 搜索请求参数无效（HTTP ${status}）`
  if (status >= 500 || errorType === 'overloaded_error' || errorType === 'api_error') return `DeepSeek 搜索服务暂不可用（HTTP ${status}）`
  return `DeepSeek 搜索请求失败（HTTP ${status}）`
}

export function hasVerifiedSearchCost(
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined
): cost is { input: number; output: number; cacheRead: number; cacheWrite: number } {
  if (cost === undefined) return false
  if (!Number.isFinite(cost.input) || !Number.isFinite(cost.output) || !Number.isFinite(cost.cacheRead) || !Number.isFinite(cost.cacheWrite)) {
    return false
  }
  if (cost.input < 0 || cost.output < 0 || cost.cacheRead < 0 || cost.cacheWrite < 0) return false
  return cost.input > 0 || cost.output > 0
}

function citationSnippets(blocks: readonly AnthropicContentBlock[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const block of blocks) {
    if (block.type !== 'text' || !Array.isArray(block.citations)) continue
    for (const rawCite of block.citations as readonly unknown[]) {
      if (typeof rawCite !== 'object' || rawCite === null) continue
      const cite = rawCite as AnthropicCitation
      if (typeof cite.url === 'string' && cite.url.length > 0 && typeof cite.cited_text === 'string' && cite.cited_text.length > 0 && !map.has(cite.url)) {
        map.set(cite.url, cite.cited_text)
      }
    }
  }
  return map
}

function sanitizeSourceUrl(raw: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  return sanitizeWebUrl(parsed.href)
}

function parseNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function buildUsage(
  raw: AnthropicUsage | undefined,
  price: { input: number; output: number; cacheRead: number; cacheWrite: number }
): Usage | undefined {
  const input = parseNonNegInt(raw?.input_tokens)
  const output = parseNonNegInt(raw?.output_tokens)
  const cacheRead = raw?.cache_read_input_tokens === undefined ? 0 : parseNonNegInt(raw.cache_read_input_tokens)
  const cacheWrite = raw?.cache_creation_input_tokens === undefined ? 0 : parseNonNegInt(raw.cache_creation_input_tokens)
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined
  const costInput = (input / 1_000_000) * price.input
  const costOutput = (output / 1_000_000) * price.output
  const costCacheRead = (cacheRead / 1_000_000) * price.cacheRead
  const costCacheWrite = (cacheWrite / 1_000_000) * price.cacheWrite
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: {
      input: costInput,
      output: costOutput,
      cacheRead: costCacheRead,
      cacheWrite: costCacheWrite,
      total: costInput + costOutput + costCacheRead + costCacheWrite,
      totalFromProvider: false
    }
  }
}

export function parseDeepSeekSearchResponse(payload: AnthropicMessagesResponse | null): {
  readonly ok: boolean
  readonly status: WebSearchResponse['status']
  readonly sources: readonly WebSearchSource[]
  readonly truncated: boolean
  readonly serverSearchCount?: number
  readonly serverSearchSuccessCount?: number
  readonly reason?: string
} {
  const blocks: readonly AnthropicContentBlock[] = Array.isArray(payload?.content)
    ? payload.content.filter((block) => typeof block === 'object' && block !== null)
    : []
  const resultBlocks = blocks.filter((block) => block.type === 'web_search_tool_result')
  const serverSearchCount = parseNonNegInt(payload?.usage?.server_tool_use?.web_search_requests)
  const serverSearchSuccessCount = parseNonNegInt(payload?.usage?.server_tool_use?.tool_search)
  const countFields = {
    ...(serverSearchCount !== undefined && { serverSearchCount }),
    ...(serverSearchSuccessCount !== undefined && { serverSearchSuccessCount })
  }
  if (resultBlocks.length === 0) {
    return {
      ok: false,
      status: 'error',
      sources: [],
      truncated: false,
      ...countFields,
      reason: 'DeepSeek 未返回结构化搜索结果块（已拒绝将模型文本作为搜索证据）'
    }
  }

  const snippets = citationSnippets(blocks)
  const seen = new Set<string>()
  const sources: WebSearchSource[] = []
  const toolErrors: string[] = []
  let malformed = false

  for (const block of resultBlocks) {
    const blockContent: unknown = block.content
    if (!Array.isArray(blockContent)) {
      if (typeof blockContent === 'object' && blockContent !== null) {
        const err = blockContent as { type?: unknown; error_code?: unknown }
        if (err.type === 'web_search_tool_result_error') {
          toolErrors.push(formatSafeToolError(err.error_code))
          continue
        }
      }
      malformed = true
      continue
    }
    for (const rawItem of blockContent as readonly unknown[]) {
      if (typeof rawItem !== 'object' || rawItem === null) { malformed = true; continue }
      const item = rawItem as AnthropicSearchResultItem
      if (item.type !== 'web_search_result' || typeof item.url !== 'string') { malformed = true; continue }
      const safeUrl = sanitizeSourceUrl(item.url)
      if (safeUrl === undefined) { malformed = true; continue }
      if (seen.has(safeUrl)) continue
      seen.add(safeUrl)
      const rawSnippet = typeof item.snippet === 'string' && item.snippet.length > 0 ? item.snippet : snippets.get(item.url)
      sources.push({
        url: safeUrl,
        ...(typeof item.title === 'string' && item.title.trim().length > 0 && { title: redactSensitiveUrlsInText(item.title.trim()).slice(0, 300) }),
        ...(typeof rawSnippet === 'string' && rawSnippet.trim().length > 0 && { snippet: redactSensitiveUrlsInText(rawSnippet.trim()) }),
        ...(typeof item.page_age === 'string' && item.page_age.trim().length > 0 && { publishedAt: redactSensitiveUrlsInText(item.page_age.trim()).slice(0, 64) })
      })
    }
  }

  if (malformed) toolErrors.push('搜索结果格式无效')
  if (sources.length === 0 && toolErrors.length > 0) {
    return {
      ok: false,
      status: 'error',
      sources: [],
      truncated: false,
      ...countFields,
      reason: `DeepSeek 搜索工具返回错误（${toolErrors.join('；')}）`
    }
  }

  const paused = payload?.stop_reason === 'pause_turn'
  const hitMaxTokens = payload?.stop_reason === 'max_tokens'
  const incomplete = paused || hitMaxTokens
  const incompleteReason = paused
    ? '搜索在服务端暂停，未取得完整结果'
    : hitMaxTokens
      ? '搜索辅助响应达到输出上限，未取得完整结果'
      : undefined
  if (sources.length === 0) {
    return {
      ok: true,
      status: incomplete ? 'partial' : 'empty',
      sources: [],
      truncated: incomplete,
      ...countFields,
      reason: incompleteReason ?? '未找到相关结果'
    }
  }

  const partial = toolErrors.length > 0 || incomplete
  const partialNotes: string[] = []
  if (toolErrors.length > 0) partialNotes.push(`部分搜索子调用失败（${toolErrors.join('；')}）`)
  if (incompleteReason !== undefined) partialNotes.push(incompleteReason)
  return {
    ok: true,
    status: partial ? 'partial' : 'ok',
    sources,
    truncated: partial,
    ...countFields,
    ...(partial && { reason: partialNotes.join('；') })
  }
}

async function readBoundedJson(res: IncomingMessage, signal: AbortSignal): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      res.destroy()
      done(() => reject(signalAbortError(signal)))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    res.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > WEB_SEARCH_MAX_RESPONSE_BYTES) {
        res.destroy()
        done(() => reject(new Error(`搜索响应超过 ${WEB_SEARCH_MAX_RESPONSE_BYTES / (1024 * 1024)} MiB 上限`)))
        return
      }
      chunks.push(chunk)
    })
    res.once('error', (error) => done(() => reject(error)))
    res.once('end', () => done(() => resolve(Buffer.concat(chunks).toString('utf8'))))
  })
}

async function postJson(
  endpoint: URL,
  headers: Record<string, string>,
  body: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  isAuthorized: () => boolean,
  onBeforeSend: () => void
): Promise<{ blocked: true } | { blocked: false; status: number; body: string }> {
  const proxyPolicy = resolveWebProxyPolicy(env)
  const route = routeWebUrl(proxyPolicy, endpoint)
  if (route.mode === 'error') throw new Error(route.reason)

  const targetHost = unbracketHost(endpoint.hostname)
  const targetPort = endpoint.port !== '' ? Number(endpoint.port) : (endpoint.protocol === 'https:' ? 443 : 80)
  const isHttps = endpoint.protocol === 'https:'

  const res = await (async (): Promise<IncomingMessage | undefined> => {
    if (route.mode === 'proxy' && isHttps) {
      const tlsSocket = await openProxyTunnel(endpoint, route.proxyUrl, signal)
      if (signal.aborted) {
        tlsSocket.destroy()
        throw signalAbortError(signal)
      }
      // 建隧期间配置或授权可能已变化，发送 POST 请求体前必须再次核验。
      if (!isAuthorized()) {
        tlsSocket.destroy()
        return undefined
      }
      const agent: HttpsAgent = createTunnelHttpsAgent(tlsSocket)
      return await new Promise<IncomingMessage>((resolve, reject) => {
        const req = httpsRequest({
          protocol: 'https:',
          hostname: targetHost,
          port: targetPort,
          path: `${endpoint.pathname}${endpoint.search}`,
          method: 'POST',
          headers,
          agent,
          maxHeaderSize: WEB_FETCH_MAX_HEADER_BYTES,
          signal
        }, (incoming) => {
          incoming.once('close', () => agent.destroy())
          resolve(incoming)
        })
        req.once('error', (error) => {
          agent.destroy()
          tlsSocket.destroy()
          reject(error)
        })
        onBeforeSend()
        req.end(body)
      })
    }

    if (route.mode === 'proxy' && !isHttps) {
      if (signal.aborted) throw signalAbortError(signal)
      if (!isAuthorized()) return undefined
      const isProxyHttps = route.proxyUrl.protocol === 'https:'
      const proxyHost = unbracketHost(route.proxyUrl.hostname)
      const proxyPort = route.proxyUrl.port !== '' ? Number(route.proxyUrl.port) : (isProxyHttps ? 443 : 80)
      const proxyAuth = buildProxyAuthHeader(route.proxyUrl)
      const requestFn = isProxyHttps ? httpsRequest : httpRequest
      return await new Promise<IncomingMessage>((resolve, reject) => {
        const req = requestFn({
          protocol: route.proxyUrl.protocol,
          hostname: proxyHost,
          port: proxyPort,
          path: endpoint.href,
          method: 'POST',
          headers: {
            ...headers,
            ...(proxyAuth !== undefined ? { 'proxy-authorization': proxyAuth } : {})
          },
          agent: false,
          maxHeaderSize: WEB_FETCH_MAX_HEADER_BYTES,
          signal,
          ...(isProxyHttps && isIP(proxyHost) === 0 ? { servername: proxyHost } : {})
        }, (incoming) => resolve(incoming))
        req.once('error', reject)
        onBeforeSend()
        req.end(body)
      })
    }

    if (signal.aborted) throw signalAbortError(signal)
    if (!isAuthorized()) return undefined
    const requestFn = isHttps ? httpsRequest : httpRequest
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const req = requestFn({
        protocol: endpoint.protocol,
        hostname: targetHost,
        port: targetPort,
        path: `${endpoint.pathname}${endpoint.search}`,
        method: 'POST',
        headers,
        agent: false,
        maxHeaderSize: WEB_FETCH_MAX_HEADER_BYTES,
        signal,
        ...(isHttps && isIP(targetHost) === 0 ? { servername: targetHost } : {})
      }, (incoming) => resolve(incoming))
      req.once('error', reject)
      onBeforeSend()
      req.end(body)
    })
  })()

  if (res === undefined) return { blocked: true }

  // 携带鉴权凭据的搜索请求拒绝跟随任何重定向，防止 API Key 泄漏到第三方主机。
  if (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400) {
    res.destroy()
    return { blocked: false, status: res.statusCode, body: '' }
  }
  const text = await readBoundedJson(res, signal)
  return { blocked: false, status: res.statusCode ?? 0, body: text }
}

export interface DeepSeekSearchProviderOptions {
  /** 测试注入用端点；生产缺省固定使用 DeepSeek 官方 Anthropic 兼容 Messages 端点。 */
  readonly endpoint?: string
  readonly env?: () => NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly maxUses?: number
  readonly maxTokens?: number
}

export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly id = DEEPSEEK_SEARCH_PROVIDER_ID
  readonly label = 'DeepSeek 官方托管搜索'
  readonly billingMode = 'token-only' as const

  private readonly endpointUrl: string
  private readonly readEnv: () => NodeJS.ProcessEnv
  private readonly timeoutMs: number
  private readonly maxUses: number
  private readonly maxTokens: number

  constructor(options: DeepSeekSearchProviderOptions = {}) {
    this.endpointUrl = options.endpoint ?? DEEPSEEK_SEARCH_MESSAGES_ENDPOINT
    this.readEnv = options.env ?? (() => process.env)
    this.timeoutMs = options.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS
    this.maxUses = options.maxUses ?? DEEPSEEK_SEARCH_DEFAULT_MAX_USES
    this.maxTokens = options.maxTokens ?? DEEPSEEK_SEARCH_MAX_TOKENS
  }

  ready(ctx: WebReadinessContext): boolean {
    if (ctx.envDisabled || !ctx.nativeWebEnabled) return false
    if (ctx.callerKind === 'restricted') return false
    if (ctx.desktopMode && !ctx.portSnapshotReady) return false
    if (ctx.hasProviderCredential !== true) return false
    if (ctx.hostedSearchAuthorized !== true) return false
    if (!ctx.model || ctx.model.supportsWebSearch === false || !hasDeepSeekSearchAdapter(ctx.model)) return false
    return typeof ctx.verifiedSearchModelId === 'string' && ctx.verifiedSearchModelId.length > 0
  }

  async search(input: WebSearchRequest, readiness: WebReadinessContext, ctx: WebCallContext, signal: AbortSignal): Promise<WebSearchResponse> {
    if (!this.ready(readiness) || !ctx.isAuthorized()) {
      return { ok: false, provider: this.id, status: 'blocked', dispatched: false, sources: [], truncated: false, reason: '当前通道未启用、未显式授权或无权使用 DeepSeek 官方托管搜索' }
    }
    if ((input.allowedDomains?.length ?? 0) > 0 || (input.blockedDomains?.length ?? 0) > 0) {
      return {
        ok: false,
        provider: this.id,
        status: 'blocked',
        dispatched: false,
        sources: [],
        truncated: false,
        reason: 'DeepSeek 官方托管搜索不支持 allowed_domains 或 blocked_domains 域名过滤，请移除过滤参数后重试'
      }
    }

    // 在任何异步操作前一次性快照凭据、已核实模型与定价，避免切换账号/通道或价格不明时发出请求。
    const provider = readiness.model?.provider
    const apiKey = provider !== undefined ? ctx.getCredential?.(provider) : undefined
    if (provider === undefined || apiKey === undefined || apiKey.length === 0) {
      return { ok: false, provider: this.id, status: 'blocked', dispatched: false, sources: [], truncated: false, reason: '未配置 DeepSeek API Key，无法执行托管搜索' }
    }
    const modelId = readiness.verifiedSearchModelId
    const modelCost = modelId !== undefined ? ctx.getModelCost?.(provider, modelId) : undefined
    if (modelId === undefined || !hasVerifiedSearchCost(modelCost)) {
      return { ok: false, provider: this.id, status: 'blocked', dispatched: false, sources: [], truncated: false, reason: '当前 DeepSeek 搜索辅助模型缺少已核实定价，已停止托管搜索' }
    }
    const endpoint = new URL(this.endpointUrl)

    const payloadBody = JSON.stringify({
      model: modelId,
      max_tokens: this.maxTokens,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: `Perform a web search for the query: ${input.query}` }]
      }],
      tools: [{
        type: 'web_search_20250305',
        name: 'web_search',
        max_uses: this.maxUses
      }],
      thinking: { type: 'disabled' }
    })

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new Error(`搜索请求超时（超过 ${Math.round(this.timeoutMs / 1000)} 秒）`)), this.timeoutMs)
    const combinedSignal = AbortSignal.any([signal, timeoutController.signal])
    const startedAt = Date.now()
    let dispatched = false

    try {
      combinedSignal.throwIfAborted()
      if (!ctx.isAuthorized()) {
        return { ok: false, provider: this.id, status: 'blocked', dispatched: false, sources: [], truncated: false, reason: '原生联网授权或通道已变化，搜索已取消' }
      }
      const response = await postJson(
        endpoint,
        {
          host: endpoint.host,
          'x-api-key': apiKey,
          'anthropic-version': DEEPSEEK_SEARCH_API_VERSION,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': USER_AGENT,
          'content-length': String(Buffer.byteLength(payloadBody, 'utf8'))
        },
        payloadBody,
        this.readEnv(),
        combinedSignal,
        () => this.ready(readiness) && ctx.isAuthorized(),
        () => { dispatched = true }
      )
      if (response.blocked) {
        return { ok: false, provider: this.id, status: 'blocked', dispatched: false, sources: [], truncated: false, reason: '原生联网授权或通道已变化，搜索已取消' }
      }
      const { status, body } = response

      if (status >= 300 && status < 400) {
        return { ok: false, provider: this.id, httpStatus: status, status: 'blocked', dispatched, sources: [], truncated: false, reason: `DeepSeek 搜索端点返回重定向（HTTP ${status}），已拒绝转发鉴权凭据` }
      }
      if (status < 200 || status >= 300) {
        return {
          ok: false,
          provider: this.id,
          httpStatus: status,
          status: 'error',
          dispatched,
          sources: [],
          truncated: false,
          reason: formatHttpSearchError(status, body)
        }
      }

      let parsed: AnthropicMessagesResponse | null
      try {
        parsed = JSON.parse(body) as AnthropicMessagesResponse | null
      } catch {
        return {
          ok: false,
          provider: this.id,
          httpStatus: status,
          status: 'error',
          dispatched,
          sources: [],
          truncated: false,
          reason: 'DeepSeek 搜索响应不是合法 JSON'
        }
      }

      const mapped = parseDeepSeekSearchResponse(parsed)
      ctx.recordSearchUsage?.({
        provider,
        model: modelId,
        usage: buildUsage(parsed?.usage, modelCost),
        serverSearchCount: mapped.serverSearchCount,
        serverSearchSuccessCount: mapped.serverSearchSuccessCount,
        durationMs: Date.now() - startedAt,
        status: mapped.status,
        resultCount: mapped.sources.length,
        reason: mapped.reason
      })
      return {
        ...mapped,
        provider: this.id,
        httpStatus: status,
        dispatched
      }
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, provider: this.id, status: 'error', dispatched, sources: [], truncated: false, reason: '搜索已取消' }
      }
      const message = timeoutController.signal.aborted
        ? signalAbortError(timeoutController.signal).message
        : error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        provider: this.id,
        status: 'error',
        dispatched,
        sources: [],
        truncated: false,
        reason: scrubSearchReason(message, [apiKey, input.query])
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
