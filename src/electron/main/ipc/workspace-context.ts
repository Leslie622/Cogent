/** 桌面工作区查询只在发起运行的主文档和同代 Host 之间转发。 */
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import {
  isWorkspaceId, isWorkspaceStatusRequest, parseReferenceInput, parseWorkspaceStatus, supportedReferenceSources, WORKSPACE_QUERY_TIMEOUT,
  WORKSPACE_SUMMARY_LIMIT, type AgentSubmitParams, type BrowserRequest, type WorkspaceStatus
} from '../../../protocol'
import { isBrowserRequest, browserBlocked, BROWSER_ACTIONS, BROWSER_FEATURES } from '../../../protocol'
import { BrowserTargets } from '../browser/control/targets'
import { BrowserControlSession } from '../browser/control/session'
import { Im3BrowserControlSession } from '../browser/im3/control'
import { ExternalBrowserControlSession } from '../browser/external/control'
import { sharedExternalBrowserManager } from '../browser/external/manager'
import { sharedBrowserSettings } from '../browser/settings'
import { currentBrowserRuntime } from '../browser/runtime'
import { IPC } from '../../../shared/ipc'
import { nativeWindow, type IpcDeps } from './context'
import { captureCaller, handleTrusted } from './trusted'
import { registerBrowserControlIpc } from './browser/control'

interface Binding {
  id: string
  contents: WebContents
  sessionId: string
  inputId: string
  generation: number
  check: () => void
  runId?: string
  control?: BrowserControlSession
  restricted?: boolean
}

interface Im3Binding {
  id: string
  sessionId: string
  runId?: string
  generation: number
  control: Im3BrowserControlSession
}

interface ExternalBinding {
  id: string
  sessionId: string
  runId?: string
  generation: number
  control: ExternalBrowserControlSession
}

export function registerWorkspaceContextIpc(deps: IpcDeps, signal: AbortSignal): void {
  const { host, im3Browser } = deps
  const settings = sharedBrowserSettings()
  const externalManager = deps.externalBrowser ?? sharedExternalBrowserManager()
  const bindings = new Map<string, Binding>()
  const im3Bindings = new Map<string, Im3Binding>()
  const externalBindings = new Map<string, ExternalBinding>()
  const documents = new Map<WebContents, { owners: Set<Binding>; unlisten: () => void }>()
  const queries = new Map<string, { owner: Binding; timer: ReturnType<typeof setTimeout> }>()

  const externalStatus = (): { allowed: boolean; reason?: string } => {
    if (signal.aborted) return { allowed: false, reason: '应用实例已停止' }
    if (!settings.aiControl()) return { allowed: false, reason: '已关闭「允许 AI 操作浏览器」，请在设置 → 浏览器中开启' }
    return { allowed: true }
  }
  const dropExternal = (binding: ExternalBinding): void => {
    if (!externalBindings.delete(binding.id)) return
    binding.control.close()
  }
  const getOrCreateExternal = (bindingId: string, sessionId: string, runId: string | undefined, generation: number): ExternalBinding => {
    const existing = externalBindings.get(bindingId)
    if (existing && existing.generation === generation && existing.sessionId === sessionId) {
      if (runId !== undefined) existing.runId = runId
      return existing
    }
    if (existing) dropExternal(existing)
    const created: ExternalBinding = {
      id: bindingId,
      sessionId,
      runId,
      generation,
      control: new ExternalBrowserControlSession({
        manager: externalManager,
        isEnabled: externalStatus,
        defaultOpenBrowser: () => settings.defaultOpenBrowser(),
        signal,
        generation
      })
    }
    externalBindings.set(bindingId, created)
    return created
  }
  const offIm3ExternalOpen = im3Browser?.onExternalOpen(ev => {
    externalManager.recordExternalOpenIntent(ev.url)
  })

  const im3Status = (): { allowed: boolean; reason?: string } => {
    if (!im3Browser || signal.aborted) return { allowed: false, reason: '当前运行环境不支持 IM3 业务页操作' }
    if (!settings.aiControl()) return { allowed: false, reason: '已关闭「允许 AI 操作浏览器」，请在设置 → 浏览器中开启' }
    if (!settings.im3Browser()) return { allowed: false, reason: '已关闭「允许 AI 查看与操作 IM3 业务页」，请在设置 → 浏览器中开启' }
    return { allowed: true }
  }
  const dropIm3 = (binding: Im3Binding): void => {
    if (!im3Bindings.delete(binding.id)) return
    binding.control.close()
  }
  const getOrCreateIm3 = (bindingId: string, sessionId: string, runId: string | undefined, generation: number): Im3Binding => {
    const existing = im3Bindings.get(bindingId)
    if (existing && existing.generation === generation && existing.sessionId === sessionId) {
      if (runId !== undefined) existing.runId = runId
      return existing
    }
    if (existing) dropIm3(existing)
    const created: Im3Binding = {
      id: bindingId,
      sessionId,
      runId,
      generation,
      control: new Im3BrowserControlSession({
        registry: im3Browser!,
        isEnabled: im3Status,
        signal,
        generation
      })
    }
    im3Bindings.set(bindingId, created)
    return created
  }
  const unsubscribeSettings = settings.subscribe(() => {
    if (im3Browser !== undefined) host.updateIm3BrowserEnabled(im3Status().allowed)
    if (!settings.aiControl()) {
      for (const owner of [...bindings.values()]) drop(owner, true)
      for (const im3 of [...im3Bindings.values()]) dropIm3(im3)
      for (const ext of [...externalBindings.values()]) dropExternal(ext)
    } else if (!settings.im3Browser()) {
      for (const im3 of [...im3Bindings.values()]) dropIm3(im3)
    }
  })
  function take(requestId: string): Binding | undefined {
    const pending = queries.get(requestId)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    queries.delete(requestId)
    return pending.owner
  }
  function drop(owner: Binding, revoke: boolean): void {
    if (!bindings.delete(owner.id)) return
    owner.control?.close()
    const document = documents.get(owner.contents)!
    document.owners.delete(owner)
    if (document.owners.size === 0) {
      document.unlisten()
      documents.delete(owner.contents)
    }
    for (const [requestId, pending] of queries) if (pending.owner === owner) take(requestId)
    if (revoke) void host.requestAtGeneration('workspace.status.revoke', { bindingId: owner.id }, owner.generation).catch(() => {})
  }
  function bind(owner: Binding): void {
    const { contents } = owner
    let document = documents.get(contents)
    if (document === undefined) {
      const owners = new Set<Binding>()
      const gone = (): void => { for (const binding of owners) drop(binding, true) }
      const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean): void => {
        if (!inPlace && mainFrame) gone()
      }
      contents.on('did-start-navigation', navigation)
      contents.once('render-process-gone', gone)
      contents.once('destroyed', gone)
      document = { owners, unlisten: () => {
        contents.removeListener('did-start-navigation', navigation)
        contents.removeListener('render-process-gone', gone)
        contents.removeListener('destroyed', gone)
      } }
      documents.set(contents, document)
    }
    document.owners.add(owner)
    bindings.set(owner.id, owner)
  }
  const unsubscribe = host.subscribeEvents(event => {
    if (event.method === 'host.disconnected') {
      for (const owner of bindings.values()) drop(owner, false)
      for (const im3 of [...im3Bindings.values()]) dropIm3(im3)
      for (const ext of [...externalBindings.values()]) dropExternal(ext)
    } else if (event.method === 'run.started') {
      const p = event.params as { sessionId: string; turnId?: string; runId?: string }
      for (const owner of bindings.values()) if (owner.sessionId === p.sessionId && owner.inputId === p.turnId) owner.runId = p.runId
    } else if (event.method === 'run.completed' || event.method === 'run.failed') {
      const p = event.params as { sessionId: string; runId?: string }
      for (const owner of bindings.values()) if (p.runId !== undefined && owner.sessionId === p.sessionId && owner.runId === p.runId) drop(owner, false)
      for (const im3 of [...im3Bindings.values()]) if (p.runId !== undefined && im3.sessionId === p.sessionId && im3.runId === p.runId) dropIm3(im3)
      for (const ext of [...externalBindings.values()]) if (p.runId !== undefined && ext.sessionId === p.sessionId && ext.runId === p.runId) dropExternal(ext)
    }
  })
  signal.addEventListener('abort', () => {
    unsubscribe()
    unsubscribeSettings()
    offIm3ExternalOpen?.()
    host.setWorkspaceStatusSink(null)
    for (const owner of bindings.values()) drop(owner, true)
    for (const im3 of [...im3Bindings.values()]) dropIm3(im3)
    for (const ext of [...externalBindings.values()]) dropExternal(ext)
  }, { once: true })

  const answer = (requestId: string, value: WorkspaceStatus, generation: number): void => {
    void host.requestAtGeneration('workspace.status.result', { requestId, value }, generation).catch(() => {})
  }
  const shouldRouteToExternal = (request: BrowserRequest, existingExt: ExternalBinding | undefined): boolean => {
    const op = request.operation
    if (op.type === 'execute') return existingExt?.control.hasPermit(op.permit) === true
    if (op.command.kind === 'act' && op.command.action === 'open') {
      if (op.command.browser === 'chrome' || op.command.browser === 'edge') return true
      if (op.command.browser === 'builtin' || op.command.target.startsWith('link:')) return false
      return settings.defaultOpenBrowser() !== 'builtin'
    }
    return externalManager.hasPage(op.command.target)
  }
  const shouldRouteToIm3 = (request: BrowserRequest, owner: Binding | undefined, existingIm3: Im3Binding | undefined): boolean => {
    if (im3Browser === undefined) return false
    if (!owner) return true
    const op = request.operation
    if (op.type === 'execute') return existingIm3?.control.hasPermit(op.permit) === true
    if (op.command.kind === 'act' && op.command.action === 'open') return false
    const { target } = op.command
    return im3Browser.hasPage(target) || (!owner.control && (target === 'visible' || target === 'selected'))
  }
  host.setWorkspaceStatusSink((event, generation) => {
    if (event.method === 'browser.control.request' && isBrowserRequest(event.params)) {
      const request = event.params
      const owner = bindings.get(request.bindingId)
      const validDesktop = owner?.generation === generation && owner.sessionId === request.sessionId && owner.runId === request.runId
      const existingExt = externalBindings.get(request.bindingId)
      if (validDesktop && shouldRouteToExternal(request, existingExt)) {
        const enabled = externalStatus()
        if (!enabled.allowed) {
          void host.requestAtGeneration('browser.control.result', {
            requestId: request.requestId, value: browserBlocked(enabled.reason!)
          }, generation).catch(() => {})
          return
        }
        const ext = getOrCreateExternal(request.bindingId, request.sessionId, request.runId, generation)
        void Promise.resolve(ext.control.request(request)).then(value => host.requestAtGeneration('browser.control.result', {
          requestId: request.requestId, value
        }, generation)).catch(() => dropExternal(ext))
        return
      }
      const existingIm3 = im3Bindings.get(request.bindingId)
      if (shouldRouteToIm3(request, owner, existingIm3)) {
        if (generation !== host.getGeneration()) return
        const enabled = im3Status()
        if (!enabled.allowed) {
          void host.requestAtGeneration('browser.control.result', {
            requestId: request.requestId, value: browserBlocked(enabled.reason!)
          }, generation).catch(() => {})
          return
        }
        const im3 = getOrCreateIm3(request.bindingId, request.sessionId, request.runId, generation)
        void Promise.resolve(im3.control.request(request)).then(value => host.requestAtGeneration('browser.control.result', {
          requestId: request.requestId, value
        }, generation)).catch(() => dropIm3(im3))
        return
      }
      const result = validDesktop ? owner.control?.request(request) : undefined
      void Promise.resolve(result).then(value => host.requestAtGeneration('browser.control.result', {
        requestId: request.requestId, value: value ?? browserBlocked('本轮桌面绑定已失效')
      }, generation)).catch(() => owner?.control?.close())
      return
    }
    if (event.method === 'browser.control.cancel') {
      const p = event.params
      if (p && typeof p === 'object' && 'bindingId' in p && 'requestId' in p && isWorkspaceId(p.bindingId) && isWorkspaceId(p.requestId)) {
        const owner = bindings.get(p.bindingId)
        if (owner?.generation === generation) owner.control?.cancel(p.requestId)
        const im3 = im3Bindings.get(p.bindingId)
        if (im3?.generation === generation) im3.control.cancel(p.requestId)
        const ext = externalBindings.get(p.bindingId)
        if (ext?.generation === generation) ext.control.cancel(p.requestId)
      }
      return
    }
    if (event.method === 'workspace.status.closed') {
      const bindingId = (event.params as { bindingId?: unknown } | null)?.bindingId
      const owner = isWorkspaceId(bindingId) ? bindings.get(bindingId) : undefined
      if (owner?.generation === generation) drop(owner, false)
      const im3 = isWorkspaceId(bindingId) ? im3Bindings.get(bindingId) : undefined
      if (im3?.generation === generation) dropIm3(im3)
      const ext = isWorkspaceId(bindingId) ? externalBindings.get(bindingId) : undefined
      if (ext?.generation === generation) dropExternal(ext)
      return
    }
    if (event.method === 'workspace.status.cancel') {
      const requestId = (event.params as { requestId?: unknown } | null)?.requestId
      if (isWorkspaceId(requestId) && queries.get(requestId)?.owner.generation === generation) take(requestId)
      return
    }
    const request = event.params
    if (event.method !== 'workspace.status.request' || !isWorkspaceStatusRequest(request)) return
    if (request.source === 'external') {
      const owner = bindings.get(request.bindingId)
      if (!owner || owner.generation !== generation || owner.sessionId !== request.sessionId || !externalStatus().allowed) {
        answer(request.requestId, { status: 'disabled' }, generation)
        return
      }
      void externalManager.snapshot(request.offset, request.revision).then(
        value => answer(request.requestId, value, generation),
        () => answer(request.requestId, { status: 'unavailable' }, generation)
      )
      return
    }
    if (request.source === 'im3') {
      if (generation !== host.getGeneration()) return
      if (!im3Status().allowed) {
        answer(request.requestId, { status: 'disabled' }, generation)
        return
      }
      void im3Browser!.snapshot(request.offset, request.revision).then(
        value => answer(request.requestId, value, generation),
        () => answer(request.requestId, { status: 'unavailable' }, generation)
      )
      return
    }
    const owner = bindings.get(request.bindingId)
    if (!owner || owner.restricted || signal.aborted || owner.generation !== generation || owner.sessionId !== request.sessionId) {
      answer(request.requestId, { status: 'unavailable' }, generation)
      return
    }
    try {
      owner.check()
      if (queries.has(request.requestId)) return
      const timer = setTimeout(() => take(request.requestId), WORKSPACE_QUERY_TIMEOUT)
      queries.set(request.requestId, { owner, timer })
      const window = nativeWindow(deps)
      owner.contents.send(IPC.workspaceStatusRequest, request,
        window === null || window.isDestroyed() ? 'unknown' : window.isVisible() && !window.isMinimized())
    } catch {
      drop(owner, true)
    }
  })

  handleTrusted(IPC.desktopSubmit, async (event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || !('input' in raw)) throw new Error('聊天提交格式不合法')
    const input = raw.input as AgentSubmitParams | null
    if (input === null || typeof input !== 'object' || !isWorkspaceId(input.inputId) || !isWorkspaceId(input.sessionId) || typeof input.text !== 'string')
      throw new Error('聊天提交缺少会话或输入身份')
    const snapshot = 'snapshot' in raw
      ? parseWorkspaceStatus(raw.snapshot, WORKSPACE_SUMMARY_LIMIT) ?? { status: 'unavailable' as const } : undefined
    const generation = host.getGeneration()
    const status = host.getStatus()
    if (status.workspaceContextVersion !== 1) {
      if (input.references !== undefined) throw new Error('当前引擎不支持工作区引用，请更新或转为纯文字')
      return host.requestAtGeneration('agent.submit', input, generation)
    }
    if (input.references !== undefined) {
      const references = parseReferenceInput(input.references, typeof input.text === 'string' ? input.text : '')
      if (!references) throw new Error('工作区引用格式不合法')
      const supported = supportedReferenceSources(status)
      const unsupported = references.items.findIndex(item => !supported.includes(item.source.kind))
      if (unsupported >= 0) throw new Error('当前引擎不支持第 ' + (unsupported + 1) + ' 条引用，请更新引擎或移除该项')
    }
    const runtime = status.browserControlVersion === 1 ? currentBrowserRuntime() : undefined
    const window = runtime && nativeWindow(deps)
    const im3Allowed = im3Status().allowed
    const externalAllowed = settings.aiControl() && status.browserFeatures?.includes('external-browser') === true
    const shared = snapshot !== undefined && snapshot.status !== 'disabled'
    const targets = runtime && window ? new BrowserTargets(runtime, event.sender, input, snapshot) : undefined
    if (!shared && !targets?.available && !im3Allowed && !externalAllowed) return host.requestAtGeneration('agent.submitDesktop', { input }, generation)

    const contents = event.sender
    const owner: Binding = {
      id: randomUUID(), sessionId: input.sessionId, inputId: input.inputId, generation, contents,
      restricted: !shared,
      check: captureCaller(event, ['main'])
    }
    const actions = BROWSER_ACTIONS.filter(action => status.browserActions?.includes(action))
    const features = BROWSER_FEATURES.filter(feature => status.browserFeatures?.includes(feature))
    if (settings.aiControl() && runtime && window && targets && (shared || targets.available) && actions.length) {
      owner.control = new BrowserControlSession(targets, runtime, window, actions, () => {
        owner.check()
        if (bindings.get(owner.id) !== owner || generation !== host.getGeneration()) throw new Error('桌面绑定已结束')
      }, (action) => {
        void host.requestAtGeneration('browser.control.interrupt', { bindingId: owner.id, action }, generation).catch(() => {})
      }, features)
    }
    const attachBrowser = Boolean((owner.control || im3Allowed || externalAllowed) && actions.length)
    bind(owner)
    try {
      const result = await host.requestAtGeneration('agent.submitDesktop', { input, workspace: {
        bindingId: owner.id, snapshot: snapshot ?? { status: 'disabled' },
        ...(attachBrowser && { browser: { version: 1 as const, actions, ...(features.length && { features }) } })
      } }, generation)
      // 幂等回执可能没有 run.started，此次创建的绑定没有被运行消费。
      if (owner.runId !== result.runId) drop(owner, true)
      return result
    } catch (error) {
      drop(owner, true)
      throw error
    }
  })
  registerBrowserControlIpc(deps, (sender, generation, answer) => {
    for (const owner of bindings.values()) if (owner.contents === sender && owner.generation === generation)
      owner.control?.respond(answer)
  })
  handleTrusted(IPC.workspaceStatusResult, async (event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || !('requestId' in raw) || !isWorkspaceId(raw.requestId)) return
    const owner = queries.get(raw.requestId)?.owner
    if (owner === undefined || owner.contents !== event.sender || owner.generation !== host.getGeneration()) return
    owner.check()
    take(raw.requestId)
    const value = 'value' in raw ? parseWorkspaceStatus(raw.value) : undefined
    const enriched = value && await owner.control?.shareTabs(value)
    if (bindings.get(owner.id) !== owner) return
    answer(raw.requestId, enriched ?? value ?? { status: 'unavailable' }, owner.generation)
  })
  handleTrusted(IPC.desktopSubmission, (_event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || !('sessionId' in raw) || !isWorkspaceId(raw.sessionId) ||
        !('inputId' in raw) || !isWorkspaceId(raw.inputId)) throw new Error('缺少发送记录身份')
    return host.requestAtGeneration('agent.desktopSubmission', { sessionId: raw.sessionId, inputId: raw.inputId }, host.getGeneration())
  })
}
