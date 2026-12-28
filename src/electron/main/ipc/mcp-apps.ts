/**
 * MCP Apps 宿主特权 IPC（docs/模块/MCPApps.md）：主窗口经 handleTrusted 校验角色 + 当前文档 + 文档代次后，
 * 由 Main 独占 token / generation 并直调 Host `mcpApps.*`；renderer 与沙箱永远拿不到 token。
 * 事件方向：Host 的 mcpApps.* 事件经 engine 事件汇流后在此按实例归属窗口定向转发（见 registerEngineIpc）。
 */
import { IPC, type McpAppsOpenPanel, type McpAppsPageTool } from '../../../shared/ipc'
import { checkCurrentCaller, documentGeneration, handleTrusted } from './trusted'
import { instanceDisposer } from '../application/context'
import { requireFileWindow } from './files'
import type { McpAppsSandbox } from '../sandbox-protocol'
import { nativeWindow, type IpcDeps } from './context'
import { captureReferenceRect } from '../application/reference-capture'

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} 必须是非空 string`)
  return value
}

export function registerMcpAppsIpc(deps: IpcDeps, sandbox: McpAppsSandbox): void {
  handleTrusted(IPC.mcpAppsCapture, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as { instanceId?: unknown; purpose?: unknown; rect?: { x?: unknown; y?: unknown; width?: unknown; height?: unknown } } | null
    const instance = sandbox.get(text(p?.instanceId, 'instanceId'))
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例已失效')
    const rect = p?.rect
    if (rect === undefined || ![rect.x, rect.y, rect.width, rect.height].every(value => typeof value === 'number' && Number.isSafeInteger(value))) throw new Error('截图区域非法')
    const area = rect as { x: number; y: number; width: number; height: number }
    const window = deps.getWindow()!
    const referenceCapture = p?.purpose === 'office-reference'
    if (p?.purpose !== undefined && (!referenceCapture || instance.officeReferences !== true)) throw new Error('此面板不支持选区配图')
    const generation = instance.generation
    const validate = () => {
      checkCurrentCaller()
      if (sandbox.get(instance.instanceId) !== instance || instance.generation !== generation) throw new Error('截图期间面板已关闭或换代')
    }
    if (referenceCapture) return captureReferenceRect(event.sender, nativeWindow(deps), area, validate)
    const { x, y } = area
    const [width, height] = window.getContentSize()
    if (x < 0 || y < 0 || area.width < 1 || area.height < 1 || x + area.width > width || y + area.height > height || area.width * area.height > 40_000_000) throw new Error('截图区域超限')
    const image = await event.sender.capturePage(area)
    validate()
    const bytes = image.toPNG()
    if (bytes.length > 8 * 1024 * 1024) throw new Error('截图超过 8 MiB')
    return { data: bytes.toString('base64'), mimeType: 'image/png' as const }
  })
  const tracked = new WeakSet<Electron.WebContents>()
  const listenerCleanups = new Set<() => void>()
  instanceDisposer(() => { for (const cleanup of [...listenerCleanups]) cleanup() })
  handleTrusted(IPC.mcpAppsPrepare, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    if (!tracked.has(event.sender)) {
      const sender = event.sender
      tracked.add(sender)
      const closeWindow = (): void => {
        for (const instanceId of sandbox.revokeWindow(sender.id)) void deps.host.request('mcpApps.close', { instanceId, reason: 'reload' }).catch(() => {})
      }
      const onStartNavigation = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean): void => { if (mainFrame && !inPlace) closeWindow() }
      const onDestroyed = (): void => { cleanup(); closeWindow() }
      const cleanup = (): void => {
        listenerCleanups.delete(cleanup)
        if (!sender.isDestroyed()) {
          sender.removeListener('did-start-navigation', onStartNavigation)
          sender.removeListener('render-process-gone', closeWindow)
          sender.removeListener('destroyed', onDestroyed)
        }
      }
      listenerCleanups.add(cleanup)
      sender.on('did-start-navigation', onStartNavigation)
      sender.on('render-process-gone', closeWindow)
      sender.once('destroyed', onDestroyed)
    }
    const p = raw as Partial<{ projectId: unknown; sessionId: unknown; serverName: unknown; resourceUri: unknown; launchMode: unknown; pluginId: unknown; surfaceId: unknown; fileLeaseId: unknown; toolInput: unknown }> | null | undefined
    if (p === null || p === undefined || typeof p !== 'object') throw new Error('mcpApps.prepare 需要对象参数')
    const docGen = documentGeneration(event.sender)
    if (p.launchMode !== 'tool-result' && p.launchMode !== 'surface' && p.launchMode !== 'file-route') throw new Error('launchMode 必须是 tool-result | surface | file-route')
    const sessionId = text(p.sessionId, 'sessionId')
    const optionalText = (value: unknown, label: string): string | undefined => { if (value === undefined) return undefined; if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} 必须是非空 string`); return value }
    const pluginId = optionalText(p.pluginId, 'pluginId'), surfaceId = optionalText(p.surfaceId, 'surfaceId'), fileLeaseId = optionalText(p.fileLeaseId, 'fileLeaseId')
    if (p.toolInput !== undefined && (typeof p.toolInput !== 'object' || p.toolInput === null || Array.isArray(p.toolInput))) throw new Error('toolInput 必须是对象')
    const toolInput = p.toolInput as Record<string, unknown> | undefined
    const result = await deps.host.request('mcpApps.prepare', {
      windowId: event.sender.id, docGen,
      ...(p.projectId !== undefined && { projectId: optionalText(p.projectId, 'projectId') }),
      sessionId, serverName: text(p.serverName, 'serverName'), resourceUri: text(p.resourceUri, 'resourceUri'),
      launchMode: p.launchMode,
      ...(pluginId !== undefined && { pluginId }), ...(surfaceId !== undefined && { surfaceId }),
      ...(fileLeaseId !== undefined && { fileLeaseId }), ...(toolInput !== undefined && { toolInput })
    })
    try { checkCurrentCaller() } catch (error) { void deps.host.request('mcpApps.close', { instanceId: result.instanceId, reason: 'reload' }).catch(() => {}); throw error }
    const sandboxUrl = sandbox.register({ ...result, windowId: event.sender.id, docGen, sessionId, resourceUri: result.resourceUri, serverName: result.serverName })
    const panel: McpAppsOpenPanel = {
      ...(result.officeReferences === true && { officeReferences: true }),
      ...(result.initialToolInput !== undefined && { initialToolInput: result.initialToolInput }),
      ...(result.initialToolResult !== undefined && { initialToolResult: result.initialToolResult }),
      instanceId: result.instanceId, generation: result.generation, sandboxId: result.sandboxId, sandboxUrl,
      resourceUri: result.resourceUri, serverName: result.serverName, protocolVersion: result.protocolVersion, hostCapabilities: result.hostCapabilities
    }
    return panel
  })

  handleTrusted(IPC.mcpAppsClose, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as Partial<{ instanceId: unknown; reason: unknown }> | null | undefined
    const instanceId = text(p?.instanceId, 'instanceId')
    const instance = sandbox.get(instanceId)
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例不存在或不属于当前窗口')
    const reason = p?.reason
    if (reason !== undefined && !(['tab-close', 'reload', 'disable', 'rebind', 'host-shutdown'] as const).includes(reason as 'tab-close')) throw new Error('reason 非法')
    await deps.host.request('mcpApps.close', { instanceId, generation: instance.generation, ...(reason !== undefined && { reason: reason as 'tab-close' | 'reload' | 'disable' | 'rebind' | 'host-shutdown' }) })
    checkCurrentCaller()
    sandbox.revoke(instanceId)
    return { ok: true as const }
  })

  handleTrusted(IPC.mcpAppsBindDraft, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as Partial<{ instanceId: unknown; sessionId: unknown }> | null | undefined
    const instanceId = text(p?.instanceId, 'instanceId')
    const sessionId = text(p?.sessionId, 'sessionId')
    const instance = sandbox.get(instanceId)
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例不存在或不属于当前窗口')
    const result = await deps.host.request('mcpApps.bindDraft', { instanceId, sessionId })
    checkCurrentCaller()
    sandbox.update(instanceId, { generation: result.generation, sessionId })
    return result
  })

  handleTrusted(IPC.mcpAppsCallTool, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as Partial<{ instanceId: unknown; toolName: unknown; args: unknown; requestId: unknown }> | null | undefined
    const instance = sandbox.get(text(p?.instanceId, 'instanceId'))
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例不存在或不属于当前窗口')
    if (typeof p?.args !== 'object' || p.args === null || Array.isArray(p.args)) throw new Error('args 必须是对象')
    checkCurrentCaller()
    return deps.host.request('mcpApps.callTool', { instanceId: instance.instanceId, token: instance.token, generation: instance.generation, toolName: text(p.toolName, 'toolName'), args: p.args as Record<string, unknown>, ...(p.requestId !== undefined && { requestId: text(p.requestId, 'requestId') }) })
  })

  handleTrusted(IPC.mcpAppsCancel, (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as { instanceId?: unknown; requestId?: unknown } | null
    const instance = sandbox.get(text(p?.instanceId, 'instanceId'))
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例已失效')
    return deps.host.request('mcpApps.cancel', { instanceId: instance.instanceId, token: instance.token, generation: instance.generation, requestId: text(p?.requestId, 'requestId') })
  })

  handleTrusted(IPC.mcpAppsReadResource, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as Partial<{ instanceId: unknown; uri: unknown }> | null | undefined
    const instance = sandbox.get(text(p?.instanceId, 'instanceId'))
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例不存在或不属于当前窗口')
    checkCurrentCaller()
    return deps.host.request('mcpApps.readResource', { instanceId: instance.instanceId, token: instance.token, generation: instance.generation, uri: text(p?.uri, 'uri') })
  })

  handleTrusted(IPC.mcpAppsPageToolsSync, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as Partial<{ instanceId: unknown; tools: unknown }> | null | undefined
    const instance = sandbox.get(text(p?.instanceId, 'instanceId'))
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例不存在或不属于当前窗口')
    if (!Array.isArray(p?.tools)) throw new Error('tools 必须是数组')
    const tools = (p.tools as unknown[]).map((tool): McpAppsPageTool => {
      const t = tool as Partial<McpAppsPageTool>
      if (typeof t.name !== 'string' || typeof t.inputSchema !== 'object') throw new Error('页面工具形状非法')
      return { name: t.name, ...(t.title !== undefined && { title: t.title }), ...(t.description !== undefined && { description: t.description }), inputSchema: t.inputSchema, ...(t.annotations !== undefined && { annotations: t.annotations }) }
    })
    checkCurrentCaller()
    await deps.host.request('mcpApps.pageTools.sync', { instanceId: instance.instanceId, token: instance.token, generation: instance.generation, tools })
    return { ok: true as const }
  })

  handleTrusted(IPC.mcpAppsPageToolRespond, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const p = raw as Partial<{ instanceId: unknown; requestId: unknown; result: unknown; error: unknown }> | null | undefined
    const instance = sandbox.get(text(p?.instanceId, 'instanceId'))
    if (instance === undefined || instance.windowId !== event.sender.id || instance.docGen !== documentGeneration(event.sender)) throw new Error('MCP App 实例不存在或不属于当前窗口')
    checkCurrentCaller()
    const payload: Partial<{ instanceId: unknown; requestId: unknown; result: unknown; error: unknown }> = p ?? {}
    await deps.host.request('mcpApps.pageTool.respond', {
      instanceId: instance.instanceId, generation: instance.generation, requestId: text(payload.requestId, 'requestId'),
      ...(payload.result !== undefined && { result: payload.result as { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean } }),
      ...(payload.error !== undefined && { error: typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error) })
    })
    return { ok: true as const }
  })
}
