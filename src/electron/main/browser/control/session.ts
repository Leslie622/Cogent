/** 一轮只持有一个可见网页。入场、审批、切页和中断均以当前文档及租约为准。 */
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { navigateControl } from './navigation'
import type { BrowserWindow } from 'electron'
import { browserBlocked, type BrowserAction, type BrowserCommand, type BrowserReply, type BrowserRequest, type BrowserInterruption } from '../../../../protocol'
import type { ControlNotice, ControlResponse } from '../../../../shared/browser/control'
import { IPC } from '../../../../shared/ipc'
import { BrowserTargets, ControlError, describe, type Target } from './targets'
import { PageExecutor } from './executor'
import type { BrowserTabRuntime } from '../runtime'
import type { Tab } from '../state'

type Permit = { id: string; target: Target; command: BrowserCommand; document: number; revision: number; url: string }
type OpenPermit = { id: string; open: string }
type Task = { id: string; cancel: AbortController }
export class BrowserControlSession {
  private readonly executor: PageExecutor
  private permit?: Permit | OpenPermit
  private task?: Task
  private review?: string
  private notice?: ControlNotice
  private ready?: () => void
  private target?: Target
  private paused = false
  private stopped = false
  private choosing = false
  private readonly owner: NonNullable<Tab['control']> = { take: () => this.interrupt('take'), stop: () => this.close() }
  constructor(private readonly targets: BrowserTargets, private readonly runtime: BrowserTabRuntime, private readonly window: BrowserWindow,
    private readonly actions: readonly BrowserAction[], private readonly check: () => void, private readonly notify: (action: BrowserInterruption['action'], record?: string) => void) {
    this.executor = new PageExecutor(runtime, active => { this.choosing = active })
  }

  private readonly blur = () => { if (!this.choosing) this.owner.take() }

  private send(notice: ControlNotice) {
    this.notice = notice
    if (!this.targets.owner.isDestroyed()) this.targets.owner.send(IPC.browserControlNotice, notice)
  }

  private release() {
    const tab = this.target?.tab
    if (tab?.control === this.owner) delete tab.control
    this.window.removeListener('blur', this.blur)
    this.window.removeListener('hide', this.owner.take)
    this.window.removeListener('minimize', this.owner.take)
    this.target = undefined
    this.ready = undefined
    this.review = undefined
    this.executor.reset()
    this.permit = undefined
  }

  private interrupt(action: BrowserInterruption['action']) {
    if (this.stopped || (this.paused && action === 'take')) return
    if (action === 'restrict') this.targets.restrict()
    this.task?.cancel.abort()
    this.release()
    if (action === 'stop') this.stopped = true
    if (action === 'take') this.paused = true
    if (action === 'resume') this.paused = false
    if (this.notice) this.send({ ...this.notice, state: this.paused && !this.stopped ? 'paused' : 'end' })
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
      this.close()
    } else if (action === 'ready') this.ready?.()
    else if (action === 'hidden' || action === 'take') this.interrupt('take')
    else if (action === 'stop' || (action === 'resume' && this.paused)) this.interrupt(action)
  }

  private prepare(command: BrowserCommand): BrowserReply {
    if (command.kind === 'act' && !this.actions.includes(command.action))
      return browserBlocked('此桌面版本没有启用该动作')
    if (command.kind === 'act' && command.action === 'open') {
      const url = this.targets.link(command.target)
      const id = randomUUID()
      this.permit = { id, open: url }
      return { state: 'prepared', permit: id, scope: 'open', summary: '新开网页 · ' + new URL(url).origin }
    }
    const target = this.targets.get(command.target)
    const { tab } = target
    if (tab.control && tab.control !== this.owner) throw new ControlError('当前网页已有控制者')
    if (!tab.state.active && !(command.kind === 'act' && command.action === 'display'))
      throw new ControlError('目标网页 ' + target.page + ' 当前不在前台（visible 指发消息时的原页）；请继续操作已在前台的页，或先 display "' + target.page + '"')
    const id = randomUUID()
    this.permit = { id, target, command, document: tab.document, revision: tab.visibilityRevision ?? 0, url: tab.guest!.getURL() }
    const scope = [target.page.slice(5), tab.document, command.kind === 'observe' && command.picture ? 'image' : 'text',
      command.kind === 'observe' && command.diagnostics ? 'diagnostics' : 'normal'].join('-')
    const write = command.kind === 'act' && (command.action === 'batch' || command.action === 'click' || command.action === 'upload' || command.action === 'download')
    const site = createHash('sha256').update(target.site).digest('hex')
    const object = write ? site : undefined
    const summary = describe(command, target) + this.executor.summary(command, target)
    return { state: 'prepared', permit: id, summary, scope, site, object }
  }

  private async display(target: Target, command: BrowserCommand, signal: AbortSignal, pendingSince?: number) {
    const tab = target.tab
    const previous = this.targets.initial
    const show = command.kind === 'act' && command.action === 'display'
    if (this.target?.tab !== tab) {
      this.release()
      this.target = target
      tab.control = this.owner
      this.window.on('blur', this.blur)
      this.window.on('hide', this.owner.take)
      this.window.on('minimize', this.owner.take)
    }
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

  private async open(url: string, signal: AbortSignal): Promise<BrowserReply> {
    if (!this.runtime.controlUrl(url)) throw new ControlError('链接已不可用')
    const check = () => {
      signal.throwIfAborted()
      this.check()
      if (this.window.isDestroyed() || !this.window.isVisible() || !this.window.isFocused() || this.window.isMinimized())
        throw new ControlError('窗口已隐藏或失去焦点')
    }
    check()
    this.release()
    const { owner, input: { sessionId }, initial } = this.targets
    const tabId = randomUUID()
    await this.waitForPresentation({
      key: randomUUID(), state: 'open', sessionId, tabId, lease: '', title: '新开网页 · ' + new URL(url).origin,
      ...(initial && { previous: { tabId: initial.state.tabId, lease: initial.state.lease } })
    }, signal)
    for (;;) {
      check()
      const tab = this.runtime.controlTab(owner, sessionId, tabId)
      if (tab?.state.active && tab.guest?.getURL().startsWith('about:blank#')) {
        if (tab.control) throw new ControlError('新标签已有控制者')
        tab.control = this.owner
        this.window.on('blur', this.blur)
        this.window.on('hide', this.owner.take)
        this.window.on('minimize', this.owner.take)
        try {
          await navigateControl(this.runtime, tab, { url }, url, signal, () => {
            check()
            if (!tab.state.active || tab.control !== this.owner) throw new ControlError('用户离开了新标签')
          })
          const target = this.targets.opened(tab)
          this.target = target
          this.send({ ...this.notice!, state: 'check', lease: tab.state.lease })
          return { state: 'done', data: JSON.stringify({ page: target.page, opened: true }) }
        } finally {
          if (this.target?.tab !== tab) {
            if (tab.control === this.owner) delete tab.control
            this.release()
          }
        }
      }
      await delay(30, undefined, { signal })
    }
  }

  async request(request: BrowserRequest): Promise<BrowserReply> {
    if (this.stopped || this.paused || this.task) return browserBlocked('页面已停止、被接管或正在操作')
    const remaining = request.deadline - Date.now()
    if (remaining <= 0 || remaining > 120000) return browserBlocked('操作时限无效')
    const task = { id: request.requestId, cancel: new AbortController() }
    this.task = task
    const { signal } = task.cancel
    const timer = setTimeout(() => task.cancel.abort(), remaining)
    let dispatched = false
    try {
      this.check()
      const op = request.operation
      if (op.type === 'prepare') return this.prepare(op.command)
      const permit = this.permit
      this.permit = undefined
      if (!permit || op.permit !== permit.id) throw new ControlError('网页操作许可已失效')
      if ('open' in permit) return await this.open(permit.open, signal)
      const { command, target } = permit
      const { tab } = target
      const guard = () => {
        signal.throwIfAborted()
        this.check()
        if (Date.now() >= request.deadline || this.targets.get(command.target) !== target ||
            this.window.isDestroyed() || !this.window.isFocused() || this.window.isMinimized() ||
            (tab.control && tab.control !== this.owner)) throw new ControlError('窗口或目标已改变，请重新选择')
      }
      guard()
      if ((tab.visibilityRevision ?? 0) !== permit.revision || tab.document !== permit.document || tab.guest!.getURL() !== permit.url)
        throw new ControlError('审批期间切换过标签或网页已变化，请重新观察')
      await this.display(target, command, signal, op.pending?.timestamp)
      this.review = op.pending?.action
      guard()
      if (tab.control !== this.owner || tab.document !== permit.document || tab.guest!.getURL() !== permit.url)
        throw new ControlError('网页已变化，请重新观察')
      dispatched = true
      return await this.executor.execute(target, command, signal, guard, op.actionId ?? request.requestId)
    } catch (error) {
      const reason = error instanceof ControlError ? error.message : signal.aborted ? '网页操作已取消' : '网页不可见、未就绪或连接中断，请核对原页'
      return { state: 'blocked', reason, ...(dispatched ? {} : { unsent: true }) }
    } finally {
      clearTimeout(timer)
      this.task = undefined
      this.ready = undefined
    }
  }
}
