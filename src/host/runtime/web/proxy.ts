/**
 * 网页抓取的代理分流纯函数（参考 deepseek-harness 841f76d3c519 util/http-proxy/src/policy.ts）：
 * - localhost、回环与可识别的本机网卡地址强制直连；
 * - 其余内网与公网均遵循 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY；
 * - 已显式配置但协议不受支持或无法解析的代理 slot 保留拒绝诊断，不静默回落直连。
 */
import { isLoopbackOrLocalHostname } from '../../../node/endpoint-policy'

const SUPPORTED_PROXY_PROTOCOLS = new Set(['http:', 'https:'])
const SOCKS_PROTOCOLS = new Set(['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])

export interface WebProxyPolicy {
  readonly httpProxy?: string
  readonly httpsProxy?: string
  readonly httpError?: string
  readonly httpsError?: string
  readonly noProxy: string
}

export type WebRouteDecision =
  | { readonly mode: 'direct'; readonly reason: 'local' | 'no_proxy' | 'none' }
  | { readonly mode: 'proxy'; readonly proxyUrl: URL }
  | { readonly mode: 'error'; readonly reason: string }

function readEnv(env: NodeJS.ProcessEnv, lower: string): { name: string; value: string } | undefined {
  for (const name of [lower, lower.toUpperCase()]) {
    const value = env[name]?.trim()
    if (value !== undefined && value !== '') return { name, value }
  }
  return undefined
}

type ProxySlot =
  | { readonly kind: 'accepted'; readonly value: string }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'absent' }

function parseProxySlot(entry: { name: string; value: string } | undefined): ProxySlot {
  if (entry === undefined) return { kind: 'absent' }
  let parsed: URL
  try {
    parsed = new URL(entry.value)
  } catch {
    return { kind: 'rejected', reason: `${entry.name} 不是合法的代理 URL（已拒绝，不静默直连）` }
  }
  if (SOCKS_PROTOCOLS.has(parsed.protocol)) {
    return { kind: 'rejected', reason: `${entry.name} 使用了暂不支持的 SOCKS 代理协议，请改用 http:// 或 https:// 代理` }
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    return { kind: 'rejected', reason: `${entry.name} 使用了不支持的代理协议 ${parsed.protocol}，请改用 http:// 或 https:// 代理` }
  }
  return { kind: 'accepted', value: entry.value }
}

function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']')
    if (close !== -1) {
      const rest = entry.slice(close + 1)
      const host = entry.slice(1, close)
      return rest.startsWith(':') ? { host, port: rest.slice(1) } : { host }
    }
  }
  const colon = entry.indexOf(':')
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1) {
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) }
  }
  return { host: entry }
}

export function bypassesNoProxy(noProxy: string, url: URL): boolean {
  if (noProxy === '') return false
  const rawHost = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  const zoneIndex = rawHost.indexOf('%')
  const host = zoneIndex >= 0 ? rawHost.slice(0, zoneIndex) : rawHost
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80'
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    const split = splitHostPort(entry)
    if (split.port !== undefined && split.port !== port) continue
    const candidate = split.host.replace(/^\*?\./, '').replace(/\.$/, '')
    if (candidate === '') continue
    if (host === candidate || host.endsWith(`.${candidate}`)) return true
  }
  return false
}

export function resolveWebProxyPolicy(env: NodeJS.ProcessEnv = process.env): WebProxyPolicy {
  const all = parseProxySlot(readEnv(env, 'all_proxy'))
  const http = parseProxySlot(readEnv(env, 'http_proxy'))
  const https = parseProxySlot(readEnv(env, 'https_proxy'))

  const allUrl = all.kind === 'accepted' ? all.value : undefined
  const httpProxy = http.kind === 'accepted' ? http.value : http.kind === 'absent' ? allUrl : undefined
  const httpError = http.kind === 'rejected' ? http.reason : (http.kind === 'absent' && all.kind === 'rejected' ? all.reason : undefined)

  const httpsProxy = https.kind === 'accepted'
    ? https.value
    : https.kind === 'absent'
      ? (allUrl ?? httpProxy)
      : undefined
  const httpsError = https.kind === 'rejected'
    ? https.reason
    : (https.kind === 'absent' && allUrl === undefined && all.kind === 'rejected' ? all.reason : undefined)

  return {
    ...(httpProxy !== undefined && { httpProxy }),
    ...(httpsProxy !== undefined && { httpsProxy }),
    ...(httpError !== undefined && { httpError }),
    ...(httpsError !== undefined && { httpsError }),
    noProxy: readEnv(env, 'no_proxy')?.value ?? ''
  }
}

export function routeWebUrl(policy: WebProxyPolicy, url: URL): WebRouteDecision {
  // 本机回环与可识别的本机网卡地址强制直连，避免被企业代理绕出本机或形成回环。
  if (isLoopbackOrLocalHostname(url.hostname)) return { mode: 'direct', reason: 'local' }
  if (bypassesNoProxy(policy.noProxy, url)) return { mode: 'direct', reason: 'no_proxy' }
  const slotError = url.protocol === 'https:' ? policy.httpsError : policy.httpError
  const proxyRaw = url.protocol === 'https:' ? policy.httpsProxy : policy.httpProxy
  if (slotError !== undefined) return { mode: 'error', reason: slotError }
  if (proxyRaw === undefined) return { mode: 'direct', reason: 'none' }
  return { mode: 'proxy', proxyUrl: new URL(proxyRaw) }
}

/** 构造仅发给代理服务器的 Basic Proxy-Authorization 请求头；绝不能转发给目标站点。 */
export function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined
  const user = decodeURIComponent(proxyUrl.username)
  const pass = decodeURIComponent(proxyUrl.password)
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
}
