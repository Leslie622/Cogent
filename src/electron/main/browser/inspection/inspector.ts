/** 单个已授权 guest 的调试连接。frame 关系从实际 DOM 宿主与扁平子会话交叉核实。 */
import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { installDocumentQueries, type DocumentArgs, type DocumentCommand, type DocumentResult } from './document.mjs'

interface FrameTree { frameTree: { frame: { id: string } } }
interface Evaluation<T> { result: { value?: T; objectId?: string }; exceptionDetails?: unknown }
interface ChildSession { session: string; parent?: string; init?: Promise<void> }
export interface FrameWorld { id: string; session?: string; contextId: number }
const worldName = 'cogent-browser-reference'
const worldSlot = '__cogentBrowserReference'
const autoAttach = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] }
const deadline = 3500

export class GuestInspector {
  private readonly worlds = new Map<string, Promise<FrameWorld>>()
  private readonly children = new Map<string, ChildSession>()
  private readonly controller = new AbortController()
  private readonly owner = randomUUID()
  private attached = false
  private revision = 0
  get id() { return this.owner }
  get generation() { return this.revision }
  get signal() { return this.controller.signal }

  constructor(private readonly guest: WebContents, private readonly invalidated: (reason: string) => void) {}

  async start(colorScheme?: 'light' | 'dark' | 'system'): Promise<FrameWorld> {
    this.signal.throwIfAborted()
    const connection = this.guest.debugger
    if (connection.isAttached()) throw new Error('网页调试器正在使用中，请关闭开发者工具后重试')
    connection.attach('1.3')
    this.attached = true
    connection.on('message', this.onMessage)
    connection.on('detach', this.onDetach)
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

  private readonly onMessage = (_event: Electron.Event, method: string, params: Record<string, unknown>, session?: string) => {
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

  private send<T>(method: string, params: object = {}, session?: string): Promise<T> {
    const { signal } = this.controller
    signal.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const message = '网页响应超时，请重试'
        finish(() => reject(new Error(message)))
        this.invalidated(message)
      }, deadline)
      const cancel = () => finish(() => reject(new Error('网页操作已结束')))
      function finish(callback: () => void) {
        clearTimeout(timeout)
        signal.removeEventListener('abort', cancel)
        callback()
      }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        void this.guest.debugger.sendCommand(method, params, session).then(
          value => finish(() => resolve(value as T)), error => finish(() => reject(error instanceof Error ? error : new Error(String(error))))
        )
      } catch (error) { finish(() => reject(error instanceof Error ? error : new Error(String(error)))) }
    })
  }

  /** 仅允许受控输入，调用方不得透传任意调试命令。 */
  input(frame: FrameWorld, method: 'Input.insertText' | 'Input.dispatchKeyEvent' | 'Input.dispatchMouseEvent', params: object) {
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

  attachFile(frame: FrameWorld, node: number, path: string) {
    return this.withNode(frame, node, async objectId => {
      await this.send('DOM.setFileInputFiles', { objectId, files: [path] }, frame.session)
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

  close() {
    if (this.controller.signal.aborted) return
    this.controller.abort(new Error('网页操作已结束'))
    this.worlds.clear()
    this.children.clear()
    if (this.guest.isDestroyed()) return
    const connection = this.guest.debugger
    connection.removeListener('message', this.onMessage)
    connection.removeListener('detach', this.onDetach)
    if (this.attached && connection.isAttached()) connection.detach()
    this.attached = false
  }
}
