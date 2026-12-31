/** core领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { ImSessionState } from './im-session'
import type { ModelCredential } from './credentials'


/** 协议版本：语义承诺 = 帧格式与既有 method 语义不变，新增能力走可选字段/新 method */
export const PROTOCOL_VERSION = 6

// ———— JSON-RPC 2.0 极简子集 ————

export interface RpcRequest {
  jsonrpc: '2.0'
  id: number | string
  method: string
  params?: unknown
}

export interface RpcResponse {
  jsonrpc: '2.0'
  id: number | string | null
  result?: unknown
  error?: RpcError
}

/** 事件（notification）：host → 宿主的单向推送，无 id、无应答 */
export interface RpcEvent {
  sequence?: number
  jsonrpc: '2.0'
  method: string
  params: unknown
}

export interface RpcError {
  code: number
  message: string
  data?: unknown
}

/** JSON-RPC 标准错误码（不自造语义） */
export const RpcErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603
} as const

/** 业务层可抛的错误：dispatch 捕获后转成 RpcError 帧 */
export class ProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
    this.name = 'ProtocolError'
  }
}

/** 任意异常 → RpcError（ProtocolError 保码，其余归 InternalError） */
export function toRpcError(error: unknown): RpcError {
  if (error instanceof ProtocolError) return { code: error.code, message: error.message }
  const message = error instanceof Error ? error.message : String(error)
  return { code: RpcErrorCode.InternalError, message }
}

// ———— 帧守卫：stdio 帧解析是宿主与服务共同的信任边界 ————

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isRpcRequest(frame: unknown): frame is RpcRequest {
  return (
    isObject(frame) &&
    frame.jsonrpc === '2.0' &&
    (typeof frame.id === 'number' || typeof frame.id === 'string') &&
    typeof frame.method === 'string'
  )
}

export function isRpcEvent(frame: unknown): frame is RpcEvent {
  return isObject(frame) && frame.jsonrpc === '2.0' && typeof frame.method === 'string' && !('id' in frame)
}

/** 工具的风险类别：审批策略按此分级（edit 属写类） */
export type ToolKind = 'read' | 'write' | 'edit' | 'exec' | 'network'

/**
 * 会话级权限模式：auto=全自动；ask=写类操作需确认；
 * autonomous=自主模式（已定稿：文件写
 * write/edit 信任放行，exec/network 风险类逐次询问 —— 之前无 exec/network
 * 工具时它只能是 ask 同义词，故一直置灰占位）。
 * 只读计划是正交开关（SessionSummary.planEnabled），不占档位 —— v3 起删
 * 'plan' 联合值（docs/模块/审批与权限.md）。
 */
export type PermissionMode = 'auto' | 'ask' | 'autonomous'

// ———— 方法映射：method 名 → 参数/结果 ————

export interface InitializeParams {
  /** 宿主标识，如 'cogent-main' / 'legacy-electron22' / 'smoke-test' */
  client: string
  /** 宿主实现的协议版本 */
  protocolVersion: number
  /**
   * stdio 宿主可在握手时注入凭据到引擎内存表。HTTP/WS 握手只读。
   * optional：老宿主/冒烟脚本可以不带；key 只在引擎内存存活，不落引擎侧磁盘。
   */
  credentials?: Record<string, ModelCredential>
  mcpOAuthStates?: Record<string, unknown>
  imSession?: ImSessionState
  /** stdio 宿主声明当前运行在 IM3 插件态，可按开关挂载 IM3 业务页操作能力。 */
  im3BrowserAvailable?: boolean
  /** stdio 宿主同步当前 IM3 操作开关实值（总开关 && IM3 子开关），用于联动 im3-guide 技能与提示词。 */
  im3BrowserEnabled?: boolean
  /** stdio 宿主在握手中传入主进程已登记的内部受保护端口快照（防桌面抓取访问隔离浏览器 CDP 等端口）。 */
  internalEndpoints?: import('./web').InternalEndpointsSnapshot
}

export interface InitializeResult {
  browserControlVersion?: 1
  browserActions?: import('./browser-control/contract').BrowserAction[]
  browserFeatures?: import('./browser-control/contract').BrowserFeature[]
  workspaceContextVersion?: 1
  workspaceReferenceSources?: import('./workspace-context/references').WorkspaceReferenceKind[]
  service: string
  /** 服务实现的协议版本 */
  protocolVersion: number
  /** 服务运行时的 Node 版本，宿主据此做版本守卫 */
  node: string
  /** HTTP 门实际监听端口（阶段 2b-2 起；未开门的老宿主/不开门时缺省） */
  httpPort?: number
}
