/**
 * MCP Apps 宿主契约（docs/模块/MCPApps.md & docs/计划/插件座实现.md §5）：标准 MCP Apps 2026-01-26
 * 的宿主侧窄投影。全部方法**仅壳内**（主窗口经 main/ipc/mcp-apps.ts 调度；沙箱代理经 Main 转发），
 * 不进 renderer 通用代理、不进 HTTP/WS；事件只发向持有活实例的主窗口。
 *
 * 三层分离：标准协议（ui:// 资源、`_meta.ui.resourceUri`、visibility、ui/initialize 握手、双向工具）
 * 不依赖任何 Cogent 专有 manifest；产品扩展（`_meta["com.cogent/instanceId"]`、surfaces）以能力位宣告；
 * 沙箱 origin / 大小上限 / MIME 白名单属宿主策略。
 */
import type { McpToolAnnotations } from './mcp'

export const MCP_APPS_SANDBOX_SCHEME = 'cogent-sandbox'

export type McpAppLaunchMode = 'tool-result' | 'surface' | 'file-route'
export interface McpAppResourceCsp { resourceDomains?: string[]; connectDomains?: string[]; allowWasm?: boolean }

/** 活面板实例句柄（Host 权威；renderer/沙箱只拿到 instanceId + token + generation） */
export interface McpAppsInstanceHandle {
  instanceId: string
  windowId: number
  docGen: number
  /** 草稿期绑定 draftId，bindDraft 时原子迁移为真实 sessionId */
  sessionId: string
  serverName: string
  generation: number
  sandboxId: string
  resourceUri: string
  pluginId?: string
  launchMode: McpAppLaunchMode
  /** 工作区外 / 快照文件经 FileLeaseBridge 签发的短命只读令牌 */
  grantHandle?: string
  /** 页面握手后登记的页面工具（模型→页面 app__* 工具的目录） */
  pageTools: McpAppsPageTool[]
}

export interface McpAppsPageTool {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: McpToolAnnotations
}

export interface McpAppsPrepareParams {
  projectId?: string
  windowId: number
  docGen: number
  sessionId: string
  serverName: string
  resourceUri: string
  launchMode: McpAppLaunchMode
  pluginId?: string
  surfaceId?: string
  /** file-route：工作区内文件 lease（Host 核验 lease 存活且归属窗口） */
  fileLeaseId?: string
  /** 传给页面 ui/initialize 的初始工具输入（tool-result 模式为触发工具的 arguments） */
  toolInput?: Record<string, unknown>
}

export interface McpAppsPrepareResult {
  officeReferences?: true
  initialToolInput?: Record<string, unknown>
  resourceCsp?: McpAppResourceCsp
  initialToolResult?: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }
  instanceId: string
  generation: number
  sandboxId: string
  /** 沙箱代理经 Main 转发时的票据（与 instanceId + generation 一起核验） */
  token: string
  resourceUri: string
  serverName: string
  protocolVersion: string
  hostCapabilities: { experimental: Record<string, object> }
  /** 初始 HTML（Host 已按大小上限读取）；Main 缓存并经 cogent-sandbox:// 供给 */
  html: string
}

export interface McpAppsCloseParams { instanceId: string; generation?: number; reason?: 'tab-close' | 'reload' | 'disable' | 'rebind' | 'host-shutdown' }

export interface McpAppsCallToolParams {
  requestId?: string
  instanceId: string
  token: string
  generation: number
  /** 当前 server 的原始工具名（跨服务一律拒绝） */
  toolName: string
  args: Record<string, unknown>
}

export interface McpAppsReadResourceParams { instanceId: string; token: string; generation: number; uri: string }

export interface McpAppsReadResourceResult { contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }

export interface McpAppsPageToolsSyncParams { instanceId: string; token: string; generation: number; tools: McpAppsPageTool[] }

export interface McpAppsPageToolRespondParams {
  instanceId: string
  generation: number
  requestId: string
  result?: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }
  error?: string
}

export interface McpAppsBindDraftParams { instanceId: string; sessionId: string }

export interface McpAppsBindDraftResult { ok: true; generation: number }

/** Host 注入 tools/call 的 _meta（页面不可伪造；session_id 为 Host 权威） */
export interface McpAppsToolMeta {
  session_id: string
  'com.cogent/instanceId': string
  'com.cogent/generation': number
}

export interface McpAppsMethods {
  'mcpApps.prepare': { params: McpAppsPrepareParams; result: McpAppsPrepareResult }
  'mcpApps.close': { params: McpAppsCloseParams; result: { ok: true } }
  'mcpApps.bindDraft': { params: McpAppsBindDraftParams; result: McpAppsBindDraftResult }
  'mcpApps.callTool': { params: McpAppsCallToolParams; result: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean } }
  'mcpApps.cancel': { params: { instanceId: string; token: string; generation: number; requestId: string }; result: { ok: true } }
  'mcpApps.readResource': { params: McpAppsReadResourceParams; result: McpAppsReadResourceResult }
  'mcpApps.pageTools.sync': { params: McpAppsPageToolsSyncParams; result: { ok: true } }
  'mcpApps.pageTool.respond': { params: McpAppsPageToolRespondParams; result: { ok: true } }
}

/** 单张图片像素/字节上限（决定 38：返回图片块须经当前模型原生识图模态校验） */
export const MCP_APP_IMAGE_MAX_BYTES = 8 * 1024 * 1024
export const MCP_APP_IMAGE_MAX_PIXELS = 40_000_000
/** 单资源 8 MiB / HTML 16 MiB（宿主策略，显式与规范解耦） */
export const MCP_APP_RESOURCE_MAX_BYTES = 8 * 1024 * 1024
export const MCP_APP_HTML_MAX_BYTES = 16 * 1024 * 1024

/** 资源类型与参数白名单（Host/壳共用）；拒未知二进制，脚本/WASM执行另受沙箱CSP约束。 */
const RESOURCE_MIME_ALLOWLIST = /^(?:text\/(?:plain|html|markdown|css|csv|javascript|xml)|application\/(?:json|javascript|pdf|wasm|vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|presentationml\.presentation|spreadsheetml\.sheet))|image\/(?:png|jpeg|gif|webp|svg\+xml)|font\/[a-z0-9.-]+|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/i
const MIME_PARAMETERS = /^(?:\s*;\s*[a-z0-9!#$%&'*+.^_`|~-]+\s*=\s*(?:[a-z0-9!#$%&'*+.^_`|~-]+|"(?:[^"\\]|\\[\x20-\x7e])*"))*\s*$/i
export function isAllowedMcpAppMimeType(mimeType: string): boolean {
  if (mimeType.length > 512 || /[^\x20-\x7e]/.test(mimeType)) return false
  const semicolon = mimeType.indexOf(';')
  const essence = (semicolon < 0 ? mimeType : mimeType.slice(0, semicolon)).trim()
  return RESOURCE_MIME_ALLOWLIST.test(essence) && (semicolon < 0 || MIME_PARAMETERS.test(mimeType.slice(semicolon)))
}

export interface McpAppsEvents {
  'mcpApps.pageTool.cancel': { instanceId: string; generation: number; requestId: string }
  /** Host → 持有实例的主窗口：模型调用页面工具，等待 pageTool.respond */
  'mcpApps.pageTool.call': { instanceId: string; generation: number; requestId: string; toolName: string; args: Record<string, unknown> }
  /** Host → 页面：模型发起的服务工具结果（_meta.ui.resourceUri 命中本实例）或页面 callServerTool 的结果回传 */
  'mcpApps.toolResult': { instanceId: string; generation: number; requestId?: string; toolInput?: Record<string, unknown>; result: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean } }
  'mcpApps.closed': { instanceId: string; generation: number; reason: McpAppsCloseParams['reason'] }
}
