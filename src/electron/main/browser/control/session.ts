/** 一轮可操作已授权标签；无常驻遮罩，用户真实鼠标/滚轮/键盘输入立即中断在途写入，观察生命周期与写入占用解耦。 */
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserWindow } from 'electron'
import { browserBlocked, isBrowserReadOnlyCommand, resolveDevServerUrl, type BrowserAction, type BrowserCommand, type BrowserFeature, type BrowserInterruption, type BrowserReply, type BrowserRequest } from '../../../../protocol'
import type { ControlNotice, ControlResponse } from '../../../../shared/browser/control'
import { stripUrlSensitiveQuery } from '../../../../shared/browser'
import { IPC } from '../../../../shared/ipc'
import type { BrowserTabRuntime } from '../runtime'
import type { Tab } from '../state'
import { PageExecutor } from './executor'
import { navigateControl } from './navigation'
import { BrowserTargets, ControlError, describe, type Target } from './targets'

type Permit = { id: string; target: Target; command: BrowserCommand; document: number; revision: number; url: string; expectedTabId?: string }
type OpenPermit = { id: string; open: string; returnObservation: 'summary' | 'full' | 'none'; expectedTabId?: string }
type Task = { id: string; cancel: AbortController; writing?: AbortController }

function recordTimeline(tab: Tab, action: string, detail: string, ok: boolean) {
  if (tab.profile.private) return
  const list = tab.controlTimeline ??= []
  if (list.length >= 12) list.shift()
  list.push({ action, detail: detail.slice(0, 120), at: Date.now(), document: tab.document, ok })
}

export class BrowserControlSession {
  private readonly executor: PageExecutor
  private permit?: Permit | OpenPermit
  private task?: Task
  private review?: string
  private notice?: ControlNotice
  private ready?: () => void
  private occupied?: Tab
  private visibilityProbe?: { key: string; finish: (visible: boolean) => void }
  private stopped = false
  private readonly owner: NonNullable<Tab['control']> = {
    cancel: (reason) => this.stopWriting(reason),
    stop: () => this.close()
  }

  constructor(
    private readonly targets: BrowserTargets,
    private readonly runtime: BrowserTabRuntime,
    private readonly window: BrowserWindow,
    private readonly actions: readonly BrowserAction[],
    private readonly check: () => void,
    private readonly notify: (action: BrowserInterruption['action'], record?: string) => void,
    private readonly features: readonly BrowserFeature[] = []
  ) {
    this.executor = new PageExecutor(runtime, features.includes('page-results') ? targets : undefined, tab => this.confirmVisible(tab))
  }

  private send(notice: ControlNotice) {
    this.notice = notice
    if (!this.targets.owner.isDestroyed()) this.targets.owner.send(IPC.browserControlNotice, notice)
  }

  private releaseOccupancy(clearAllObservations = false) {
    const tab = this.occupied
    if (tab?.control === this.owner) delete tab.control
    this.window.removeListener('minimize', this.owner.cancel)
    this.occupied = undefined
    this.ready = undefined
    this.review = undefined
    this.permit = undefined
    // 仅在会话彻底关闭时清空全部观察；日常释放占用绝不清空同页有效观察。
    if (clearAllObservations) this.executor.reset()
  }

  private endNotice() {
    if (!this.notice) return
    this.send({ ...this.notice, state: 'end' })
    this.notice = undefined
  }

  private stopWriting(reason = '网页已离开前台，请核对当前目标') {
    this.task?.writing?.abort(new ControlError(typeof reason === 'string' ? reason : '窗口已最小化'))
    this.releaseOccupancy()
    this.endNotice()
  }

  private interrupt(action: BrowserInterruption['action']) {
    if (this.stopped) return
    if (action === 'restrict') {
      this.targets.restrict()
      this.executor.reset()
    }
    this.task?.cancel.abort()
    this.visibilityProbe?.finish(false)
    this.releaseOccupancy(action === 'stop')
    if (action === 'stop') this.stopped = true
    this.endNotice()
    this.notify(action)
  }

  async shareTabs(snapshot: import('../../../../protocol').WorkspaceStatus) {
    const enriched = this.targets.addWorkspacePage(snapshot)
    if (!this.features.includes('page-results')) return snapshot
    if (enriched.status !== 'ok' || !enriched.visibleTarget) return enriched
    const target = this.targets.get(enriched.visibleTarget)
    if (!await this.confirmVisible(target.tab) || this.runtime.visibleControlTab(this.targets.owner, this.targets.input.sessionId) !== target.tab) return { ...enriched, visibleTarget: null }
    return enriched
  }
  restrict() { this.interrupt('restrict') }
  close() { this.interrupt('stop') }
  cancel(id: string) { if (this.task?.id === id) this.task.cancel.abort() }

  respond({ key, action }: ControlResponse) {
    if (this.visibilityProbe?.key === key) {
      this.visibilityProbe.finish(action === 'ready' && !this.stopped)
      return
    }
    if (key !== this.notice?.key || this.stopped) return
    this.check()
    if (action === 'settle' && this.review && this.notice.pendingSince && !this.task && this.occupied?.state.active) {
      this.notify('settle', this.review)
      this.review = undefined
      this.send({ ...this.notice, pendingSince: undefined })
    } else if (action === 'ready') this.ready?.()
    else if (action === 'hidden') this.stopWriting()
    else if (action === 'stop') this.interrupt('stop')
  }

  private confirmVisible(tab: Tab): Promise<boolean> {
    this.visibilityProbe?.finish(false)
    if (this.stopped || this.targets.owner.isDestroyed() || !tab.state.active) return Promise.resolve(false)
    const key = randomUUID()
    return new Promise(resolve => {
      const finish = (visible: boolean) => {
        clearTimeout(timer)
        this.visibilityProbe = undefined
        resolve(visible)
      }
      const timer = setTimeout(() => finish(false), 300)
      this.visibilityProbe = { key, finish }
      this.targets.owner.send(IPC.browserControlNotice, { key, state: 'probe', sessionId: tab.state.scopeId,
        tabId: tab.state.tabId, lease: tab.state.lease, title: '' } satisfies ControlNotice)
    })
  }

  private prepare(command: BrowserCommand): BrowserReply {
    // 新准备会替换旧许可：先撤销旧许可，失败路径也不能把上一次（可能含已解析凭据值）的许可留在内存里。
    this.permit = undefined
    const read = isBrowserReadOnlyCommand(command)
    if (command.kind === 'evaluate' && !this.features.includes('evaluate'))
      return browserBlocked('此桌面版本没有启用脚本执行')
    if (command.kind === 'act' && !this.actions.includes(command.action))
      return browserBlocked('此桌面版本没有启用该动作')
    if (command.kind === 'act' && command.action === 'open') {
      const url = command.devServerPort !== undefined
        ? this.targets.resolveUrl(resolveDevServerUrl(command.devServerPort, command.url))
        : command.url !== undefined ? this.targets.resolveUrl(command.url) : this.targets.link(command.target)
      const id = randomUUID()
      this.permit = { id, open: url, returnObservation: command.returnObservation ?? 'summary', expectedTabId: this.runtime.visibleControlTab(this.targets.owner, this.targets.input.sessionId)?.state.tabId }
      return { state: 'prepared', permit: id, scope: 'open', summary: '打开网址 · ' + new URL(url).origin }
    }
    const target = this.targets.get(command.target)
    const { tab } = target
    if (!read && tab.control && tab.control !== this.owner) throw new ControlError('当前网页已有操作正在执行')
    const needsActive = command.kind === 'act'
      ? command.action !== 'display' && command.action !== 'colorScheme' && command.action !== 'resize' && command.action !== 'dialog'
      : command.kind === 'evaluate' ? true
        : Boolean(command.kind === 'observe' && (command.picture || command.savePicture))
    if (needsActive && !tab.state.active) {
      throw new ControlError('目标网页 ' + target.page + ' 当前在后台。可只读观察；如需操作该页请 display，切换任务请先核对 workspace_status 的 visibleTarget')
    }
    const id = randomUUID()
    this.permit = { id, target, command, document: tab.document, revision: tab.visibilityRevision ?? 0, url: tab.guest!.getURL(),
      ...(command.kind === 'act' && command.action === 'display' && { expectedTabId: this.runtime.visibleControlTab(this.targets.owner, this.targets.input.sessionId)?.state.tabId }) }
    // 作用域带可见性修订与当前 URL 指纹：决策/二次准备期间切页、切标签或同文档改址都会使许可失效。
    const urlFingerprint = createHash('sha256').update(tab.guest!.getURL()).digest('hex').slice(0, 16)
    const scope = [target.page.slice(5), tab.document, tab.visibilityRevision ?? 0, urlFingerprint,
      command.kind === 'observe' && (command.picture || command.savePicture) ? 'image' : 'text',
      command.kind === 'observe' && command.diagnostics ? 'diagnostics' : 'normal'].join('-')
    const summary = describe(command, target) + this.executor.summary(command, target)
    return { state: 'prepared', permit: id, summary, scope }
  }

  private async ensureVisible(target: Target, command: BrowserCommand, signal: AbortSignal, pendingSince?: number, expectedTabId?: string) {
    const tab = target.tab
    const previous = this.targets.initial
    const show = command.kind === 'act' && command.action === 'display'
    const alreadyBound = this.occupied === tab
    if (!alreadyBound) {
      this.releaseOccupancy(false)
      this.occupied = tab
      tab.control = this.owner
      this.window.on('minimize', this.owner.cancel)
    }
    // 每条写入请求使用新的展示键，旧 hidden 不会取消下一条请求。
    await this.waitForPresentation({
      key: randomUUID(), pendingSince, expectedTabId, state: show ? 'show' : 'check', title: describe(command, target),
      sessionId: tab.state.scopeId, tabId: tab.state.tabId, lease: tab.state.lease,
      ...(previous && previous !== tab && { previous: { tabId: previous.state.tabId, lease: previous.state.lease } })
    }, signal)
  }

  private waitForPresentation(notice: ControlNotice, signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<void>((resolve, reject) => {
      const cancel = () => {
        signal.removeEventListener('abort', cancel)
        this.ready = undefined
        reject(new ControlError('操作中止，未取得可见网页'))
      }
      this.ready = () => {
        signal.removeEventListener('abort', cancel)
        this.ready = undefined
        resolve()
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.send(notice)
    })
  }

  private async open(url: string, returnObservation: 'summary' | 'full' | 'none', signal: AbortSignal, expectedTabId?: string): Promise<BrowserReply> {
    if (!this.runtime.controlUrl(url)) throw new ControlError('链接已不可用')
    const check = () => {
      signal.throwIfAborted()
      this.check()
      if (this.window.isDestroyed() || !this.window.isVisible() || this.window.isMinimized())
        throw new ControlError('窗口已隐藏或最小化')
    }
    check()
    this.releaseOccupancy(false)
    const { owner, input: { sessionId }, initial } = this.targets
    const tabId = randomUUID()
    await this.waitForPresentation({
      key: randomUUID(), state: 'open', sessionId, tabId, lease: '', expectedTabId, title: '打开网址 · ' + new URL(url).origin,
      ...(initial && { previous: { tabId: initial.state.tabId, lease: initial.state.lease } })
    }, signal)
    for (;;) {
      check()
      const tab = this.runtime.controlTab(owner, sessionId, tabId)
      if (tab?.state.active && tab.guest?.getURL().startsWith('about:blank#')) {
        if (tab.control) throw new ControlError('新标签已有操作正在执行')
        this.occupied = tab
        tab.control = this.owner
        this.owner.busy = true
        this.window.on('minimize', this.owner.cancel)
        try {
          await navigateControl(this.runtime, tab, { url }, url, signal, () => {
            check()
            if (!tab.state.active || tab.control !== this.owner) throw new ControlError('已离开新标签')
          })
          const target = this.targets.opened(tab)
          recordTimeline(tab, 'open', target.site, true)
          this.send({ ...this.notice!, state: 'check', lease: tab.state.lease })
          return await this.executor.readbackAfter(target, returnObservation, {
            page: target.page, opened: true, url: stripUrlSensitiveQuery(tab.guest.getURL())
          }, signal, check)
        } finally {
          this.owner.busy = false
          if (this.occupied !== tab) {
            if (tab.control === this.owner) delete tab.control
            this.releaseOccupancy(false)
          }
        }
      }
      await delay(30, undefined, { signal })
    }
  }

  async request(request: BrowserRequest): Promise<BrowserReply> {
    if (this.stopped || this.task) return browserBlocked('页面已停止或正在操作')
    const remaining = request.deadline - Date.now()
    if (remaining <= 0 || remaining > 120000) return browserBlocked('操作时限无效')
    const task: Task = { id: request.requestId, cancel: new AbortController() }
    this.task = task
    const { signal } = task.cancel
    const timer = setTimeout(() => task.cancel.abort(), remaining)
    let dispatched = false
    let activeTab: Tab | undefined
    let label = ''
    try {
      this.check()
      const op = request.operation
      if (op.type === 'prepare') return this.prepare(op.command)
      const permit = this.permit
      this.permit = undefined
      if (!permit || op.permit !== permit.id) throw new ControlError('网页操作许可已失效')
      if ('open' in permit) {
        task.writing = new AbortController()
        return await this.open(permit.open, permit.returnObservation, AbortSignal.any([signal, task.writing.signal]), permit.expectedTabId)
      }
      const { command, target } = permit
      const { tab } = target
      activeTab = tab
      label = describe(command, target)
      const read = isBrowserReadOnlyCommand(command)
      const needsActive = command.kind === 'act'
        ? command.action !== 'display' && command.action !== 'colorScheme' && command.action !== 'resize' && command.action !== 'dialog'
        : command.kind === 'evaluate' ? true
          : Boolean(command.kind === 'observe' && (command.picture || command.savePicture))
      const guard = () => {
        signal.throwIfAborted()
        this.check()
        if (Date.now() >= request.deadline || this.targets.get(target.page) !== target)
          throw new ControlError('网页目标已改变，请重新选择')
      }
      const inputGuard = () => {
        guard()
        task.writing?.signal.throwIfAborted()
        if (this.window.isDestroyed() || this.window.isMinimized() ||
            (!read && tab.control && tab.control !== this.owner)) throw new ControlError('窗口或目标已改变，请重新选择')
      }
      inputGuard()
      if ((tab.visibilityRevision ?? 0) !== permit.revision || tab.document !== permit.document || tab.guest!.getURL() !== permit.url)
        throw new ControlError('审批期间切换过标签或网页已变化，请重新观察')
      const present = !read && (needsActive || (command.kind === 'act' && command.action === 'display'))
      if (present) {
        task.writing = new AbortController()
        await this.ensureVisible(target, command, AbortSignal.any([signal, task.writing.signal]), op.pending?.timestamp, permit.expectedTabId)
        this.review = op.pending?.action
        inputGuard()
        if (tab.control !== this.owner || tab.document !== permit.document || tab.guest!.getURL() !== permit.url)
          throw new ControlError('网页已变化，请重新观察')
        if ((command.kind !== 'act' || command.action !== 'display') && (tab.visibilityRevision ?? 0) !== permit.revision)
          throw new ControlError('审批或展示期间切换过网页，请重新观察')
      }
      if (tab.control === this.owner) this.owner.busy = true
      dispatched = true
      const reply = await this.executor.execute(target, command, {
        signal, guard, inputGuard, writeSignal: task.writing ? AbortSignal.any([signal, task.writing.signal]) : signal,
        actionId: op.actionId ?? request.requestId, deadline: request.deadline
      })
      signal.throwIfAborted()
      if (command.kind === 'act' || command.kind === 'evaluate') recordTimeline(tab, command.kind === 'evaluate' ? 'evaluate' : command.action, label, reply.state === 'done')
      return reply
    } catch (error) {
      if (activeTab && dispatched && label) recordTimeline(activeTab, 'error', error instanceof Error ? error.message : '中断', false)
      const reason = error instanceof ControlError ? error.message : signal.aborted ? '网页操作已取消' : '网页不可见、未就绪或连接中断，请核对原页'
      return { state: 'blocked', reason, ...(dispatched ? {} : { unsent: true }) }
    } finally {
      this.owner.busy = false
      clearTimeout(timer)
      this.task = undefined
      this.ready = undefined
      if (request.operation.type === 'execute' && !this.review) {
        this.releaseOccupancy()
        this.endNotice()
      }
    }
  }
}
