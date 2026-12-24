/** 单个已授权 guest 的调试连接。frame 关系从实际 DOM 宿主与扁平子会话交叉核实。 */
import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { installDocumentQueries, type DocumentArgs, type DocumentCommand, type DocumentResult } from './document.mjs'
import {
  PLAYWRIGHT_WORLD_NAME,
  captureSafeAriaSnapshot,
  checkPlaywrightActionable,
  ensurePlaywrightInjected,
  type ActionableCheckResult,
  type PlaywrightCdpSender,
  type PlaywrightFrameContext,
  type SafeAriaSnapshot
} from './playwright-runtime'
import { ElectronCdpTransport, isCdpTransport, type CdpTransport } from './transport'

interface FrameTree { frameTree: { frame: { id: string } } }
interface Evaluation<T> { result: { value?: T; objectId?: string }; exceptionDetails?: unknown }
interface ChildSession { session: string; parent?: string; init?: Promise<void> }
export interface FrameWorld { id: string; session?: string; contextId: number }
const worldName = 'cogent-browser-reference'
const worldSlot = '__cogentBrowserReference'
const autoAttach = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] }
const EVAL_WORLD_NAME = 'cogent-user-evaluate'
const EVAL_REPLY_BYTE_LIMIT = 64 * 1024
const deadline = 3500

export class GuestInspector {
  private readonly worlds = new Map<string, Promise<FrameWorld>>()
  private readonly playwrightWorlds = new Map<string, Promise<PlaywrightFrameContext>>()
  private readonly children = new Map<string, ChildSession>()
  private readonly controller = new AbortController()
  private readonly owner = randomUUID()
  private readonly transport: CdpTransport
  private unsubEvent?: () => void
  private unsubDetach?: () => void
  private attached = false
  private revision = 0
  get id() { return this.owner }
  get generation() { return this.revision }
  get signal() { return this.controller.signal }

  constructor(
    source: WebContents | CdpTransport,
    private readonly invalidated: (reason: string) => void,
    private readonly onInput?: () => void
  ) {
    this.transport = isCdpTransport(source) ? source : new ElectronCdpTransport(source)
  }

  async start(colorScheme?: 'light' | 'dark' | 'system'): Promise<FrameWorld> {
    this.signal.throwIfAborted()
    if (this.transport.ownsAttachment || !this.transport.isAttached()) {
      const attaching = this.transport.attach()
      if (attaching instanceof Promise) await attaching
    }
    this.attached = true
    this.unsubEvent = this.transport.onEvent(this.onEvent)
    this.unsubDetach = this.transport.onDetach(this.onDetach)
    await this.send('Page.enable')
    if (colorScheme === 'light' || colorScheme === 'dark') {
      await this.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: colorScheme }] }).catch(() => {})
    }
    await this.send('Target.setAutoAttach', autoAttach)
    return this.mainWorld()
  }

  /** 导航后读取新文档时重新取得主框架的执行上下文。 */
  async mainWorld(): Promise<FrameWorld> {
    const root = await this.send<FrameTree>('Page.getFrameTree')
    return this.world(root.frameTree.frame.id)
  }

  private readonly onDetach = () => {
    this.attached = false
    this.close()
    this.invalidated('网页调试连接已断开')
  }

  private readonly onEvent = (method: string, params: Record<string, unknown>, session?: string) => {
    if (method === 'Target.attachedToTarget') {
      const target = params.targetInfo as { type?: unknown; targetId?: unknown }
      if (target.type === 'iframe' && typeof target.targetId === 'string' && typeof params.sessionId === 'string') {
        const previous = this.children.get(target.targetId)
        if (previous && previous.session !== params.sessionId) this.dropChild(previous.session)
        this.children.set(target.targetId, { session: params.sessionId, parent: session || undefined })
      }
      return
    }
    if (method === 'Target.detachedFromTarget') {
      if (typeof params.sessionId === 'string') this.dropChild(params.sessionId)
      return
    }
    if (method === 'Page.frameNavigated' || method === 'Page.frameDetached' || method === 'Page.navigatedWithinDocument') {
      this.invalidateWorlds()
    }
  }

  private invalidateWorlds() {
    this.revision++
    this.worlds.clear()
    this.playwrightWorlds.clear()
  }

  private dropChild(session: string) {
    const removed = new Set([session])
    // 父 CDP 会话销毁时，子会话也整体失效，不能等待逐个 detach 事件。
    for (const [id, child] of this.children) {
      if (removed.has(child.session) || (child.parent !== undefined && removed.has(child.parent))) {
        removed.add(child.session)
        this.children.delete(id)
      }
    }
    this.invalidateWorlds()
  }

  private send<T>(method: string, params: object = {}, session?: string, timeoutMs = deadline): Promise<T> {
    const { signal } = this.controller
    signal.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const message = '网页响应超时，请重试'
        finish(() => reject(new Error(message)))
        this.invalidated(message)
      }, timeoutMs)
      const cancel = () => finish(() => reject(new Error('网页操作已结束')))
      function finish(callback: () => void) {
        clearTimeout(timeout)
        signal.removeEventListener('abort', cancel)
        callback()
      }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        void this.transport.send<T>(method, params, session).then(
          value => finish(() => resolve(value)), error => finish(() => reject(error instanceof Error ? error : new Error(String(error))))
        )
      } catch (error) { finish(() => reject(error instanceof Error ? error : new Error(String(error)))) }
    })
  }

  /** 标记即将通过原生通道向 guest 派发 Agent 输入，避免误触发无遮罩人工接管。 */
  markInput() {
    this.onInput?.()
  }

  /** 仅允许受控输入，调用方不得透传任意调试命令。 */
  input(frame: FrameWorld, method: 'Input.insertText' | 'Input.dispatchKeyEvent' | 'Input.dispatchMouseEvent', params: object) {
    this.onInput?.()
    return this.send(method, params, frame.session)
  }

  private world(id: string, session?: string): Promise<FrameWorld> {
    const key = (session ?? '') + '/' + id
    const existing = this.worlds.get(key)
    if (existing) return existing
    const create = async () => {
      const result = await this.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: id, worldName }, session)
      const frame = { id, session, contextId: result.executionContextId }
      await this.evaluate(frame, 'globalThis.' + worldSlot + ' = { owner: ' + JSON.stringify(this.owner) + ', ...(' +
        installDocumentQueries.toString() + ')() }; true')
      return frame
    }
    const pending = create().catch(error => {
      if (this.worlds.get(key) === pending) this.worlds.delete(key)
      throw error
    })
    this.worlds.set(key, pending)
    return pending
  }

  private async evaluate<T>(frame: FrameWorld, expression: string, returnByValue = true) {
    const result = await this.send<Evaluation<T>>('Runtime.evaluate', {
      contextId: frame.contextId, expression, returnByValue, silent: true, disableBreaks: true
    }, frame.session)
    if (result.exceptionDetails) throw new Error('网页文档已变化，读取未完成')
    return result.result
  }

  private access() {
    return '(() => {const queries = globalThis.' + worldSlot + '; if (queries?.owner !== ' +
      JSON.stringify(this.owner) + ') throw new Error(); return queries})()'
  }

  async query<K extends DocumentCommand>(frame: FrameWorld, command: K, ...args: DocumentArgs<K>): Promise<DocumentResult<K>> {
    const result = await this.evaluate<DocumentResult<K>>(frame, this.access() + '.commands[' + JSON.stringify(command) + '](...' + JSON.stringify(args) + ')')
    return result.value as DocumentResult<K>
  }

  private async withNode<T>(frame: FrameWorld, id: number, use: (objectId: string) => Promise<T>): Promise<T | undefined> {
    const result = await this.evaluate(frame, this.access() + '.lookup(' + JSON.stringify(id) + ')', false)
    const objectId = result.objectId
    if (!objectId) return
    try { return await use(objectId) }
    finally {
      if (this.attached) void this.send('Runtime.releaseObject', { objectId }, frame.session).catch(() => {})
    }
  }

  attachFile(frame: FrameWorld, node: number, paths: string | readonly string[]) {
    const files: string[] = typeof paths === 'string' ? [paths] : [...paths]
    return this.withNode(frame, node, async objectId => {
      await this.send('DOM.setFileInputFiles', { objectId, files }, frame.session)
      return true
    })
  }

  async child(frame: FrameWorld, node: number) {
    return this.withNode(frame, node, async objectId => {
      const { node: owner } = await this.send<{ node: { frameId?: string; backendNodeId: number } }>('DOM.describeNode', { objectId }, frame.session)
      const frameId = owner.frameId ?? await this.frameForOwner(frame, owner.backendNodeId)
      if (!frameId || frameId === frame.id) return
      const { model } = await this.send<{ model: { border: number[]; content: number[] } }>('DOM.getBoxModel', { objectId }, frame.session)
      const child = this.children.get(frameId)
      if (!child) return { world: await this.world(frameId, frame.session), ...model }
      if (child.parent !== frame.session) return
      child.init ??= this.configureChild(frameId, child.session).catch(error => {
        child.init = undefined
        throw error
      })
      await child.init
      return { world: await this.world(frameId, child.session), ...model }
    })
  }

  private async frameForOwner(frame: FrameWorld, backendNodeId: number) {
    // 跨进程文档的宿主节点可能没有 frameId，仍可从同一调试会话的 frame owner 反查。
    const children = [...this.children].filter(([, child]) => child.parent === frame.session).slice(0, 64)
    for (const [frameId] of children) {
      const match = await this.send<{ backendNodeId: number }>('DOM.getFrameOwner', { frameId }, frame.session).catch(() => undefined)
      if (match?.backendNodeId === backendNodeId) return frameId
    }
  }

  private async configureChild(id: string, session: string) {
    const root = await this.send<FrameTree>('Page.getFrameTree', {}, session)
    if (root.frameTree.frame.id !== id) throw new Error('无法核实网页子框架')
    await this.send('Page.enable', {}, session)
    await this.send('Target.setAutoAttach', autoAttach, session)
  }

  async semanticRole(frame: FrameWorld, node: number): Promise<string | undefined> {
    return this.withNode(frame, node, async objectId => {
      const result = await this.send<{ nodes: Array<{ ignored: boolean; role?: { value?: string } }> }>(
        'Accessibility.getPartialAXTree', { objectId, fetchRelatives: false }, frame.session)
      const first = result.nodes.at(0)
      const role = first?.role?.value
      return !first?.ignored && role && /^[a-zA-Z][a-zA-Z -]{0,39}$/.test(role) ? role : undefined
    }).catch(() => undefined)
  }

  async hasClosedShadow(frame: FrameWorld, node: number): Promise<boolean> {
    const result = await this.withNode(frame, node, objectId => this.send<{ node: { shadowRoots?: Array<{ shadowRootType: string }> } }>(
      'DOM.describeNode', { objectId, depth: 0, pierce: true }, frame.session))
    return result === undefined || result.node.shadowRoots?.some(root => root.shadowRootType === 'closed') === true
  }

  private cdpSender(): PlaywrightCdpSender {
    return { send: (method, params, sessionId) => this.send(method, params, sessionId) }
  }

  /** 在独立于 P3 与用户脚本的隔离世界加载 Playwright 1.59.1 定位与快照内核。 */
  async playwrightWorld(frame: FrameWorld): Promise<PlaywrightFrameContext> {
    const key = (frame.session ?? '') + '/' + frame.id
    const existing = this.playwrightWorlds.get(key)
    if (existing) return existing
    const create = async () => {
      const result = await this.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
        frameId: frame.id,
        worldName: PLAYWRIGHT_WORLD_NAME
      }, frame.session)
      const ctx: PlaywrightFrameContext = { frameId: frame.id, sessionId: frame.session, contextId: result.executionContextId }
      await ensurePlaywrightInjected(this.cdpSender(), ctx)
      return ctx
    }
    const pending = create().catch(error => {
      if (this.playwrightWorlds.get(key) === pending) this.playwrightWorlds.delete(key)
      throw error
    })
    this.playwrightWorlds.set(key, pending)
    return pending
  }

  async ariaSnapshot(frame: FrameWorld, maxControls = 200): Promise<SafeAriaSnapshot> {
    const ctx = await this.playwrightWorld(frame)
    return captureSafeAriaSnapshot(this.cdpSender(), ctx, maxControls)
  }

  /** 将主世界/P3 节点同步登记到 Playwright 隔离世界秘密集合，防止 aria: true 回读泄露普通框 secretRef 明文。 */
  async markPlaywrightSecret(frame: FrameWorld, node: number): Promise<void> {
    const ctx = await this.playwrightWorld(frame)
    await this.withNode(frame, node, async objectId => {
      const { node: info } = await this.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { objectId }, frame.session)
      const resolved = await this.send<{ object?: { objectId?: string } }>('DOM.resolveNode', {
        backendNodeId: info.backendNodeId,
        executionContextId: ctx.contextId
      }, frame.session)
      const targetObjectId = resolved.object?.objectId
      if (!targetObjectId) return
      try {
        await this.send('Runtime.callFunctionOn', {
          objectId: targetObjectId,
          functionDeclaration: 'function() { const s = globalThis.__cogentPlaywrightSecrets; if (s) s.add(this); }',
          silent: true
        }, frame.session)
      } finally {
        if (this.attached) void this.send('Runtime.releaseObject', { objectId: targetObjectId }, frame.session).catch(() => {})
      }
    })
  }

  async checkActionable(
    frame: FrameWorld,
    locator: string,
    options?: { reveal?: boolean; needsEnabled?: boolean; needsEditable?: boolean; needsStable?: boolean; needsHitTarget?: boolean; expectedTag?: string; expectedName?: string }
  ): Promise<ActionableCheckResult> {
    const ctx = await this.playwrightWorld(frame)
    return checkPlaywrightActionable(this.cdpSender(), ctx, locator, options)
  }

  /** 独立执行用户批准的 JS 表达式：支持主世界或专用隔离世界（与 P3/Playwright 分离）、独立超时与 terminateExecution。 */
  async evaluateScript(
    expression: string,
    options: { awaitPromise?: boolean; isolated?: boolean; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<{ value: unknown; world: 'main' | 'isolated'; truncated?: boolean; totalBytes?: number; error?: string }> {
    const timeoutMs = Math.max(100, Math.min(30000, options.timeoutMs ?? 10000))
    const awaitPromise = options.awaitPromise ?? true
    const worldKind: 'main' | 'isolated' = options.isolated ? 'isolated' : 'main'
    const terminate = () => {
      if (this.attached && this.transport.isAlive()) {
        void this.transport.send('Runtime.terminateExecution').catch(() => {})
      }
    }
    const abortSignal = options.signal
    const onAbort = () => terminate()
    abortSignal?.addEventListener('abort', onAbort, { once: true })
    this.controller.signal.addEventListener('abort', onAbort, { once: true })
    let contextId: number | undefined
    try {
      if (worldKind === 'isolated') {
        const root = await this.send<FrameTree>('Page.getFrameTree', {}, undefined, Math.min(timeoutMs, deadline))
        const isolated = await this.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
          frameId: root.frameTree.frame.id,
          worldName: EVAL_WORLD_NAME
        }, undefined, Math.min(timeoutMs, deadline))
        contextId = isolated.executionContextId
      }
      // 同步死循环与 Promise 均绑定本次独立时限，停止/接管时发 Runtime.terminateExecution。
      const raw = await new Promise<Evaluation<unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          terminate()
          reject(new Error('脚本执行超时'))
        }, timeoutMs)
        const cancel = () => {
          clearTimeout(timer)
          reject(new Error('脚本执行已取消'))
        }
        abortSignal?.addEventListener('abort', cancel, { once: true })
        this.controller.signal.addEventListener('abort', cancel, { once: true })
        const trimmed = expression.trim()
        const wrapped = trimmed.endsWith(';') ? trimmed : `(${trimmed})`
        this.transport.send<Evaluation<unknown>>('Runtime.evaluate', {
          ...(contextId !== undefined && { contextId }),
          expression: wrapped,
          awaitPromise,
          returnByValue: true,
          timeout: timeoutMs,
          disableBreaks: true
        }).then(
          val => {
            clearTimeout(timer)
            abortSignal?.removeEventListener('abort', cancel)
            this.controller.signal.removeEventListener('abort', cancel)
            resolve(val)
          },
          err => {
            clearTimeout(timer)
            abortSignal?.removeEventListener('abort', cancel)
            this.controller.signal.removeEventListener('abort', cancel)
            reject(err instanceof Error ? err : new Error(String(err)))
          }
        )
      })
      if (raw.exceptionDetails) {
        const details = raw.exceptionDetails as { text?: string; exception?: { description?: string } }
        return {
          value: null,
          world: worldKind,
          error: String(details.exception?.description ?? details.text ?? '脚本执行异常').slice(0, 1000)
        }
      }
      const resultPayload = raw.result as { value?: unknown; unserializableValue?: string } | undefined
      if (resultPayload?.unserializableValue !== undefined) {
        return { value: resultPayload.unserializableValue, world: worldKind }
      }
      const rawValue = resultPayload?.value
      let serialized: string
      try {
        serialized = JSON.stringify({ value: rawValue === undefined ? null : rawValue, world: worldKind })
      } catch {
        return { value: null, world: worldKind, error: '脚本返回值无法序列化为 JSON' }
      }
      const totalBytes = Buffer.byteLength(serialized, 'utf8')
      if (totalBytes <= EVAL_REPLY_BYTE_LIMIT) {
        return { value: rawValue === undefined ? null : rawValue, world: worldKind }
      }
      const source = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue)
      let preview = source.slice(0, 16000)
      while (preview.length > 0 && Buffer.byteLength(JSON.stringify({ value: preview, world: worldKind, truncated: true, totalBytes }), 'utf8') > EVAL_REPLY_BYTE_LIMIT) {
        preview = preview.slice(0, Math.floor(preview.length * 0.75))
      }
      return { value: preview, world: worldKind, truncated: true, totalBytes }
    } finally {
      abortSignal?.removeEventListener('abort', onAbort)
      this.controller.signal.removeEventListener('abort', onAbort)
    }
  }

  close() {
    if (this.controller.signal.aborted) return
    this.controller.abort(new Error('网页操作已结束'))
    this.worlds.clear()
    this.playwrightWorlds.clear()
    this.children.clear()
    this.unsubEvent?.()
    this.unsubDetach?.()
    this.unsubEvent = undefined
    this.unsubDetach = undefined
    if (this.attached && this.transport.ownsAttachment) {
      void Promise.resolve(this.transport.detach()).catch(() => {})
    }
    this.attached = false
  }
}
