/** mcpApps 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import type { McpAppsBindDraftParams, McpAppsCallToolParams, McpAppsCloseParams, McpAppsPageToolRespondParams, McpAppsPageToolsSyncParams, McpAppsPrepareParams, McpAppsPrepareResult, McpAppsReadResourceParams } from '../../protocol'
import {
  ProtocolError,
  RpcErrorCode
} from '../../protocol'
import type { RuntimeRpcContext } from './context'
export function createMcpAppsRpc(context: Pick<RuntimeRpcContext, "mcpApps">) {
  const { mcpApps } = context


  /** mcpApps.*（仅壳内）：参数形状在此唯一一次显式收窄，owner 只消费已收窄的值 */
  const mcpAppsScope = (value: unknown): { instanceId: string; token?: string; generation?: number } => {
    const p = value as Partial<{ instanceId: unknown; token: unknown; generation: unknown }> | null | undefined
    if (typeof p?.instanceId !== 'string' || p.instanceId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.* 需要 { instanceId: string }')
    if (p.token !== undefined && typeof p.token !== 'string') throw new ProtocolError(RpcErrorCode.InvalidParams, 'token 必须是 string')
    if (p.generation !== undefined && (!Number.isInteger(p.generation) || (p.generation as number) < 0)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'generation 必须是非负整数')
    return { instanceId: p.instanceId, ...(p.token !== undefined && { token: p.token }), ...(p.generation !== undefined && { generation: p.generation as number }) }
  }

  const argsRecord = (value: unknown, label: string): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ProtocolError(RpcErrorCode.InvalidParams, `${label} 必须是对象`)
    return value as Record<string, unknown>
  }

  async function handleMcpAppsPrepare(params: unknown): Promise<McpAppsPrepareResult> {
    const p = params as Partial<McpAppsPrepareParams> | null | undefined
    if (typeof p?.windowId !== 'number' || !Number.isInteger(p.windowId) || typeof p.docGen !== 'number' || typeof p.sessionId !== 'string' || p.sessionId.length === 0
      || typeof p.serverName !== 'string' || p.serverName.length === 0 || typeof p.resourceUri !== 'string' || !/^ui:\/\//.test(p.resourceUri)
      || (p.launchMode !== 'tool-result' && p.launchMode !== 'surface' && p.launchMode !== 'file-route')) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.prepare 需要 { windowId, docGen, sessionId, serverName, resourceUri(ui://), launchMode }')
    }
    if (p.toolInput !== undefined) argsRecord(p.toolInput, 'toolInput')
    return mcpApps.prepare({
      ...(p.projectId !== undefined && { projectId: typeof p.projectId === 'string' ? p.projectId : (() => { throw new ProtocolError(RpcErrorCode.InvalidParams, 'projectId 必须为 string') })() }),
      windowId: p.windowId, docGen: p.docGen, sessionId: p.sessionId, serverName: p.serverName, resourceUri: p.resourceUri, launchMode: p.launchMode,
      ...(p.pluginId !== undefined && { pluginId: p.pluginId }), ...(p.surfaceId !== undefined && { surfaceId: p.surfaceId }),
      ...(p.fileLeaseId !== undefined && { fileLeaseId: p.fileLeaseId }), ...(p.toolInput !== undefined && { toolInput: p.toolInput })
    })
  }

  function handleMcpAppsClose(params: unknown): { ok: true } {
    const p = params as Partial<McpAppsCloseParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (p?.reason !== undefined && !(['tab-close', 'reload', 'disable', 'rebind', 'host-shutdown'] as const).includes(p.reason)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'reason 非法')
    mcpApps.close({ instanceId: scope.instanceId, ...(scope.generation !== undefined && { generation: scope.generation }), ...(p?.reason !== undefined && { reason: p.reason }) })
    return { ok: true }
  }

  function handleMcpAppsBindDraft(params: unknown): Promise<{ ok: true; generation: number }> {
    const p = params as Partial<McpAppsBindDraftParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (typeof p?.sessionId !== 'string' || p.sessionId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.bindDraft 需要 { sessionId }')
    return mcpApps.bindDraft({ instanceId: scope.instanceId, sessionId: p.sessionId })
  }

  async function handleMcpAppsCallTool(params: unknown): Promise<unknown> {
    const p = params as Partial<McpAppsCallToolParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.token === undefined || scope.generation === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.callTool 需要 token 与 generation')
    if (typeof p?.toolName !== 'string' || p.toolName.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'toolName 必须是非空 string')
    if (p.requestId !== undefined && (typeof p.requestId !== 'string' || p.requestId.length > 128)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'requestId 非法')
    return mcpApps.callServerTool({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, toolName: p.toolName, args: argsRecord(p.args, 'args'), ...(p.requestId !== undefined && { requestId: p.requestId }) })
  }

  function handleMcpAppsReadResource(params: unknown): Promise<unknown> {
    const p = params as Partial<McpAppsReadResourceParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.token === undefined || scope.generation === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.readResource 需要 token 与 generation')
    if (typeof p?.uri !== 'string' || p.uri.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'uri 必须是非空 string')
    return mcpApps.readResource({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, uri: p.uri })
  }

  function handleMcpAppsPageToolsSync(params: unknown): { ok: true } {
    const p = params as Partial<McpAppsPageToolsSyncParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.token === undefined || scope.generation === undefined || !Array.isArray(p?.tools)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.pageTools.sync 需要 token、generation 与 tools 数组')
    mcpApps.syncPageTools({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, tools: p.tools })
    return { ok: true }
  }

  function handleMcpAppsPageToolRespond(params: unknown): { ok: true } {
    const p = params as Partial<McpAppsPageToolRespondParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.token === undefined || scope.generation === undefined || typeof p?.requestId !== 'string') throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.pageTool.respond 需要 token、generation 与 requestId')
    if (p.result !== undefined) argsRecord(p.result, 'result')
    mcpApps.respondPageTool({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, requestId: p.requestId, ...(p.result !== undefined && { result: p.result }), ...(p.error !== undefined && { error: p.error }) })
    return { ok: true }
  }
  return {
    handlers: new Map<string, (params: unknown) => unknown>([['mcpApps.prepare', handleMcpAppsPrepare],
    ['mcpApps.close', handleMcpAppsClose],
    ['mcpApps.bindDraft', handleMcpAppsBindDraft],
    ['mcpApps.callTool', handleMcpAppsCallTool],
    ['mcpApps.cancel', (value) => {
      const scope = mcpAppsScope(value)
      const requestId = argsRecord(value, 'params').requestId
      if (scope.token === undefined || scope.generation === undefined || typeof requestId !== 'string' || requestId.length > 128) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.cancel 参数非法')
      mcpApps.cancel({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, requestId })
      return { ok: true }
    }],
    ['mcpApps.readResource', handleMcpAppsReadResource],
    ['mcpApps.pageTools.sync', handleMcpAppsPageToolsSync],
    ['mcpApps.pageTool.respond', handleMcpAppsPageToolRespond]])
  }
}
