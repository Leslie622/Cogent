/** MCP Apps 面板：官方 AppBridge 负责标准握手、取消和请求路由；Main 保管实例凭证。 */
import { useEffect, useRef, useState } from 'react'
import { indexed } from '@shared/indexed'
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge'
import { CallToolResultSchema, ReadResourceResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useChatStore } from '@/stores/chat'
import { bindChatDraft, useAttachmentStore } from '@/stores/attachments'
import { useHomeStore, type HomeSession } from '@/stores/home'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import { unwrapIpcError } from '@/lib/ipc'
import { acquireFile, releaseFile } from '../../lib/files/client'
import { parsePageTools, toolCallResultBody } from './mcp-apps/protocol'
import { revealToolResult } from './mcp-apps/reveal'
import { connectPanelReferences, type ReferencePicturePreview } from './mcp-apps/references'
import type { McpAppsOpenPanel } from '@shared/ipc'

type AppTab = Extract<WorkspaceTab, { kind: 'mcp-app' }>
type Status = { state: 'preparing' } | { state: 'ready'; panel: McpAppsOpenPanel } | { state: 'error'; message: string }

export function McpAppTab({ tab, active }: { tab: AppTab; active: boolean }) {
  const [status, setStatus] = useState<Status>({ state: 'preparing' })
  const [attempt, setAttempt] = useState(0)
  const [picture, setPicture] = useState<ReferencePicturePreview>()
  const confirmedPicture = useRef<ReferencePicturePreview | undefined>(undefined)
  const iframe = useRef<HTMLIFrameElement>(null)
  const bridgeRef = useRef<AppBridge | null>(null)
  const live = useRef({ tab, active }); live.current = { tab, active }
  const boundSession = useRef(tab.sessionId)
  const releaseResources = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    const preparation = { cancelled: false }
    let leaseId: string | undefined
    let instanceId: string | undefined
    const release = (): void => {
      const instance = instanceId, lease = leaseId; instanceId = undefined; leaseId = undefined
      if (instance !== undefined) void window.cogent.mcpApps.close({ instanceId: instance, reason: 'tab-close' }).catch(() => {})
      if (lease !== undefined) void releaseFile(lease).catch(() => {})
    }
    releaseResources.current = release
    setStatus({ state: 'preparing' })
    useWorkspaceStore.getState().updateMcpApp(tab.id, { instanceId: undefined })
    void (async () => {
      try {
        const current = live.current.tab
        if (current.fileSource !== undefined) {
          const lease = await acquireFile(current.fileSource.scope, current.fileSource.target, crypto.randomUUID(), current.fileSource.outputTarget)
          leaseId = lease.leaseId
          if (preparation.cancelled) { await releaseFile(leaseId); leaseId = undefined; return }
        }
        const panel = await window.cogent.mcpApps.prepare({
          projectId: indexed(useWorkspaceStore.getState().scopes, current.scopeId)?.projectId,
          sessionId: current.sessionId, serverName: current.serverName, resourceUri: current.resourceUri, launchMode: current.launchMode,
          ...(current.pluginId !== undefined && { pluginId: current.pluginId }),
          ...(current.surfaceId !== undefined && { surfaceId: current.surfaceId }),
          ...(leaseId !== undefined && { fileLeaseId: leaseId })
        })
        instanceId = panel.instanceId
        boundSession.current = current.sessionId
        if (preparation.cancelled) { await window.cogent.mcpApps.close({ instanceId, reason: 'tab-close' }); return }
        useWorkspaceStore.getState().updateMcpApp(tab.id, { instanceId })
        setStatus({ state: 'ready', panel })
      } catch (error) { release(); if (!preparation.cancelled) setStatus({ state: 'error', message: unwrapIpcError(error) }) }
    })()
    return () => {
      preparation.cancelled = true
      useWorkspaceStore.getState().updateMcpApp(tab.id, { instanceId: undefined })
      void bridgeRef.current?.close().catch(() => {})
      bridgeRef.current = null
      release()
      if (releaseResources.current === release) releaseResources.current = undefined
    }
  }, [tab.id, attempt])
  useEffect(() => { if (status.state === 'error') releaseResources.current?.() }, [status.state])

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
    const theme = (): 'light' | 'dark' => document.documentElement.classList.contains('dark') ? 'dark' : 'light'
    const bridge = new AppBridge(null, { name: 'Cogent', version: '0.1.0' }, {
      serverTools: {}, serverResources: {}, updateModelContext: {}, message: { text: {} }, ...panel.hostCapabilities
    }, { hostContext: { theme: theme(), displayMode: 'inline', availableDisplayModes: ['inline'], platform: 'desktop', 'com.cogent/active': live.current.active,
      'com.cogent/officeReferences': panel.officeReferences === true } })
    bridgeRef.current = bridge
    const requireActive = (): void => {
      const current = live.current
      const { activeScopeId, scopes, autoCollapsed } = useWorkspaceStore.getState()
      const scope = indexed(scopes, current.tab.scopeId)
      if (disposed || !current.active || activeScopeId !== current.tab.scopeId || scope?.activeId !== current.tab.id ||
        scope.collapsed || autoCollapsed || !scope.tabs.some(tab => tab.kind === 'mcp-app' && tab.id === current.tab.id && tab.instanceId === panel.instanceId))
        throw new Error('请先切换到此面板所属的对话')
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
      const current = live.current.tab
      let target: HomeSession = { kind: 'chat', chatId: current.sessionId }
      if (current.scopeId.startsWith('draft:')) {
        const draft = useHomeStore.getState().newDraft
        if (draft.draftId !== current.scopeId.slice('draft:'.length)) throw new Error('面板所属草稿已结束，请重新打开面板')
        target = draft
      }
      if (target.kind === 'new') {
        const draftKey = target.draftId ?? 'default'
        const accepted = await useChatStore.getState().submitInput({ text, target, draftId: `new-${draftKey}` })
        if (accepted === false) throw new Error('会话正在执行或提交已失效，请稍后重试')
        bindChatDraft(accepted, `new-${draftKey}`)
        useHomeStore.getState().finishNewChat(draftKey, accepted)
        return {}
      }
      const accepted = await useChatStore.getState().submitInput({ text, target })
      if (accepted === false) throw new Error('会话正在执行或提交已失效，请稍后重试')
      return {}
    }
    const references = connectPanelReferences({ bridge, panel, tab: () => live.current.tab, frame: () => iframe.current,
      requireActive, preview: setPicture })
    const syncTools = async (): Promise<void> => {
      const tools = bridge.getAppCapabilities()?.tools === undefined ? [] : parsePageTools(await bridge.listTools({}))
      if (!disposed) await window.cogent.mcpApps.pageToolsSync({ instanceId: panel.instanceId, tools })
    }
    bridge.oninitialized = () => { void Promise.resolve(bridge.sendHostContextChange({ theme: theme(), 'com.cogent/active': live.current.active })).then(() => bridge.sendToolInput({ arguments: panel.initialToolInput ?? {} })).then(async () => { if (panel.initialToolResult !== undefined) await bridge.sendToolResult(CallToolResultSchema.parse(panel.initialToolResult)); await syncTools() }).catch(fail) }
    const themeObserver = new MutationObserver(() => {
      if (!disposed && bridge.getAppCapabilities() !== undefined) void Promise.resolve(bridge.sendHostContextChange({ theme: theme() })).catch(() => {})
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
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
            if (disposed || controller.signal.aborted || iframe.current === null) throw new Error('面板已关闭')
            const bounds = iframe.current.getBoundingClientRect()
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
        void (async () => {
          const result = CallToolResultSchema.parse(event.params.result)
          if (disposed) return
          references.toolResult(result)
          revealToolResult(live.current.tab.sessionId, result)
          if (input !== undefined) await bridge.sendToolInput({ arguments: input })
          await bridge.sendToolResult(result)
        })().catch(fail)
      } else if (event.method === 'mcpApps.closed') { useWorkspaceStore.getState().updateMcpApp(live.current.tab.id, { instanceId: undefined }); fail(new Error('协同面板已关闭，请重试')) }
    })
    // 先监听，再通知代理壳装载 App；避免初始化请求落在监听空窗。
    void bridge.connect(new PostMessageTransport(frame, frame)).then(() => { if (!disposed) frame.postMessage({ type: 'cogent-mcp-start' }, panel.sandboxUrl) }).catch(fail)
    return () => { disposed = true; themeObserver.disconnect(); references.dispose(); off(); for (const controller of pageCalls.values()) controller.abort(); if (bridgeRef.current === bridge) bridgeRef.current = null; void bridge.close() }
  }, [status])

  useEffect(() => {
    const bridge = bridgeRef.current
    if (bridge?.getAppCapabilities() === undefined) return
    void Promise.resolve(bridge.sendHostContextChange({ 'com.cogent/active': active })).catch(error => setStatus({ state: 'error', message: unwrapIpcError(error) }))
  }, [active])

  useEffect(() => {
    if (picture === undefined) return
    return () => {
      if (confirmedPicture.current === picture) confirmedPicture.current = undefined
      else useAttachmentStore.getState().failPicture(picture.draftId, picture.reservation, '配图确认已结束')
    }
  }, [picture])

  useEffect(() => {
    if (picture !== undefined && (!active || status.state !== 'ready')) setPicture(undefined)
  }, [active, picture, status.state])

  const confirmPicture = (): void => {
    if (picture === undefined || !active) return
    const bytes = Uint8Array.from(atob(picture.data), character => character.charCodeAt(0))
    confirmedPicture.current = picture
    useAttachmentStore.getState().importPicture(picture.draftId, picture.reservation, new File([bytes], '引用配图.png', { type: 'image/png' }))
    setPicture(undefined)
  }

  return <div className="flex h-full min-h-0 flex-col" data-mcp-app={tab.id}>
    {status.state === 'error' && <div role="alert" className="flex items-center gap-2 p-3 text-sm"><span className="min-w-0 flex-1">{status.message}</span><Button variant="outline" size="sm" onClick={() => setAttempt(n => n + 1)}>重试</Button></div>}
    {status.state === 'preparing' && <p className="p-3 text-sm text-muted-foreground">正在准备协同面板…</p>}
    {status.state === 'ready' && <iframe ref={iframe} src={status.panel.sandboxUrl} title={tab.title} sandbox="allow-scripts allow-same-origin" allow="" referrerPolicy="no-referrer" className="min-h-0 w-full flex-1 border-0 bg-background" onLoad={() => iframe.current?.contentWindow?.postMessage({ type: 'cogent-mcp-start' }, status.panel.sandboxUrl)} />}
    {picture !== undefined && <Dialog open={active} onOpenChange={open => { if (!open) setPicture(undefined) }}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader><DialogTitle>确认引用配图</DialogTitle><DialogDescription>{picture.label}</DialogDescription></DialogHeader>
        <img className="max-h-[65vh] w-full object-contain" src={'data:image/png;base64,' + picture.data} alt={picture.kind === 'selection' ? '选区预览' : '面板预览'} />
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => setPicture(undefined)}>取消</Button>
          <Button onClick={confirmPicture}>加入配图</Button>
        </div>
      </DialogContent>
    </Dialog>}
  </div>
}
