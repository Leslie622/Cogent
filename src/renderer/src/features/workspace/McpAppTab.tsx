/* eslint-disable @typescript-eslint/no-unnecessary-condition -- 卸载回调会在 await 期间改变寿命标记；动态工作区索引也可能缺失。 */
/** MCP Apps 面板：官方 AppBridge 负责标准握手、取消和请求路由；Main 保管实例凭证。 */
import { useEffect, useRef, useState } from 'react'
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge'
import { CallToolResultSchema, ReadResourceResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { Button } from '@/components/ui/button'
import { useChatStore } from '@/stores/chat'
import { useEngineStore } from '@/stores/engine'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import { unwrapIpcError } from '@/lib/ipc'
import { acquireFile, releaseFile } from './file-client'
import { insertComposerEntity } from '@/features/home/composer/insert-bus'
import { parsePageTools, toolCallResultBody } from './mcp-apps/protocol'
import { revealToolResult } from './mcp-apps/reveal'
import type { McpAppsOpenPanel } from '@shared/ipc'

type AppTab = Extract<WorkspaceTab, { kind: 'mcp-app' }>
type Status = { state: 'preparing' } | { state: 'ready'; panel: McpAppsOpenPanel } | { state: 'error'; message: string }

export function McpAppTab({ tab, active }: { tab: AppTab; active: boolean }) {
  const [status, setStatus] = useState<Status>({ state: 'preparing' })
  const [attempt, setAttempt] = useState(0)
  const iframe = useRef<HTMLIFrameElement>(null)
  const bridgeRef = useRef<AppBridge | null>(null)
  const live = useRef({ tab, active }); live.current = { tab, active }
  const boundSession = useRef(tab.sessionId)

  useEffect(() => {
    let cancelled = false
    let leaseId: string | undefined
    let instanceId: string | undefined
    setStatus({ state: 'preparing' })
    useWorkspaceStore.getState().updateMcpApp(tab.id, { instanceId: undefined })
    void (async () => {
      try {
        const current = live.current.tab
        if (current.fileSource !== undefined) {
          const lease = await acquireFile(current.fileSource.scope, current.fileSource.target, crypto.randomUUID(), current.fileSource.outputTarget)
          leaseId = lease.leaseId
          if (cancelled) { await releaseFile(leaseId); leaseId = undefined; return }
        }
        const panel = await window.cogent.mcpApps.prepare({
          projectId: useWorkspaceStore.getState().scopes[current.scopeId]?.projectId,
          sessionId: current.sessionId, serverName: current.serverName, resourceUri: current.resourceUri, launchMode: current.launchMode,
          ...(current.pluginId !== undefined && { pluginId: current.pluginId }),
          ...(current.surfaceId !== undefined && { surfaceId: current.surfaceId }),
          ...(leaseId !== undefined && { fileLeaseId: leaseId })
        })
        instanceId = panel.instanceId
        boundSession.current = current.sessionId
        if (cancelled) { await window.cogent.mcpApps.close({ instanceId, reason: 'tab-close' }); return }
        useWorkspaceStore.getState().updateMcpApp(tab.id, { instanceId })
        setStatus({ state: 'ready', panel })
      } catch (error) { if (!cancelled) setStatus({ state: 'error', message: unwrapIpcError(error) }) }
    })()
    return () => {
      cancelled = true
      useWorkspaceStore.getState().updateMcpApp(tab.id, { instanceId: undefined })
      void bridgeRef.current?.close()
      bridgeRef.current = null
      if (instanceId !== undefined) void window.cogent.mcpApps.close({ instanceId, reason: 'tab-close' }).catch(() => {})
      if (leaseId !== undefined) void releaseFile(leaseId).catch(() => {})
    }
  }, [tab.id, attempt])

  useEffect(() => {
    if (status.state !== 'ready' || boundSession.current === tab.sessionId) return
    boundSession.current = tab.sessionId
    void window.cogent.mcpApps.bindDraft({ instanceId: status.panel.instanceId, sessionId: tab.sessionId })
      .catch(error => setStatus({ state: 'error', message: unwrapIpcError(error) }))
  }, [tab.sessionId, status])

  useEffect(() => {
    if (status.state !== 'ready' || iframe.current?.contentWindow === null || iframe.current === null) return
    const panel = status.panel
    const frame = iframe.current.contentWindow
    let disposed = false
    const fail = (error: unknown): void => { if (!disposed) setStatus({ state: 'error', message: unwrapIpcError(error) }) }
    const bridge = new AppBridge(null, { name: 'Cogent', version: '0.1.0' }, {
      serverTools: {}, serverResources: {}, updateModelContext: {}, message: { text: {} }, ...panel.hostCapabilities
    }, { hostContext: { displayMode: 'inline', availableDisplayModes: ['inline'], platform: 'desktop', 'com.cogent/active': live.current.active } })
    bridgeRef.current = bridge
    const requireActive = (): void => {
      const current = live.current
      if (!current.active || useWorkspaceStore.getState().activeScopeId !== current.tab.scopeId) throw new Error('请先切换到此面板所属的对话')
    }
    bridge.oncalltool = async ({ name, arguments: args }, extra) => {
      const requestId = crypto.randomUUID()
      const cancel = (): void => { void window.cogent.mcpApps.cancel({ instanceId: panel.instanceId, requestId }).catch(() => {}) }
      extra.mcpReq.signal.addEventListener('abort', cancel, { once: true })
      try {
        extra.mcpReq.signal.throwIfAborted()
        return CallToolResultSchema.parse(await window.cogent.mcpApps.callTool({ instanceId: panel.instanceId, requestId, toolName: name, args: args ?? {} }))
      } finally { extra.mcpReq.signal.removeEventListener('abort', cancel) }
    }
    bridge.onreadresource = async ({ uri }) => ReadResourceResultSchema.parse(await window.cogent.mcpApps.readResource({ instanceId: panel.instanceId, uri }))
    bridge.onmessage = async ({ content }) => {
      requireActive()
      if (content.some(block => block.type !== 'text')) throw new Error('当前面板消息仅支持文本')
      const text = content.map(block => block.type === 'text' ? block.text : '').join('\n')
      if (text.trim().length === 0 || text.length > 100_000) throw new Error('面板消息为空或过长')
      const engine = useEngineStore.getState()
      const provider = engine.models.find(model => model.id === engine.activeModelId)?.provider
      await useChatStore.getState().submit(text, engine.activeModelId, engine.thinkingLevel, provider)
      return {}
    }
    bridge.onupdatemodelcontext = ({ content, structuredContent }) => {
      requireActive()
      const text = (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (text.length > 100_000) throw new Error('选区引用超过长度上限')
      const structured = structuredContent as { anchor?: unknown } | undefined
      const anchor = typeof structured?.anchor === 'string' ? structured.anchor : undefined
      if (!insertComposerEntity({ id: crypto.randomUUID(), kind: 'context-ref', label: `${live.current.tab.title}${anchor === undefined ? '' : ` · ${anchor}`}`, server: live.current.tab.serverName, resourceUri: live.current.tab.resourceUri, ...(anchor !== undefined && { anchor }), content: text || JSON.stringify(structuredContent ?? {}) })) throw new Error('输入区尚未就绪')
      return Promise.resolve({})
    }
    const syncTools = async (): Promise<void> => {
      const tools = bridge.getAppCapabilities()?.tools === undefined ? [] : parsePageTools(await bridge.listTools({}))
      if (!disposed) await window.cogent.mcpApps.pageToolsSync({ instanceId: panel.instanceId, tools })
    }
    bridge.oninitialized = () => { void Promise.resolve(bridge.sendHostContextChange({ 'com.cogent/active': live.current.active })).then(() => bridge.sendToolInput({ arguments: panel.initialToolInput ?? {} })).then(async () => { if (panel.initialToolResult !== undefined) await bridge.sendToolResult(CallToolResultSchema.parse(panel.initialToolResult)); await syncTools() }).catch(fail) }
    bridge.setNotificationHandler('notifications/tools/list_changed', () => { void syncTools().catch(fail) })
    bridge.onopenlink = () => Promise.reject(new Error('此面板未获准打开外部链接'))
    const pageCalls = new Map<string, AbortController>()
    const off = window.cogent.mcpApps.onEvent(event => {
      if (event.params.instanceId !== panel.instanceId) return
      if (event.method === 'mcpApps.pageTool.call') {
        const p = event.params
        const requestId = String(p.requestId), controller = new AbortController()
        pageCalls.set(requestId, controller)
        const invoke = async () => {
          if (p.toolName === 'capture_view' && live.current.tab.pluginId?.startsWith('bundled:') === true) {
            requireActive()
            // 定位结果可能刚改变滚动/高亮，等合成帧后截取实际可见内容。
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
            const bounds = iframe.current!.getBoundingClientRect()
            const captured = await window.cogent.mcpApps.capture({ instanceId: panel.instanceId, rect: { x: Math.max(0, Math.round(bounds.x)), y: Math.max(0, Math.round(bounds.y)), width: Math.min(Math.round(bounds.width), window.innerWidth - Math.max(0, Math.round(bounds.x))), height: Math.min(Math.round(bounds.height), window.innerHeight - Math.max(0, Math.round(bounds.y))) } })
            requireActive()
            return { content: [{ type: 'image' as const, ...captured }] }
          }
          return bridge.callTool({ name: String(p.toolName), arguments: p.args as Record<string, unknown> }, { signal: controller.signal })
        }
        void invoke().then(
          result => { if (!controller.signal.aborted) return window.cogent.mcpApps.pageToolRespond({ instanceId: panel.instanceId, requestId, result: toolCallResultBody(result) }) },
          error => { if (!controller.signal.aborted) return window.cogent.mcpApps.pageToolRespond({ instanceId: panel.instanceId, requestId, error: unwrapIpcError(error) }) }
        ).finally(() => pageCalls.delete(requestId)).catch(fail)
      } else if (event.method === 'mcpApps.pageTool.cancel') {
        pageCalls.get(String(event.params.requestId))?.abort()
      } else if (event.method === 'mcpApps.toolResult') {
        const input = event.params.toolInput as Record<string, unknown> | undefined
        const result = CallToolResultSchema.parse(event.params.result)
        revealToolResult(live.current.tab.sessionId, result)
        void (async () => { if (input !== undefined) await bridge.sendToolInput({ arguments: input }); await bridge.sendToolResult(CallToolResultSchema.parse(event.params.result)) })().catch(fail)
      } else if (event.method === 'mcpApps.closed') { useWorkspaceStore.getState().updateMcpApp(live.current.tab.id, { instanceId: undefined }); fail(new Error('协同面板已关闭，请重试')) }
    })
    // 先监听，再通知代理壳装载 App；避免初始化请求落在监听空窗。
    void bridge.connect(new PostMessageTransport(frame, frame)).then(() => frame.postMessage({ type: 'cogent-mcp-start' }, '*')).catch(fail)
    return () => { disposed = true; off(); for (const controller of pageCalls.values()) controller.abort(); if (bridgeRef.current === bridge) bridgeRef.current = null; void bridge.close() }
  }, [status])

  useEffect(() => {
    const bridge = bridgeRef.current
    if (bridge?.getAppCapabilities() === undefined) return
    void Promise.resolve(bridge.sendHostContextChange({ 'com.cogent/active': active })).catch(error => setStatus({ state: 'error', message: unwrapIpcError(error) }))
  }, [active])

  return <div className="flex h-full min-h-0 flex-col" data-mcp-app={tab.id}>
    {status.state === 'error' && <div role="alert" className="flex items-center gap-2 p-3 text-sm"><span className="min-w-0 flex-1">{status.message}</span><Button variant="outline" size="sm" onClick={() => setAttempt(n => n + 1)}>重试</Button></div>}
    {status.state === 'preparing' && <p className="p-3 text-sm text-muted-foreground">正在准备协同面板…</p>}
    {status.state === 'ready' && <iframe ref={iframe} src={status.panel.sandboxUrl} title={tab.title} sandbox="allow-scripts allow-same-origin" allow="" referrerPolicy="no-referrer" className="min-h-0 w-full flex-1 border-0 bg-background" onLoad={() => iframe.current?.contentWindow?.postMessage({ type: 'cogent-mcp-start' }, '*')} />}
  </div>
}
