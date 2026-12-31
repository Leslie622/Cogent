/** 普通浏览器的桌面窄合同；网页只得到 Chromium，绝不接触此 IPC 或 Host SDK。 */
import type { BrowserReferenceMethods, BrowserReferenceEvent } from './reference'
export const BROWSER_CHANNEL = { request: 'cogent:browser:request', event: 'cogent:browser:event' } as const

export interface BrowserHistoryEntry { url: string; title: string }
export interface BrowserHistory { entries: BrowserHistoryEntry[]; index: number }
export interface BrowserState {
  scopeId: string
  tabId: string
  lease: string
  generation: number
  referenceView?: string
  url: string
  title: string
  favicon: string | null
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  zoom: number
  error: string | null
  crashed: boolean
  active: boolean
  held: boolean
  privateGroupId?: string
  profileId?: string
  ephemeral?: boolean
  localFile?: string
  viewport?: { width: number; height: number } | null
}
export interface BrowserReservation {
  lease: string
  partition: string
  bootstrapUrl: string
  state: BrowserState
}
export interface BrowserCloseResult { closed: boolean; keepMounted: boolean }
export type BrowserPermissionDecision = 'ask' | 'allow' | 'deny'
export interface BrowserSitePermission { origin: string; permission: string; mediaTypes?: Array<'audio' | 'video'>; decision: BrowserPermissionDecision }
export interface BrowserDownload {
  id: string
  tabId: string
  name: string
  received: number
  total: number
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  paused: boolean
  path: string
}
export interface BrowserPreviewTarget { leaseId: string }
export interface BrowserScreenshot { id: string; path: string; name: string; base64: string }
type Lease = { lease: string }
export interface BrowserMethods extends BrowserReferenceMethods {
  reserve: { params: { scopeId: string; tabId: string; privateGroupId?: string; profileId?: string; ephemeral?: boolean }; result: BrowserReservation }
  attach: { params: Lease & { webContentsId: number }; result: BrowserState }
  navigate: { params: Lease & { url: string }; result: BrowserState }
  back: { params: Lease; result: BrowserState }
  forward: { params: Lease; result: BrowserState }
  reload: { params: Lease; result: BrowserState }
  stop: { params: Lease; result: BrowserState }
  visibility: { params: Lease & { active: boolean }; result: BrowserState }
  close: { params: Lease; result: BrowserCloseResult }
  release: { params: Lease; result: void }
  find: { params: Lease & { text: string; forward?: boolean; findNext?: boolean }; result: void }
  zoom: { params: Lease & { factor: number }; result: BrowserState }
  history: { params: Lease; result: { entries: BrowserHistoryEntry[]; index: number } }
  goTo: { params: Lease & { index: number }; result: BrowserState }
  preferences: { params: Lease & { search?: 'bing' | 'google' | 'duckduckgo' }; result: { search: 'bing' | 'google' | 'duckduckgo' } }
  restore: { params: Lease & { entries: BrowserHistoryEntry[]; index: number }; result: BrowserState }
  permissions: { params: Lease; result: BrowserSitePermission[] }
  permission: { params: Lease & BrowserSitePermission; result: void }
  downloads: { params: Lease; result: BrowserDownload[] }
  download: { params: Lease & { id: string; action: 'cancel' | 'pause' | 'resume' | 'open' | 'reveal' }; result: void }
  clearData: { params: Lease & { all: boolean }; result: void }
  external: { params: Lease; result: void }
  preview: { params: Lease & { source: BrowserPreviewTarget; pickRoot?: boolean }; result: BrowserState }
  promptReply: { params: Lease & { requestId: string; value: string | null }; result: void }
  screenshot: { params: Lease; result: BrowserScreenshot }
  screenshotReveal: { params: Lease & { id: string }; result: void }
}
export type BrowserMethod = keyof BrowserMethods
export type BrowserEvent =
  | BrowserReferenceEvent
  | { type: 'state'; scopeId: string; tabId: string; state: BrowserState }
  | { type: 'open'; scopeId: string; tabId: string; newTabId?: string; url: string; background: boolean; privateGroupId?: string }
  | { type: 'shortcut'; lease: string; scopeId: string; tabId: string; command: 'new' | 'close' | 'next' | 'previous' | 'address' | 'find' | 'reopen' }
  | { type: 'download'; scopeId: string; tabId: string; download: BrowserDownload }
  | { type: 'released'; scopeId: string; tabId: string; lease: string }
  | { type: 'find'; lease: string; scopeId: string; tabId: string; matches: number; active: number }
  | { type: 'prompt'; lease: string; scopeId: string; tabId: string; requestId: string; kind?: 'prompt' | 'alert' | 'confirm' | 'authentication'; message: string; defaultValue: string }
  | { type: 'prompt-cancel'; lease: string; scopeId: string; tabId: string; requestId: string }

const LOOPBACK_ADDRESS = /^(?:(?:[a-z\d-]+\.)*localhost|127(?:\.\d+){0,3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i
const DOMAIN_ADDRESS = /^(?:[^\s/:@]+\.)+[^\s/:@]+(?::\d+)?(?:[/?#]|$)/
const SCHEME_PREFIX = /^[a-z][a-z\d+.-]*:/i

function webAddress(address: string): string {
  return new URL(address).href
}

/** 仅用于历史、观察摘要与日志展示：抹掉 URL 内嵌账密，不影响真实导航。 */
export function stripUrlCredentials(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    if (!url.username && !url.password) return rawUrl
    url.username = ''
    url.password = ''
    return url.href
  } catch {
    return rawUrl
  }
}

const SENSITIVE_QUERY_KEYS = [
  'access_token', 'token', 'auth_token', 'id_token', 'refresh_token', 'oauth_token',
  'ticket', 'code', 'secret', 'client_secret', 'password', 'passwd', 'pwd', 'pass',
  'apikey', 'api_key', 'access_key', 'secret_key', 'private_key', 'key',
  'sig', 'signature', 'x-amz-signature', 'x-amz-security-token', 'x-amz-credential',
  'x-goog-signature', 'x-goog-credential',
  'auth', 'authorization', 'jwt', 'bearer', 'proxy_auth',
  'session', 'sessionid', 'session_id', 'sid', 'cookie', 'csrf', 'csrftoken', 'xsrf'
] as const
const SENSITIVE_QUERY_KEY_SET = new Set<string>(SENSITIVE_QUERY_KEYS)
const SENSITIVE_KEY_PATTERN = SENSITIVE_QUERY_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
const SENSITIVE_HASH_REGEX = new RegExp(`(^|[&?])(?:${SENSITIVE_KEY_PATTERN})=[^&#]*`, 'gi')
const SENSITIVE_FALLBACK_REGEX = new RegExp(`([?&#](?:${SENSITIVE_KEY_PATTERN})=)[^&#\\s]+`, 'gi')

/** 判断 URL 是否包含内嵌账密或敏感 query/hash 参数，供查询隐私校验复用敏感键表。 */
export function hasSensitiveUrlParts(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    if (url.username !== '' || url.password !== '') return true
    for (const key of url.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEY_SET.has(key.toLowerCase())) return true
    }
    if (url.hash && url.hash.includes('=')) {
      SENSITIVE_HASH_REGEX.lastIndex = 0
      return SENSITIVE_HASH_REGEX.test(url.hash.slice(1))
    }
    return false
  } catch {
    SENSITIVE_FALLBACK_REGEX.lastIndex = 0
    return SENSITIVE_FALLBACK_REGEX.test(rawUrl)
  }
}

/** 抹掉 URL 内嵌账密及敏感 query/hash 参数（如 IM3 的 access_token、签名与密钥参数），仅供展示、模型回读与诊断输出，不影响真实请求。 */
export function stripUrlSensitiveQuery(rawUrl: string): string {
  const scrubbed = stripUrlCredentials(rawUrl)
  try {
    const url = new URL(scrubbed)
    let queryChanged = false
    for (const key of [...new Set(url.searchParams.keys())]) {
      if (SENSITIVE_QUERY_KEY_SET.has(key.toLowerCase())) {
        url.searchParams.delete(key)
        queryChanged = true
      }
    }
    let hashChanged = false
    if (url.hash && url.hash.includes('=')) {
      const hashBody = url.hash.slice(1)
      const strippedHash = hashBody.replace(SENSITIVE_HASH_REGEX, (_m, sep: string) => sep)
      hashChanged = strippedHash !== hashBody
      if (hashChanged) {
        const nextHash = strippedHash.replace(/^&+|&+(?=&)|&+$/g, '')
        url.hash = nextHash ? `#${nextHash}` : ''
      }
    }
    return queryChanged || hashChanged ? url.href : scrubbed
  } catch {
    return scrubbed.replace(SENSITIVE_FALLBACK_REGEX, '$1[已隐藏]')
  }
}

/** 仅解析为 http(s) 网址，供工具打开/导航使用；纯句子明确报错而不回退搜索。 */
export function normalizeBrowserOpenUrl(value: string): string {
  const input = value.trim()
  if (!input || /\s/.test(input)) throw new Error('网址格式无效，请提供域名或 http(s) 完整地址')
  if (LOOPBACK_ADDRESS.test(input)) return webAddress(`http://${input}`)
  if (SCHEME_PREFIX.test(input)) {
    const url = new URL(input)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('此地址协议不能在浏览器中打开')
    return webAddress(url.href)
  }
  if (DOMAIN_ADDRESS.test(input)) return webAddress(`https://${input}`)
  throw new Error('网址格式无效，请提供域名或 http(s) 完整地址')
}

/** 地址栏与恢复共用；显式未知协议不能悄悄变成搜索或交给操作系统。 */
export function browserAddress(value: string, search = 'https://www.bing.com/search?q='): string {
  const input = value.trim()
  if (!input) return 'about:blank'
  if (LOOPBACK_ADDRESS.test(input)) return webAddress(`http://${input}`)
  if (DOMAIN_ADDRESS.test(input)) return webAddress(`https://${input}`)
  if (SCHEME_PREFIX.test(input)) {
    const url = new URL(input)
    if (!['http:', 'https:'].includes(url.protocol) && input !== 'about:blank') throw new Error('此地址协议不能在浏览器中打开')
    return webAddress(url.href)
  }
  return search + encodeURIComponent(input)
}

/** 判断 URL 是否指向 IM3 主窗口壳页（app/main/index.html），供主进程发现与渲染层预览标题共用。 */
export function isIm3MainShellUrl(rawUrl: string): boolean {
  return rawUrl.replace(/\\/g, '/').toLowerCase().includes('/app/main/index.html')
}

/** HistoryEntry.pageState 含表单值，必须逐项白名单投影后再交客户端存储。 */
export function publicBrowserHistory(entries: readonly BrowserHistoryEntry[]): BrowserHistoryEntry[] {
  return entries.filter(entry => /^https?:/i.test(entry.url)).map(entry => ({ url: stripUrlCredentials(entry.url), title: entry.title }))
}
