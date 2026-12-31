/** 原生联网运行时契约与 M0/M1a 预算常量（docs/计划/原生WebSearch与WebFetch方案.md）。 */
import type { Usage } from '@earendil-works/pi-ai'
import type { WebFetchScope, WebResultStatus } from '../../../protocol'

export const WEB_FETCH_TOOL_NAME = 'web_fetch'
export const WEB_SEARCH_TOOL_NAME = 'web_search'
export const LOCAL_HTTP_FETCH_PROVIDER_ID = 'local-http'
export { DEEPSEEK_SEARCH_PROVIDER_ID } from '../../../shared/models/hosted-search'

export const WEB_FETCH_MAX_URL_CHARS = 2_048
export const WEB_FETCH_TIMEOUT_MS = 30_000
export const WEB_FETCH_MAX_HEADER_BYTES = 16 * 1024
export const WEB_FETCH_MAX_RAW_BYTES = 5 * 1024 * 1024
export const WEB_FETCH_MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024
export const WEB_FETCH_MAX_REDIRECTS = 5
export const WEB_FETCH_MAX_HTML_CHARS = 524_288
export const WEB_FETCH_MAX_INLINE_CHARS = 24_000
export const WEB_FETCH_SESSION_CONCURRENCY = 4
export const WEB_FETCH_HOST_CONCURRENCY = 16

export const WEB_SEARCH_MAX_QUERIES = 10
export const WEB_SEARCH_MAX_QUERY_CHARS = 300
export const WEB_SEARCH_MAX_DOMAINS = 20
export const WEB_SEARCH_DEFAULT_RESULTS = 5
export const WEB_SEARCH_MAX_RESULTS = 10
export const WEB_SEARCH_SUMMARY_MAX_CHARS = 800
export const WEB_SEARCH_BATCH_CONCURRENCY = 5
export const WEB_SEARCH_TIMEOUT_MS = 30_000
export const WEB_SEARCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
/** 自动化子任务防失控默认查询预算（跨续写/重激活累计不重置；待代表任务校准）。 */
export const SUBAGENT_WEB_SEARCH_QUERY_BUDGET = 20

export type WebCallerKind = 'desktop' | 'headless-stdio' | 'restricted'
export type WebSearchBillingMode = 'token-only' | 'per-search' | 'quota'

/**
 * ready() 使用的同步就绪上下文：只读配置、调用主体、当前通道与端口快照状态，不发网络探测请求。
 */
export interface WebReadinessContext {
  readonly callerKind: WebCallerKind
  readonly nativeWebEnabled: boolean
  readonly envDisabled: boolean
  readonly desktopMode: boolean
  readonly portSnapshotReady: boolean
  /** 当前会话生效的模型通道（用于托管搜索能力判定；抓取不依赖此字段） */
  readonly model?: {
    readonly provider: string
    readonly id: string
    readonly baseUrl?: string
    readonly api?: string
    readonly supportsWebSearch?: boolean
  }
  /** 当前通道是否已配置可用凭据（仅布尔位，不向 ready 传明文密钥） */
  readonly hasProviderCredential?: boolean
  /** 当前通道是否已由用户显式授权启用托管搜索（默认 false，不随总开关自动放行） */
  readonly hostedSearchAuthorized?: boolean
  /** 当前通道下已核实目录定价、可用作托管搜索辅助请求的模型 ID（缺失或无定价时停用） */
  readonly verifiedSearchModelId?: string
}

export interface WebSearchUsageRecord {
  readonly provider: string
  readonly model: string
  /** 未回报有效输入/输出 Token 时只保留观测，不向账本写入零费用。 */
  readonly usage?: Usage
  readonly serverSearchCount?: number
  readonly serverSearchSuccessCount?: number
  readonly durationMs: number
  readonly status: WebResultStatus
  readonly resultCount: number
  readonly reason?: string
}

export interface WebSearchBudgetPort {
  /** 在并发发送前原子预留最多 requested 条查询额度，返回实际获准条数。 */
  readonly reserve: (requested: number) => number
  /** 仅退还尚未发起网络请求的预留额度（已发出请求的超时/失败不退还）。 */
  readonly releaseUndispatched: (count: number) => void
}

/**
 * Host 在执行前构造的不可变调用上下文，模型参数无法覆盖调用主体、凭据绑定或预算。
 */
export interface WebCallContext {
  readonly sessionId: string
  readonly callerKind: WebCallerKind
  readonly allowSpill: boolean
  readonly canReadSpill: boolean
  readonly hostRoot: string
  readonly isAuthorized: () => boolean
  /** 搜索辅助请求凭据读取器（仅绑定当前通道，调用时一次快照） */
  readonly getCredential?: (providerId: string) => string | undefined
  /** 搜索辅助请求模型定价表读取器（缺失时不发出请求） */
  readonly getModelCost?: (providerId: string, modelId: string) => {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  } | undefined
  /** 单条辅助请求完成/失败后的用量入账与脱敏观测回调 */
  readonly recordSearchUsage?: (record: WebSearchUsageRecord) => void
  /** 自动化子任务独立查询预算（普通主会话缺省 = 无固定上限，靠循环软提醒） */
  readonly searchBudget?: WebSearchBudgetPort
}

export interface WebFetchRequest {
  readonly url: string
}

export interface WebFetchResponse {
  readonly ok: boolean
  readonly provider: string
  readonly finalUrl: string
  readonly status: WebResultStatus
  readonly httpStatus?: number
  readonly scope?: WebFetchScope
  readonly contentType?: string
  readonly title?: string
  readonly markdown?: string
  readonly sourceTruncated?: boolean
  readonly inlineTruncated?: boolean
  readonly spilled?: boolean
  readonly redirectUrl?: string
  readonly reason?: string
}

export interface WebFetchProvider {
  readonly id: string
  ready(ctx: WebReadinessContext): boolean
  fetch(input: WebFetchRequest, ctx: WebCallContext, signal: AbortSignal): Promise<WebFetchResponse>
}

export interface WebSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  readonly publishedAt?: string
}

export interface WebSearchRequest {
  readonly query: string
  readonly maxResults: number
  readonly allowedDomains?: readonly string[]
  readonly blockedDomains?: readonly string[]
}

export interface WebSearchResponse {
  readonly ok: boolean
  readonly provider: string
  readonly status: WebResultStatus
  readonly httpStatus?: number
  readonly sources: readonly WebSearchSource[]
  readonly truncated: boolean
  /** 供应商回执报告的服务端搜索尝试次数（如 DeepSeek web_search_requests） */
  readonly serverSearchCount?: number
  /** 供应商回执报告的服务端成功搜索次数（如 DeepSeek tool_search，≥1 结果） */
  readonly serverSearchSuccessCount?: number
  /** 本条查询是否实际已向网络发出请求（false = 发出前已拦截，可退还子任务预算） */
  readonly dispatched?: boolean
  readonly reason?: string
}

export interface WebSearchProvider {
  readonly id: string
  readonly label: string
  readonly billingMode: WebSearchBillingMode
  readonly backingMcp?: { readonly serverName: string; readonly qualifiedName: string }
  ready(ctx: WebReadinessContext): boolean
  search(input: WebSearchRequest, readiness: WebReadinessContext, ctx: WebCallContext, signal: AbortSignal): Promise<WebSearchResponse>
}

/** 启动环境可强制关闭原生联网（优先于持久化配置，但不能放宽主体权限）。 */
export function isNativeWebEnvDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.COGENT_NATIVE_WEB?.trim().toLowerCase()
  return flag === '0' || flag === 'false' || env.COGENT_DISABLE_NATIVE_WEB === '1'
}

/** 无头独立 stdio 仅在显式启动配置下开放原生联网。 */
export function isHeadlessNativeWebEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COGENT_HEADLESS_NATIVE_WEB === '1'
}
