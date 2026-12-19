/**
 * McpAppsOwner（docs/模块/MCPApps.md & docs/计划/插件座实现.md §5）：标准 MCP Apps 宿主的 Host 侧
 * 唯一所有者。绑定 `(windowId, docGen, sessionId, instanceId, serverName, generation)`，管理：
 * - 实例代次（关闭 / 换文档 / 禁用 / 重载 / 草稿转会话立即递增 generation，旧代次调用一律拒绝）；
 * - 初始 HTML 与受控 resources/read（当前服务资源、MIME 白名单、8 MiB / HTML 16 MiB 上限）；
 * - 页面→服务 callServerTool（app visibility + 决定 28 审批链 + Host 权威注入 `_meta`）；
 * - 模型→页面 app__* 页面工具（握手 tools/list 登记、list_changed 刷新、关闭撤销、图片模态守卫）；
 * - 模型发起的服务工具结果按 `_meta.ui.resourceUri` 路由到绑定实例（ontoolresult）。
 *
 * 不负责：沙箱 origin / CSP / 双 iframe（Electron main sandbox-protocol.ts）、审批矩阵（session.ts）。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { imageSize } from 'image-size'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult } from '@earendil-works/pi-mcp'
import type {
  McpAppsCloseParams, McpAppsInstanceHandle, McpAppsPageTool, McpAppsPrepareParams, McpAppsPrepareResult, McpToolAnnotations
} from '../../../protocol'
import { MCP_APP_HTML_MAX_BYTES, MCP_APP_IMAGE_MAX_BYTES, MCP_APP_IMAGE_MAX_PIXELS, MCP_APP_RESOURCE_MAX_BYTES } from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import { isRecord } from '../../../shared/guards'
import { OFFICE_VIEW_REPORT_TOOL } from '../../../shared/office-documents'
import type { McpRuntimeManager, McpRuntimeScope } from './runtime'
import type { FileLeaseBridge } from '../file-views/lease-bridge'

const officePlugins = new Set(['bundled:documents', 'bundled:pdf', 'bundled:presentations', 'bundled:spreadsheets'])

export interface McpAppsOwnerOptions {
  audit?: (kind: 'mcpApps.opened' | 'mcpApps.closed' | 'mcpApps.toolCall' | 'mcpApps.pageToolCall', sessionId: string, metadata: Record<string, string | number>) => void
  importCopy?: (sessionId: string, input: { name: string; bytes: Buffer }, signal: AbortSignal) => Promise<{ path: string; turnId: string }>
  scopeOfDraft?: (draftId: string, projectId?: string) => McpRuntimeScope
  ownsDraft: (sessionId: string, draftId: string) => boolean
  runtime: McpRuntimeManager
  leaseBridge: FileLeaseBridge
  notify: (method: 'mcpApps.pageTool.call' | 'mcpApps.pageTool.cancel' | 'mcpApps.toolResult' | 'mcpApps.closed', params: Record<string, unknown>) => void
  /** 会话 → MCP 作用域（cwd / projectId），页面调用与结果路由都按绑定会话求值 */
  scopeOfSession: (sessionId: string) => McpRuntimeScope | undefined
  /** 页面→服务工具的审批链（委托 SessionManager.decideApproval，与 mcp__ 同一矩阵） */
  authorizeServerTool: (sessionId: string, serverName: string, originalToolName: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ block: boolean; reason?: string }>
  /** 页面工具目录变化（登记 / 撤销）→ SessionManager 同步 pi 的 app__* 工具注册 */
  onPageToolsChanged: (sessionId: string, instanceId: string, generation: number, tools: McpAppsPageTool[]) => void
  pageToolTimeoutMs?: number
}

interface Instance extends McpAppsInstanceHandle {
  draftScope?: McpRuntimeScope
  catalogRevision: number
  controller: AbortController
  token: string
  resourceUri: string
  toolInput?: Record<string, unknown>
  closed: boolean
}

export interface PageToolMeta {
  qualifiedName: string
  sessionId: string
  instanceId: string
  generation: number
  serverName: string
  originalToolName: string
  annotations?: McpToolAnnotations
}

interface PendingPageCall {
  sessionId: string
  instanceId: string
  generation: number
  resolve: (result: CallToolResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  onAbort: () => void
  signal?: AbortSignal
}

export interface CallPageToolOptions { signal?: AbortSignal; modelSupportsImage: boolean; timeoutMs?: number }

function invalid(message: string): never { throw new ProtocolError(RpcErrorCode.InvalidParams, message) }

/** 图片块字节/像素上限（决定 38）：PNG/JPEG/GIF/WebP 头部解析尺寸，解析失败按超限拒绝 */
export function imageDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  try { const size = imageSize(bytes); return size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : undefined }
  catch { return undefined }
}

/** 决定 38 守卫：图片块超字节/像素上限拒绝；模型不识图时不得以 base64 文本伪装识图 */
export function guardImageContent(content: CallToolResult['content'], modelSupportsImage: boolean): CallToolResult['content'] {
  return content.map((block) => {
    if (block.type !== 'image' || !('data' in block) || typeof block.data !== 'string') return block
    if (block.data.length > Math.ceil(MCP_APP_IMAGE_MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(block.data)) invalid('图片编码非法或超过字节上限')
    const bytes = Buffer.from(block.data, 'base64')
    if (bytes.byteLength > MCP_APP_IMAGE_MAX_BYTES) throw new ProtocolError(RpcErrorCode.InvalidParams, `页面返回图片超过 ${MCP_APP_IMAGE_MAX_BYTES} 字节上限`)
    const dims = imageDimensions(bytes)
    if (dims === undefined || dims.width * dims.height > MCP_APP_IMAGE_MAX_PIXELS) throw new ProtocolError(RpcErrorCode.InvalidParams, '页面返回图片尺寸无法确认或超过像素上限')
    if (modelSupportsImage) return block
    return { type: 'text' as const, text: `[图片 ${dims.width}x${dims.height} ${block.mimeType} 已省略：当前模型不支持图片输入]` }
  })
}

export class McpAppsOwner {
  private readonly instances = new Map<string, Instance>()
  private readonly pageTools = new Map<string, PageToolMeta>()
  private readonly pending = new Map<string, PendingPageCall>()
  private readonly bySession = new Map<string, Set<string>>()
  private readonly recentResults = new Map<string, { result: CallToolResult; toolInput?: Record<string, unknown> }>()
  private readonly serverCalls = new Map<string, { instanceId: string; controller: AbortController }>()
  private readonly hostCapabilities = { experimental: { 'com.cogent/instanceId': {}, 'com.cogent/office-runtime': {} } }

  constructor(private readonly options: McpAppsOwnerOptions) {}

  live(instanceId: string): Instance | undefined {
    const instance = this.instances.get(instanceId)
    return instance === undefined || instance.closed ? undefined : instance
  }

  instancesOf(sessionId: string): McpAppsInstanceHandle[] {
    return [...(this.bySession.get(sessionId) ?? [])].flatMap((id) => {
      const instance = this.live(id)
      if (instance === undefined) return []
      const { token: _token, toolInput: _toolInput, closed: _closed, ...handle } = instance
      return [handle]
    })
  }

  private check(params: { instanceId: string; token?: string; generation?: number }): Instance {
    const instance = this.live(params.instanceId)
    if (instance === undefined) invalid('MCP App 实例不存在或已关闭')
    if (params.token !== undefined && params.token !== instance.token) invalid('MCP App 实例票据无效')
    if (params.generation !== undefined && params.generation !== instance.generation) invalid('MCP App 实例代次已失效')
    return instance
  }

  private scope(instance: Instance): McpRuntimeScope | undefined { return this.options.scopeOfSession(instance.sessionId) ?? instance.draftScope }

  /** 申请实例：核验服务在会话作用域内可达且声明了该 ui:// 资源，按上限读取初始 HTML */
  async prepare(params: McpAppsPrepareParams): Promise<McpAppsPrepareResult> {
    if (this.instances.size >= 64 || (this.bySession.get(params.sessionId)?.size ?? 0) >= 16) invalid('协同面板数量超过上限')
    if (typeof params.windowId !== 'number' || typeof params.docGen !== 'number' || typeof params.sessionId !== 'string' || params.sessionId.length === 0) invalid('mcpApps.prepare 需要 windowId/docGen/sessionId')
    const scope = this.options.scopeOfSession(params.sessionId) ?? (params.sessionId.startsWith('draft:')
      ? this.options.scopeOfDraft?.(params.sessionId.slice('draft:'.length), params.projectId) : undefined)
    if (scope === undefined) invalid('会话不存在')
    await this.options.runtime.ensureScope(scope)
    if (!this.options.runtime.hasUiResource(scope, params.serverName, params.resourceUri)) invalid(`MCP server "${params.serverName}" 未声明 UI 资源 ${params.resourceUri}（或未连接）`)
    const pluginId = this.options.runtime.pluginIdOfServer(scope, params.serverName)
    if (params.pluginId !== undefined && pluginId !== params.pluginId) invalid('面板插件身份与服务来源不符')
    const read = await this.options.runtime.readResourceBounded(scope, params.serverName, params.resourceUri, { maxBytes: MCP_APP_HTML_MAX_BYTES })
    const entry = read.contents.find(item => item.uri === params.resourceUri)
    if (entry?.mimeType?.replaceAll(' ', '') !== 'text/html;profile=mcp-app') invalid('UI 入口必须声明 text/html;profile=mcp-app')
    const html = 'text' in entry ? entry.text : ''
    const rawCsp = (entry as { _meta?: { ui?: { csp?: { resourceDomains?: unknown; connectDomains?: unknown; allowWasm?: unknown } } } })._meta?.ui?.csp
    const origins = (value: unknown): string[] => {
      if (value === undefined) return []
      if (!Array.isArray(value) || value.length > 16) invalid('UI 资源 CSP 域列表非法')
      return value.map(domain => {
        if (typeof domain !== 'string') invalid('UI CSP 域必须为 HTTPS origin')
        const url = new URL(domain)
        if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hostname.includes('*') || url.origin !== domain.replace(/\/$/, '')) invalid('UI CSP 仅允许显式 HTTPS origin')
        return url.origin
      })
    }
    if (rawCsp?.allowWasm !== undefined && typeof rawCsp.allowWasm !== 'boolean') invalid('UI CSP allowWasm 必须为 boolean')
    const resourceCsp = { resourceDomains: origins(rawCsp?.resourceDomains), connectDomains: origins(rawCsp?.connectDomains), allowWasm: rawCsp?.allowWasm === true }
    if (html.length === 0) invalid('UI 资源不是文本 HTML')
    const instanceId = randomUUID()
    let grantHandle: string | undefined
    if (params.fileLeaseId !== undefined) {
      try { grantHandle = this.options.leaseBridge.issue(instanceId, params.windowId, params.fileLeaseId).grantHandle }
      catch (error) { invalid(`文件租约不可用：${error instanceof Error ? error.message : String(error)}`) }
    }
    const instance: Instance = {
      instanceId, windowId: params.windowId, docGen: params.docGen, sessionId: params.sessionId,
      serverName: params.serverName, generation: 1, sandboxId: randomBytes(16).toString('hex'), token: randomBytes(18).toString('base64url'),
      resourceUri: params.resourceUri, launchMode: params.launchMode,
      ...(params.sessionId.startsWith('draft:') && { draftScope: scope }),
      ...(pluginId !== undefined && { pluginId }), ...(params.surfaceId !== undefined && { surfaceId: params.surfaceId }),
      ...(grantHandle !== undefined && { grantHandle }), ...(params.toolInput !== undefined && { toolInput: params.toolInput }),
      pageTools: [], controller: new AbortController(), catalogRevision: 0, closed: false
    }
    this.instances.set(instanceId, instance)
    const set = this.bySession.get(params.sessionId) ?? new Set<string>()
    set.add(instanceId); this.bySession.set(params.sessionId, set)
    const recent = this.recentResults.get(JSON.stringify([instance.sessionId, instance.serverName, instance.resourceUri]))
    let initialToolResult = recent?.result as unknown as McpAppsPrepareResult['initialToolResult']
    const initialToolInput = params.toolInput ?? recent?.toolInput
    if (grantHandle !== undefined) {
      const opener = this.options.runtime.appVisibleTool(scope, instance.serverName, 'open_document')
      if (opener === undefined || opener.annotations?.readOnlyHint !== true || opener.annotations.destructiveHint === true || instance.pluginId?.startsWith('bundled:') !== true) {
        this.close({ instanceId }); invalid('此面板未提供受控只读文件打开工具')
      }
      try {
        initialToolResult = await this.options.runtime.callToolWithMeta(scope, opener.qualifiedName, {}, {
          _meta: { session_id: instance.sessionId, 'com.cogent/instanceId': instanceId, 'com.cogent/generation': instance.generation,
            'com.cogent/file': { grantHandle, endpoint: this.options.leaseBridge.endpointUrl } }
        }, { sessionId: instance.sessionId, signal: instance.controller.signal }) as unknown as McpAppsPrepareResult['initialToolResult']
        if (initialToolResult?.isError === true) throw new Error(JSON.stringify(initialToolResult.content))
      } catch (error) { this.close({ instanceId }); throw error }
    }
    this.options.audit?.('mcpApps.opened', instance.sessionId, { instanceId, serverName: instance.serverName, generation: instance.generation })
    return {
      ...(instance.pluginId !== undefined && officePlugins.has(instance.pluginId) && { officeReferences: true as const }),
      ...(initialToolInput !== undefined && { initialToolInput }),
      ...(initialToolResult !== undefined && { initialToolResult }),
      resourceCsp,
      instanceId, generation: instance.generation, sandboxId: instance.sandboxId, token: instance.token,
      resourceUri: instance.resourceUri, serverName: instance.serverName,
      protocolVersion: this.options.runtime.protocolVersionOf(scope, params.serverName) ?? '2025-06-18', hostCapabilities: this.hostCapabilities, html
    }
  }

  close(params: McpAppsCloseParams): void {
    const instance = this.instances.get(params.instanceId)
    if (instance === undefined || instance.closed) return
    if (params.generation !== undefined && params.generation !== instance.generation) return
    instance.closed = true
    this.options.audit?.('mcpApps.closed', instance.sessionId, { instanceId: instance.instanceId, reason: params.reason ?? 'tab-close' })
    instance.controller.abort()
    for (const call of this.serverCalls.values()) if (call.instanceId === instance.instanceId) call.controller.abort()
    instance.generation++
    this.forgetPageTools(params.instanceId)
    this.options.leaseBridge.revoke(params.instanceId)
    this.rejectPending(params.instanceId, 'MCP App 实例已关闭')
    this.unindex(instance)
    this.instances.delete(params.instanceId)
    this.options.notify('mcpApps.closed', { instanceId: params.instanceId, generation: instance.generation, ...(params.reason !== undefined && { reason: params.reason }) })
    this.options.onPageToolsChanged(instance.sessionId, instance.instanceId, instance.generation, [])
  }

  closeSession(sessionId: string, reason: McpAppsCloseParams['reason'] = 'host-shutdown'): void {
    for (const instanceId of [...(this.bySession.get(sessionId) ?? [])]) this.close({ instanceId, reason })
  }

  invalidateUnavailable(): void {
    for (const instance of this.instances.values()) {
      const scope = this.scope(instance)
      if (scope === undefined || !this.options.runtime.hasUiResource(scope, instance.serverName, instance.resourceUri)) this.close({ instanceId: instance.instanceId, reason: 'disable' })
    }
  }

  /** 草稿转会话：原子迁移归属并递增代次（草稿期排队/挂起的调用随之失效），视图句柄保留 */
  async bindDraft(params: { instanceId: string; sessionId: string }): Promise<{ ok: true; generation: number }> {
    const instance = this.check({ instanceId: params.instanceId })
    if (instance.sessionId === params.sessionId && instance.draftScope === undefined) return { ok: true, generation: instance.generation }
    if (instance.draftScope === undefined || !this.options.ownsDraft(params.sessionId, instance.sessionId.slice('draft:'.length)))
      invalid('面板只可迁移到由原草稿创建的会话')
    const targetScope = this.options.scopeOfSession(params.sessionId)
    if (targetScope === undefined) invalid('目标会话不存在')
    const previousScope = this.scope(instance)
    if (previousScope?.projectId !== targetScope.projectId || previousScope?.cwd !== targetScope.cwd) { this.close({ instanceId: instance.instanceId, reason: 'rebind' }); invalid('面板所属项目已改变，请重新打开文件') }
    const previousSession = instance.sessionId
    this.rejectPending(instance.instanceId, '面板已迁移到新会话')
    for (const call of this.serverCalls.values()) if (call.instanceId === instance.instanceId) call.controller.abort()
    if (params.sessionId.length === 0) invalid('sessionId 不能为空')
    this.unindex(instance)
    delete instance.draftScope
    instance.sessionId = params.sessionId
    instance.generation++
    const set = this.bySession.get(params.sessionId) ?? new Set<string>()
    set.add(instance.instanceId); this.bySession.set(params.sessionId, set)
    this.syncPageToolSessions(instance)
    this.options.onPageToolsChanged(previousSession, instance.instanceId, instance.generation, [])
    this.options.onPageToolsChanged(instance.sessionId, instance.instanceId, instance.generation, instance.pageTools)
    if (instance.grantHandle !== undefined && instance.pluginId?.startsWith('bundled:') === true) {
      await this.options.runtime.ensureScope(targetScope)
      const tool = this.options.runtime.appVisibleTool(targetScope, instance.serverName, 'get_current_document')
      if (tool?.annotations?.readOnlyHint === true) await this.options.runtime.callToolWithMeta(targetScope, tool.qualifiedName, {}, { _meta: { session_id: instance.sessionId, 'com.cogent/instanceId': instance.instanceId, 'com.cogent/generation': instance.generation } }, { sessionId: instance.sessionId, signal: instance.controller.signal })
    }
    return { ok: true, generation: instance.generation }
  }

  private forgetPageTools(instanceId: string): void {
    for (const [qualifiedName, meta] of this.pageTools) if (meta.instanceId === instanceId) this.pageTools.delete(qualifiedName)
  }

  private unindex(instance: Instance): void {
    const ids = this.bySession.get(instance.sessionId)
    if (ids === undefined) return
    ids.delete(instance.instanceId)
    if (ids.size === 0) this.bySession.delete(instance.sessionId)
  }

  private rejectPending(instanceId: string, reason: string): void {
    for (const [id, call] of this.pending) if (call.instanceId === instanceId) {
      clearTimeout(call.timer)
      call.signal?.removeEventListener('abort', call.onAbort)
      this.pending.delete(id)
      this.options.notify('mcpApps.pageTool.cancel', { instanceId, generation: call.generation, requestId: id })
      call.reject(new Error(reason))
    }
  }

  private syncPageToolSessions(instance: Instance): void {
    for (const [qualifiedName, meta] of this.pageTools) if (meta.instanceId === instance.instanceId) this.pageTools.set(qualifiedName, { ...meta, sessionId: instance.sessionId, generation: instance.generation })
  }

  /** 页面握手 / list_changed：登记页面工具目录，撤销旧条目并通知会话侧重注册 pi 工具 */
  syncPageTools(params: { instanceId: string; token: string; generation: number; tools: McpAppsPageTool[] }): void {
    const instance = this.check(params)
    if (!Array.isArray(params.tools) || params.tools.length > 50) invalid('页面工具目录最多 50 条')
    const names = new Set<string>()
    for (const tool of params.tools) {
      if (!isRecord(tool) || typeof tool.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || !isRecord(tool.inputSchema)) invalid('页面工具形状非法')
      if (names.has(tool.name)) invalid(`页面工具重名：${tool.name}`)
      names.add(tool.name)
      if (tool.annotations !== undefined && !isRecord(tool.annotations)) invalid('页面工具 annotations 须为对象')
    }
    this.forgetPageTools(instance.instanceId)
    this.rejectPending(instance.instanceId, '页面工具目录已更新')
    instance.catalogRevision++
    instance.pageTools = params.tools
    for (const tool of params.tools) {
      const qualifiedName = this.qualifiedPageToolName(instance, tool.name)
      this.pageTools.set(qualifiedName, {
        qualifiedName, sessionId: instance.sessionId, instanceId: instance.instanceId, generation: instance.generation,
        serverName: instance.serverName, originalToolName: tool.name,
        ...(tool.annotations !== undefined && { annotations: tool.annotations })
      })
    }
    this.options.onPageToolsChanged(instance.sessionId, instance.instanceId, instance.generation, params.tools)
  }

  private qualifiedPageToolName(instance: Instance, tool: string): string {
    const server = instance.serverName.replace(/[^A-Za-z0-9_-]/g, '-').slice(-12)
    const name = tool.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 20)
    const identity = createHash('sha256').update(JSON.stringify([instance.instanceId, instance.catalogRevision, tool])).digest('hex').slice(0, 24)
    return `app__${server}__${name}_${identity}`
  }

  getPageToolMeta(sessionId: string, qualifiedName: string): PageToolMeta | undefined {
    const meta = this.pageTools.get(qualifiedName)
    if (meta === undefined || meta.sessionId !== sessionId) return undefined
    const instance = this.live(meta.instanceId)
    if (instance === undefined || instance.generation !== meta.generation) return undefined
    const scope = this.scope(instance)
    return scope === undefined || !this.options.runtime.hasUiResource(scope, instance.serverName, instance.resourceUri) ? undefined : meta
  }

  pageToolsOf(sessionId: string): PageToolMeta[] {
    return [...this.pageTools.values()].filter((meta) => meta.sessionId === sessionId && this.getPageToolMeta(sessionId, meta.qualifiedName) !== undefined)
  }

  /** 页面→服务：app visibility + 审批链 + Host 权威 _meta */
  callServerTool(params: { instanceId: string; token: string; generation: number; toolName: string; args: Record<string, unknown>; requestId?: string }, signal?: AbortSignal): Promise<{ content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }> {
    this.check(params)
    const controller = new AbortController()
    const key = JSON.stringify([params.instanceId, params.generation, params.requestId ?? randomUUID()])
    if (this.serverCalls.has(key)) invalid('面板请求标识重复')
    if (this.serverCalls.size >= 64) invalid('面板在途请求超过上限')
    this.serverCalls.set(key, { instanceId: params.instanceId, controller })
    return this.invokeServerTool(params, AbortSignal.any([controller.signal, ...(signal === undefined ? [] : [signal])])).finally(() => this.serverCalls.delete(key))
  }

  cancel(params: { instanceId: string; token: string; generation: number; requestId: string }): void {
    this.check(params)
    this.serverCalls.get(JSON.stringify([params.instanceId, params.generation, params.requestId]))?.controller.abort()
  }

  private async invokeServerTool(params: { instanceId: string; token: string; generation: number; toolName: string; args: Record<string, unknown> }, signal: AbortSignal): Promise<{ content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }> {
    const instance = this.check(params)
    if (!isRecord(params.args)) invalid('args 须为对象')
    signal = AbortSignal.any([instance.controller.signal, signal])
    const scope = this.scope(instance)
    if (scope === undefined) invalid('会话不存在')
    await this.options.runtime.ensureScope(scope)
    const tool = this.options.runtime.appVisibleTool(scope, instance.serverName, params.toolName)
    if (tool === undefined) invalid(`工具 "${params.toolName}" 不存在或对页面不可见（跨服务调用一律拒绝）`)
    const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true
    // 内置文件视图报告只更新该实例的内存位置和选区，点击、切页与回跳都会触发。
    const viewReport = readOnly && tool.name === OFFICE_VIEW_REPORT_TOOL && instance.grantHandle !== undefined &&
      instance.pluginId !== undefined && officePlugins.has(instance.pluginId) &&
      this.options.runtime.pluginIdOfServer(scope, instance.serverName) === instance.pluginId
    if (instance.draftScope !== undefined) {
      if (!readOnly) invalid('请先发送消息创建会话，再执行面板写入操作')
    } else if (!viewReport) {
      const verdict = await this.options.authorizeServerTool(instance.sessionId, instance.serverName, tool.name, params.args, signal)
      if (verdict.block) invalid(verdict.reason ?? '页面工具调用被拒绝')
    }
    signal.throwIfAborted()
    this.check(params) // 审批挂起期间实例可能已关闭/换代
    this.options.audit?.('mcpApps.toolCall', instance.sessionId, { instanceId: instance.instanceId, serverName: instance.serverName, tool: tool.name })
    if (tool.name === 'import_copy' && instance.grantHandle !== undefined && instance.pluginId?.startsWith('bundled:') === true) {
      if (this.options.importCopy === undefined) invalid('工作区副本导入未装配')
      const input = await this.options.leaseBridge.readAll(instance.grantHandle, instance.instanceId, signal)
      this.check(params)
      const imported = await this.options.importCopy(instance.sessionId, input, signal)
      return { content: [{ type: 'text', text: `已导入工作区副本：${imported.path}` }], structuredContent: imported }
    }
    const result = await this.options.runtime.callToolWithMeta(scope, tool.qualifiedName, params.args, {
      _meta: { 'com.cogent/instanceId': instance.instanceId, 'com.cogent/generation': instance.generation, session_id: instance.sessionId }
    }, { sessionId: instance.sessionId, signal })
    if (Buffer.byteLength(JSON.stringify(result)) > MCP_APP_RESOURCE_MAX_BYTES) invalid('面板工具结果超过 8 MiB')
    this.check(params)
    return result as unknown as { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }
  }

  async readResource(params: { instanceId: string; token: string; generation: number; uri: string }): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }> {
    const instance = this.check(params)
    if (instance.grantHandle !== undefined && instance.pluginId?.startsWith('bundled:') === true && params.uri !== instance.resourceUri) {
      let uri: URL
      try { uri = new URL(params.uri) } catch { invalid('办公文档资源地址非法') }
      if (!uri.pathname.startsWith(`/${instance.instanceId}/`)) invalid('办公文档资源不属于此面板实例')
    }
    const scope = this.scope(instance)
    if (scope === undefined) invalid('会话不存在')
    const result = await this.options.runtime.readResourceBounded(scope, instance.serverName, params.uri, { maxBytes: params.uri === instance.resourceUri ? MCP_APP_HTML_MAX_BYTES : MCP_APP_RESOURCE_MAX_BYTES }, { sessionId: instance.sessionId, signal: instance.controller.signal })
    this.check(params)
    return { contents: result.contents.map((item) => ({ uri: item.uri, ...(item.mimeType !== undefined && { mimeType: item.mimeType }), ...('text' in item && typeof item.text === 'string' ? { text: item.text } : {}), ...('blob' in item && typeof item.blob === 'string' ? { blob: item.blob } : {}) })) }
  }

  /** 模型→页面：登记活实例元信息后发事件，等待 pageTool.respond（超时 / 中止 / 代次失效均拒绝） */
  callPageTool(sessionId: string, qualifiedName: string, args: Record<string, unknown>, options: CallPageToolOptions): Promise<CallToolResult> {
    const meta = this.getPageToolMeta(sessionId, qualifiedName)
    if (meta === undefined) return Promise.reject(new Error(`页面工具 "${qualifiedName}" 没有运行中的实例`))
    const requestId = randomUUID()
    this.options.audit?.('mcpApps.pageToolCall', sessionId, { instanceId: meta.instanceId, tool: meta.originalToolName, generation: meta.generation })
    return new Promise<CallToolResult>((resolve, reject) => {
      const onAbort = (): void => { this.pending.delete(requestId); clearTimeout(timer); this.options.notify('mcpApps.pageTool.cancel', { instanceId: meta.instanceId, generation: meta.generation, requestId }); reject(new DOMException('Aborted', 'AbortError')) }
      const timer = setTimeout(() => { this.pending.delete(requestId); options.signal?.removeEventListener('abort', onAbort); this.options.notify('mcpApps.pageTool.cancel', { instanceId: meta.instanceId, generation: meta.generation, requestId }); reject(new Error(`页面工具 "${meta.originalToolName}" 响应超时`)) }, options.timeoutMs ?? this.options.pageToolTimeoutMs ?? 120_000)
      this.pending.set(requestId, { sessionId, instanceId: meta.instanceId, generation: meta.generation, resolve, reject, timer, onAbort, ...(options.signal !== undefined && { signal: options.signal }) })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.signal?.aborted) { onAbort(); return }
      this.options.notify('mcpApps.pageTool.call', { instanceId: meta.instanceId, generation: meta.generation, requestId, toolName: meta.originalToolName, args })
    }).then((result) => ({ ...result, content: guardImageContent(result.content, options.modelSupportsImage) }))
  }

  respondPageTool(params: { instanceId: string; token: string; generation: number; requestId: string; result?: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }; error?: string }): void {
    this.check(params)
    const call = this.pending.get(params.requestId)
    if (call === undefined || call.instanceId !== params.instanceId || call.generation !== params.generation) invalid('页面工具调用不存在或已结束')
    this.pending.delete(params.requestId)
    clearTimeout(call.timer)
    call.signal?.removeEventListener('abort', call.onAbort)
    if (params.error !== undefined) { call.reject(new Error(params.error)); return }
    if (params.result === undefined || !Array.isArray(params.result.content)) { call.reject(new Error('页面工具结果形状非法')); return }
    let content: CallToolResult['content']
    try {
      if (Buffer.byteLength(JSON.stringify(params.result)) > MCP_APP_RESOURCE_MAX_BYTES) throw new Error('页面工具结果超过 8 MiB')
      content = CallToolResultSchema.omit({ structuredContent: true }).passthrough().parse(params.result).content
    } catch (error) { call.reject(error instanceof Error ? error : new Error(String(error))); return }
    call.resolve({ content, ...(params.result.structuredContent !== undefined && { structuredContent: params.result.structuredContent }), ...(params.result.isError === true && { isError: true }) })
  }

  /** 模型发起的服务工具结果 → 按 _meta.ui.resourceUri 路由到绑定该资源的活实例（ontoolresult） */
  routeToolResult(sessionId: string, serverName: string, resourceUri: string | undefined, result: CallToolResult, toolInput?: Record<string, unknown>): void {
    if (resourceUri === undefined) return
    if (Buffer.byteLength(JSON.stringify({ result, toolInput })) > MCP_APP_RESOURCE_MAX_BYTES) return
    const key = JSON.stringify([sessionId, serverName, resourceUri])
    this.recentResults.delete(key)
    this.recentResults.set(key, { result, ...(toolInput !== undefined && { toolInput }) })
    if (this.recentResults.size > 32) this.recentResults.delete(this.recentResults.keys().next().value!)
    for (const instanceId of this.bySession.get(sessionId) ?? []) {
      const instance = this.live(instanceId)
      if (instance === undefined || instance.serverName !== serverName || instance.resourceUri !== resourceUri) continue
      const target = result._meta?.['com.cogent/instanceId']
      if (typeof target === 'string' && target !== instanceId) continue
      this.options.notify('mcpApps.toolResult', { instanceId, generation: instance.generation, ...(toolInput !== undefined && { toolInput }), result })
    }
  }

  dispose(reason: McpAppsCloseParams['reason'] = 'host-shutdown'): void {
    this.recentResults.clear()
    for (const instanceId of [...this.instances.keys()]) this.close({ instanceId, reason })
  }
}
