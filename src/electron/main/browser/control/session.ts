/** 一轮可操作已授权标签；移除接管/交还/暂停机制，观察生命周期与写入占用解耦。 */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserWindow } from 'electron'
import { browserBlocked, type BrowserAction, type BrowserCommand, type BrowserInterruption, type BrowserReply, type BrowserRequest } from '../../../../protocol'
import type { ControlNotice, ControlResponse } from '../../../../shared/browser/control'
import { IPC } from '../../../../shared/ipc'
import type { BrowserTabRuntime } from '../runtime'
import type { Tab } from '../state'
import { PageExecutor } from './executor'
import { navigateControl } from './navigation'
import { BrowserTargets, ControlError, describe, type Target } from './targets'

type Permit = { id: string; target: Target; command: BrowserCommand; document: number; revision: number; url: string }
type OpenPermit = { id: string; open: string; returnObservation: 'summary' | 'full' | 'none' }
type Task = { id: string; cancel: AbortController }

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
  private target?: Target
  private stopped = false
  private readonly owner: NonNullable<Tab['control']> = {
    cancel: () => this.interrupt('cancel'),
    stop: () => this.close()
  }

  constructor(
    private readonly targets: BrowserTargets,
    private readonly runtime: BrowserTabRuntime,
    private readonly window: BrowserWindow,
    private readonly actions: readonly BrowserAction[],
    private readonly check: () => void,
    private readonly notify: (action: BrowserInterruption['action'], record?: string) => void
  ) {
    this.executor = new PageExecutor(runtime)
  }

  private send(notice: ControlNotice) {
    this.notice = notice
    if (!this.targets.owner.isDestroyed()) this.targets.owner.send(IPC.browserControlNotice, notice)
  }

  private releaseOccupancy(clearAllObservations = false) {
    const tab = this.target?.tab
    if (tab?.control === this.owner) delete tab.control
    this.window.removeListener('minimize', this.owner.cancel)
    this.target = undefined
    this.ready = undefined
    this.review = undefined
    this.permit = undefined
    // 仅在会话彻底关闭时清空全部观察；日常释放占用绝不清空同页有效观察。
    if (clearAllObservations) this.executor.reset()
  }

  private interrupt(action: BrowserInterruption['action']) {
    if (this.stopped) return
    if (action === 'restrict') {
      this.targets.restrict()
      this.executor.reset()
    }
    this.task?.cancel.abort()
    this.releaseOccupancy(action === 'stop')
    if (action === 'stop') this.stopped = true
    if (this.notice) {
      this.send({ ...this.notice, state: 'end' })
      if (action === 'stop') this.notice = undefined
    }
    this.notify(action)
  }

  shareTabs(snapshot: import('../../../../protocol').WorkspaceStatus) { this.targets.addWorkspacePage(snapshot) }
  restrict() { this.interrupt('restrict') }
  close() { this.interrupt('stop') }
  cancel(id: string) { if (this.task?.id === id) this.task.cancel.abort() }

  respond({ key, action }: ControlResponse) {
    if (key !== this.notice?.key || this.stopped) return
    this.check()
    if (action === 'settle' && this.review && this.notice.pendingSince && !this.task && this.target?.tab.state.active) {
      this.notify('settle', this.review)
      this.review = undefined
      this.send({ ...this.notice, pendingSince: undefined })
    } else if (action === 'ready') this.ready?.()
    else if (action === 'hidden') this.interrupt('cancel')
    else if (action === 'stop') this.interrupt('stop')
  }

  private prepare(command: BrowserCommand): BrowserReply {
    const read = command.kind !== 'act'
    if (command.kind === 'act' && !this.actions.includes(command.action))
      return browserBlocked('此桌面版本没有启用该动作')
    if (command.kind === 'act' && command.action === 'open') {
      const url = command.url !== undefined ? this.targets.resolveUrl(command.url) : this.targets.link(command.target)
      const id = randomUUID()
      this.permit = { id, open: url, returnObservation: command.returnObservation ?? 'summary' }
      return { state: 'prepared', permit: id, scope: 'open', summary: '打开网址 · ' + new URL(url).origin }
    }
    const target = this.targets.get(command.target)
    const { tab } = target
    if (!read && tab.control && tab.control !== this.owner) throw new ControlError('当前网页已有操作正在执行')
    const needsActive = command.kind === 'act'
      ? command.action !== 'display' && command.action !== 'colorScheme' && command.action !== 'resize'
      : Boolean(command.kind === 'observe' && (command.picture || command.savePicture))
    if (needsActive && !tab.state.active) {
      throw new ControlError('目标网页 ' + target.page + ' 当前不在前台；请先调用 display "' + target.page + '"')
    }
    const id = randomUUID()
    this.permit = { id, target, command, document: tab.document, revision: tab.visibilityRevision ?? 0, url: tab.guest!.getURL() }
    const scope = [target.page.slice(5), tab.document, command.kind === 'observe' && (command.picture || command.savePicture) ? 'image' : 'text',
      command.kind === 'observe' && command.diagnostics ? 'diagnostics' : 'normal'].join('-')
    const summary = describe(command, target) + this.executor.summary(command, target)
    return { state: 'prepared', permit: id, summary, scope }
  }

  private async ensureVisible(target: Target, command: BrowserCommand, signal: AbortSignal, pendingSince?: number) {
    const tab = target.tab
    const previous = this.targets.initial
    const show = command.kind === 'act' && command.action === 'display'
    const alreadyBound = this.target?.tab === tab
    if (!alreadyBound) {
      this.releaseOccupancy(false)
      this.target = target
      tab.control = this.owner
      this.window.on('minimize', this.owner.cancel)
    }
    // 已绑定同一标签且当前仍可见时无需重复握手，也不清空观察记录。
    if (alreadyBound && tab.state.active && !show && pendingSince === undefined) return
    await this.waitForPresentation({
      key: randomUUID(), pendingSince, state: show ? 'show' : 'check', title: describe(command, target),
      sessionId: tab.state.scopeId, tabId: tab.state.tabId, lease: tab.state.lease,
      ...(previous && previous !== tab && { previous: { tabId: previous.state.tabId, lease: previous.state.lease } })
    }, signal)
  }

  private waitForPresentation(notice: ControlNotice, signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<void>((resolve, reject) => {
      const cancel = () => reject(new ControlError('操作中止，未取得可见网页'))
      this.ready = () => {
        signal.removeEventListener('abort', cancel)
        this.ready = undefined
        resolve()
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.send(notice)
    })
  }

  private async open(url: string, returnObservation: 'summary' | 'full' | 'none', signal: AbortSignal): Promise<BrowserReply> {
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
      key: randomUUID(), state: 'open', sessionId, tabId, lease: '', title: '打开网址 · ' + new URL(url).origin,
      ...(initial && { previous: { tabId: initial.state.tabId, lease: initial.state.lease } })
    }, signal)
    for (;;) {
      check()
      const tab = this.runtime.controlTab(owner, sessionId, tabId)
      if (tab?.state.active && tab.guest?.getURL().startsWith('about:blank#')) {
        if (tab.control) throw new ControlError('新标签已有操作正在执行')
        tab.control = this.owner
        this.owner.busy = true
        this.window.on('minimize', this.owner.cancel)
        try {
          await navigateControl(this.runtime, tab, { url }, url, signal, () => {
            check()
            if (!tab.state.active || tab.control !== this.owner) throw new ControlError('已离开新标签')
          })
          const target = this.targets.opened(tab)
          this.target = target
          recordTimeline(tab, 'open', target.site, true)
          this.send({ ...this.notice!, state: 'check', lease: tab.state.lease })
          return await this.executor.readbackAfter(target, returnObservation, {
            page: target.page, opened: true, url: tab.guest.getURL()
          }, signal, check)
        } finally {
          this.owner.busy = false
          if (this.target?.tab !== tab) {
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
    const task = { id: request.requestId, cancel: new AbortController() }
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
      if ('open' in permit) return await this.open(permit.open, permit.returnObservation, signal)
      const { command, target } = permit
      const { tab } = target
      activeTab = tab
      label = describe(command, target)
      const read = command.kind !== 'act'
      const needsActive = command.kind === 'act'
        ? command.action !== 'display' && command.action !== 'colorScheme' && command.action !== 'resize'
        : Boolean(command.kind === 'observe' && (command.picture || command.savePicture))
      const guard = () => {
        signal.throwIfAborted()
        this.check()
        if (Date.now() >= request.deadline || this.targets.get(command.target) !== target ||
            this.window.isDestroyed() || this.window.isMinimized() ||
            (!read && tab.control && tab.control !== this.owner)) throw new ControlError('窗口或目标已改变，请重新选择')
      }
      guard()
      if ((tab.visibilityRevision ?? 0) !== permit.revision || tab.document !== permit.document || tab.guest!.getURL() !== permit.url)
        throw new ControlError('审批期间切换过标签或网页已变化，请重新观察')
      const present = !read && (needsActive || command.action === 'display')
      if (present) {
        await this.ensureVisible(target, command, signal, op.pending?.timestamp)
        this.review = op.pending?.action
        guard()
        if (tab.control !== this.owner || tab.document !== permit.document || tab.guest!.getURL() !== permit.url)
          throw new ControlError('网页已变化，请重新观察')
      }
      if (tab.control === this.owner) this.owner.busy = true
      dispatched = true
      const reply = await this.executor.execute(target, command, signal, guard, op.actionId ?? request.requestId)
      if (command.kind === 'act') recordTimeline(tab, command.action, label, reply.state === 'done')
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
    }
  }
}
