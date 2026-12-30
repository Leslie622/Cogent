/**
 * engine 域 IPC：renderer → 引擎的通用代理 + 引擎事件 → renderer 的转发。
 *
 * 设计：一条 `engine:request` 通道代理全部引擎方法，而不是每 method 一条 IPC ——
 * method 集合与载荷形状已在 protocol/session 的 ProtocolMethods 里类型化，
 * 白名单是唯一要守的边界：renderer 能触达哪些引擎方法在此显式收窄，
 * 未经点名的 method（如未来的 approval.respond）不经过 renderer 手。
 */
import { checkCurrentCaller, handleTrusted, isTrustedContents } from './trusted'
import { BrowserWindow } from 'electron'
import { IPC } from '../../../shared/ipc'
import { rendererAllowedMethods, type ProtocolMethods } from '../../../protocol'
import type { IpcDeps } from './context'
import { requireFileWindow } from './files'
import { workspaceSelections } from './workspace-selections'
import { desktopInstance } from '../application/context'
import { browserDraftPromotion, currentBrowserRuntime } from '../browser/runtime'

/**
 * renderer 可触达的引擎方法白名单：从 protocol/method-access.ts 单源派生
 *（approval/question/plan.respond、credentials.set/remove、providers.custom.sync 等不在此列）。
 */
const ALLOWED_METHODS = rendererAllowedMethods()

export function registerEngineIpc(deps: IpcDeps, signal: AbortSignal): void {
  const instance = desktopInstance()
  const { host } = deps
  // 信任边界：renderer 不可信 —— method 白名单 + params 形状在此收窄，业务校验在引擎 dispatch
  handleTrusted(IPC.engineRequest, async (event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('engine:request 需要对象参数')
    const payload = raw as { method: unknown; params: unknown }
    if (typeof payload.method !== 'string' || !ALLOWED_METHODS.has(payload.method)) {
      throw new Error(`engine:request 非法调用：method 必须在白名单内`)
    }
    const params: unknown = payload.params
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      throw new Error(`engine:request 非法调用：params 必须是对象`)
    }
    const method = payload.method as keyof ProtocolMethods
    if (method.startsWith('files.') || method.startsWith('outputs.') || method.startsWith('changes.') || method.startsWith('shell.')) requireFileWindow(event, deps)
    if (method === 'project.create' || method === 'project.update' || method === 'session.create') {
      const draftId = 'draftId' in params ? params.draftId : undefined
      const promote = method === 'session.create' && typeof draftId === 'string' ? browserDraftPromotion(event.sender, draftId) : undefined
      const generation = await workspaceSelections(host).authorize(event, method, params)
      if (method === 'session.create') {
        const result = await host.requestAtGeneration(method, params, generation)
        checkCurrentCaller()
        promote?.(result.id)
        return result
      }
      return host.requestAtGeneration(payload.method as keyof ProtocolMethods, params, generation)
    }
    if (method === 'agent.abort' && 'sessionId' in params && typeof params.sessionId === 'string')
      currentBrowserRuntime()?.stopControl(event.sender, params.sessionId)
    return host.request(method, params)
  })

  // 引擎事件 → renderer：单向转发，main 不理解事件语义（壳的角色）。
  // 广播到全部窗口（主窗口消费聊天事件，控制台窗口消费 inspect 域）——
  // 各窗口按 method 自行取舍，main 不做按窗口分发
  host.setEventSink((rpcEvent) => {
    // 诊断日志：帧截到 200 字符（run.completed 的 message.content 是整段回复，
    // 全量打印会淹没终端）。message.delta 与 inspect.event 是逐 token/逐条目
    // 高频帧，流式期间每秒数十条，不滤会把终端刷爆且 JSON.stringify 白烧主进程
    if (rpcEvent.method !== 'message.delta' && rpcEvent.method !== 'inspect.event' && !rpcEvent.method.startsWith('mcpApps.')) {
      console.log('[main] engine event:', JSON.stringify(rpcEvent).slice(0, 200))
    }
    // MCP Apps 实例事件只发向持有对应活实例的主窗口（按 instanceId 查沙箱登记），不向其他窗口广播
    const mcpAppsTarget = rpcEvent.method.startsWith('mcpApps.') ? deps.mcpApps?.get((rpcEvent.params as { instanceId?: string }).instanceId ?? '')?.windowId : undefined
    const targets = instance ? [...instance.contents] : BrowserWindow.getAllWindows().filter(window => !window.isDestroyed()).map(window => window.webContents)
    // 实例退出时仍清理 main 持有的资源，避免给已撤销的页面发送会触发重拉的事件。
    const forward = !signal.aborted
    for (const contents of targets) {
      if (rpcEvent.method === 'files.invalidated') deps.mcpApps?.revokeWindow(contents.id)
      if (contents.isDestroyed() || !isTrustedContents(contents)) continue
      if (rpcEvent.method.startsWith('mcpApps.')) {
        if (forward && contents.id === mcpAppsTarget) contents.send(IPC.mcpAppsEvent, rpcEvent)
        continue
      }
      if (forward && (isTrustedContents(contents, ['main']) || (rpcEvent.method === 'inspect.event' && isTrustedContents(contents, ['console'])))) contents.send(IPC.engineEvent, rpcEvent)
    }
    if (rpcEvent.method === 'mcpApps.closed') deps.mcpApps?.revoke((rpcEvent.params as { instanceId: string }).instanceId)
    // Host 断开：旧代签发的可视化展示授权全部作废，页面字节不再可达（重启后凭原快照重新申请）
    if (rpcEvent.method === 'host.disconnected') deps.htmlRender?.hostDisconnected()
  })
}
