/** 桌面工作区查询只在发起运行的主文档和同代 Host 之间转发。 */
import { createHash, randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import {
  isWorkspaceId, isWorkspaceStatusRequest, parseReferenceInput, parseWorkspaceStatus, supportedReferenceSources, WORKSPACE_QUERY_TIMEOUT,
  WORKSPACE_SUMMARY_LIMIT, type AgentSubmitParams, type WorkspaceStatus
} from '../../../protocol'
import { isBrowserRequest, browserBlocked, BROWSER_ACTIONS } from '../../../protocol'
import { BrowserTargets, siteOf } from '../browser/control/targets'
import { BrowserControlSession } from '../browser/control/session'
import { currentBrowserRuntime } from '../browser/runtime'
import { IPC } from '../../../shared/ipc'
import { nativeWindow, type IpcDeps } from './context'
import { captureCaller, handleTrusted } from './trusted'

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

export function registerWorkspaceContextIpc(deps: IpcDeps, signal: AbortSignal): void {
  const { host } = deps
  const bindings = new Map<string, Binding>()
  const documents = new Map<WebContents, { owners: Set<Binding>; unlisten: () => void }>()
  const queries = new Map<string, { owner: Binding; timer: ReturnType<typeof setTimeout> }>()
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
    } else if (event.method === 'run.started') {
      const p = event.params as { sessionId: string; turnId?: string; runId?: string }
      for (const owner of bindings.values()) if (owner.sessionId === p.sessionId && owner.inputId === p.turnId) owner.runId = p.runId
    } else if (event.method === 'run.completed' || event.method === 'run.failed') {
      const p = event.params as { sessionId: string; runId?: string }
      for (const owner of bindings.values()) if (p.runId !== undefined && owner.sessionId === p.sessionId && owner.runId === p.runId) drop(owner, false)
    }
  })
  signal.addEventListener('abort', () => {
    unsubscribe()
    host.setWorkspaceStatusSink(null)
    for (const owner of bindings.values()) drop(owner, true)
  }, { once: true })

  const answer = (requestId: string, value: WorkspaceStatus, generation: number): void => {
    void host.requestAtGeneration('workspace.status.result', { requestId, value }, generation).catch(() => {})
  }
  host.setWorkspaceStatusSink((event, generation) => {
    if (event.method === 'browser.control.request' && isBrowserRequest(event.params)) {
      const request = event.params
      const owner = bindings.get(request.bindingId)
      const valid = owner?.generation === generation && owner.sessionId === request.sessionId && owner.runId === request.runId
      const result = valid ? owner.control?.request(request) : undefined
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
      }
      return
    }
    if (event.method === 'workspace.status.closed') {
      const bindingId = (event.params as { bindingId?: unknown } | null)?.bindingId
      const owner = isWorkspaceId(bindingId) ? bindings.get(bindingId) : undefined
      if (owner?.generation === generation) drop(owner, false)
      return
    }
    if (event.method === 'workspace.status.cancel') {
      const requestId = (event.params as { requestId?: unknown } | null)?.requestId
      if (isWorkspaceId(requestId) && queries.get(requestId)?.owner.generation === generation) take(requestId)
      return
    }
    const request = event.params
    if (event.method !== 'workspace.status.request' || !isWorkspaceStatusRequest(request)) return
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
    const shared = snapshot !== undefined && snapshot.status !== 'disabled'
    const targets = runtime && window ? new BrowserTargets(runtime, event.sender, input, snapshot) : undefined
    if (!shared && !targets?.available) return host.requestAtGeneration('agent.submitDesktop', { input }, generation)

    const contents = event.sender
    const owner: Binding = {
      id: randomUUID(), sessionId: input.sessionId, inputId: input.inputId, generation, contents,
      check: captureCaller(event, ['main'])
    }
    const actions = BROWSER_ACTIONS.filter(action => status.browserActions?.includes(action))
    if (runtime && window && targets?.available && actions.length) {
      owner.restricted = !shared
      owner.control = new BrowserControlSession(targets, runtime, window, actions, () => {
        owner.check()
        if (bindings.get(owner.id) !== owner || generation !== host.getGeneration()) throw new Error('桌面绑定已结束')
      }, (action, record) => {
        void host.requestAtGeneration('browser.control.interrupt', { bindingId: owner.id, action, record }, generation).catch(() => {})
      })
    }
    bind(owner)
    try {
      const result = await host.requestAtGeneration('agent.submitDesktop', { input, workspace: {
        bindingId: owner.id, snapshot: snapshot ?? { status: 'disabled' },
        ...(owner.control && { browser: { version: 1 as const, actions } })
      } }, generation)
      // 幂等回执可能没有 run.started，此次创建的绑定没有被运行消费。
      if (owner.runId !== result.runId) drop(owner, true)
      return result
    } catch (error) {
      drop(owner, true)
      throw error
    }
  })
  handleTrusted(IPC.browserControlResponse, (event, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('key' in raw) || !isWorkspaceId(raw.key) || !('action' in raw)) return
    const action = raw.action
    if (action !== 'settle' && action !== 'ready' && action !== 'take' && action !== 'resume' && action !== 'stop' && action !== 'hidden') return
    for (const owner of bindings.values()) if (owner.contents === event.sender && owner.generation === host.getGeneration())
      owner.control?.respond({ key: raw.key, action })
  })
  const objectForTab = (sender: WebContents, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('sessionId' in raw) || !('lease' in raw) ||
        !isWorkspaceId(raw.sessionId) || !isWorkspaceId(raw.lease)) return undefined
    const runtime = host.getStatus().browserControlVersion === 1 ? currentBrowserRuntime() : undefined
    const tab = runtime?.controlTabByLease(sender, raw.sessionId, raw.lease)
    if (!tab) return undefined
    try { return { sessionId: raw.sessionId, object: createHash('sha256').update(siteOf(tab)).digest('hex') } }
    catch { return undefined }
  }
  handleTrusted(IPC.browserControlPending, async (event, raw: unknown) => {
    const resolved = objectForTab(event.sender, raw)
    if (!resolved) return null
    try {
      const reply = await host.requestAtGeneration('browser.control.pending', resolved, host.getGeneration())
      return reply.pending
    } catch { return null }
  })
  handleTrusted(IPC.browserControlSettle, async (event, raw: unknown) => {
    const resolved = objectForTab(event.sender, raw)
    if (!resolved || !raw || typeof raw !== 'object' || !('action' in raw) || !isWorkspaceId(raw.action)) return { settled: false }
    try {
      return await host.requestAtGeneration('browser.control.settle', { ...resolved, action: raw.action }, host.getGeneration())
    } catch { return { settled: false } }
  })
  handleTrusted(IPC.workspaceStatusResult, (event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || !('requestId' in raw) || !isWorkspaceId(raw.requestId)) return
    const owner = queries.get(raw.requestId)?.owner
    if (owner === undefined || owner.contents !== event.sender || owner.generation !== host.getGeneration()) return
    owner.check()
    take(raw.requestId)
    const value = 'value' in raw ? parseWorkspaceStatus(raw.value) : undefined
    if (value) owner.control?.shareTabs(value)
    answer(raw.requestId, value ?? { status: 'unavailable' }, owner.generation)
  })
  handleTrusted(IPC.workspaceStatusRevoke, (event, sessionId: unknown) => {
    if (!isWorkspaceId(sessionId)) return
    for (const owner of bindings.values()) if (owner.contents === event.sender && owner.sessionId === sessionId) {
      if (!owner.control) drop(owner, true)
      else {
        owner.restricted = true
        for (const [id, pending] of queries) if (pending.owner === owner) take(id)
        owner.control.restrict()
      }
    }
  })
  handleTrusted(IPC.desktopSubmission, (_event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || !('sessionId' in raw) || !isWorkspaceId(raw.sessionId) ||
        !('inputId' in raw) || !isWorkspaceId(raw.inputId)) throw new Error('缺少发送记录身份')
    return host.requestAtGeneration('agent.desktopSubmission', { sessionId: raw.sessionId, inputId: raw.inputId }, host.getGeneration())
  })
}
