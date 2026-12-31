/** 原生联网运行时契约与 M0 预算常量（docs/计划/原生WebSearch与WebFetch方案.md）。 */
import type { WebFetchScope, WebResultStatus } from '../../../protocol'

export const WEB_FETCH_TOOL_NAME = 'web_fetch'
export const LOCAL_HTTP_FETCH_PROVIDER_ID = 'local-http'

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

export type WebCallerKind = 'desktop' | 'headless-stdio' | 'restricted'

/**
 * ready() 使用的同步就绪上下文：只读配置、调用主体与端口快照状态，不发网络探测请求。
 */
export interface WebReadinessContext {
  readonly callerKind: WebCallerKind
  readonly nativeWebEnabled: boolean
  readonly envDisabled: boolean
  readonly desktopMode: boolean
  readonly portSnapshotReady: boolean
}

/**
 * Host 在执行前构造的不可变调用上下文，模型参数无法覆盖调用主体或预算。
 */
export interface WebCallContext {
  readonly sessionId: string
  readonly callerKind: WebCallerKind
  readonly allowSpill: boolean
  readonly canReadSpill: boolean
  readonly hostRoot: string
  readonly isAuthorized: () => boolean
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

/** 启动环境可强制关闭原生联网（优先于持久化配置，但不能放宽主体权限）。 */
export function isNativeWebEnvDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.COGENT_NATIVE_WEB?.trim().toLowerCase()
  return flag === '0' || flag === 'false' || env.COGENT_DISABLE_NATIVE_WEB === '1'
}

/** 无头独立 stdio 仅在显式启动配置下开放原生联网。 */
export function isHeadlessNativeWebEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COGENT_HEADLESS_NATIVE_WEB === '1'
}
