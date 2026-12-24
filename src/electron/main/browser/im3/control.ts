/** IM3 业务页控制薄壳：复用共享纯页面控制内核（observe/batch/input/verify），仅保留 IM3 发现、账号代次、写互斥、display 与提交防重提账本。 */
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { WebContents } from 'electron'
import {
  browserBlocked, isBrowserReadOnlyCommand, resolveDevServerUrl,
  type BrowserCommand, type BrowserReply, type BrowserRequest, type BrowserReturnObservation
} from '../../../../protocol'
import { normalizeBrowserOpenUrl, stripUrlSensitiveQuery } from '../../../../shared/browser'
import { FrameLayout } from '../inspection/frames'
import { GuestInspector } from '../inspection/inspector'
import { commandToSteps, runStepSequence, summarizeStepOutcome } from '../control/batch'
import { buildObservationData, observationScope, observe, safeLabel, verifyObservationHandle, type Observation } from '../control/observe'
import type { ControlledPage } from '../control/page-adapter'
import { ControlError } from '../control/targets'
import type { Im3PageEntry, Im3PageRegistry } from './discovery'

function pageObjectKey(rawUrl: string): string {
  return 'im3-' + createHash('sha256').update(stripUrlSensitiveQuery(rawUrl)).digest('hex').slice(0, 24)
}

function siteOfUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin
  } catch { /* file:// 主窗或无 origin 页面使用固定来源名 */ }
  return 'im3'
}

function isCommitLikeCommand(command: BrowserCommand): boolean {
  if (command.kind !== 'act') return false
  if (command.action === 'click' || command.action === 'press') return true
  return command.action === 'batch' && command.steps.some(step => step.op === 'click' || step.op === 'press')
}

interface Im3Permit {
  id: string
  entry: Im3PageEntry
  command: BrowserCommand
  document: number
  url: string
}

export interface Im3ControlDeps {
  registry: Im3PageRegistry
  isEnabled: () => { allowed: boolean; reason?: string }
  signal: AbortSignal
  generation: number
}

function describeCommand(command: BrowserCommand, entry: Im3PageEntry): string {
  const title = safeLabel(entry.wc.isDestroyed() ? entry.page : entry.wc.getTitle() || stripUrlSensitiveQuery(entry.wc.getURL()), 40)
  if (command.kind === 'observe') return `查看 IM3 页面 · ${title}`
  if (command.kind === 'verify') return `核对 IM3 页面 · ${title}`
  if (command.kind === 'evaluate') {
    const world = command.isolated === false ? '主世界' : '隔离世界'
    return `执行脚本（${world}）· ${title}: ${command.expression.replace(/\s+/gu, ' ').trim().slice(0, 64)}`
  }
  return `操作 IM3 页面（${command.action}）· ${title}`
}

export class Im3BrowserControlSession {
  private permit?: Im3Permit
  private task?: { id: string; cancel: AbortController }
  private readonly observations = new Map<string, Observation>()
  private readonly secretByDoc = new Map<string, { document: number; identities: Set<string> }>()
  private readonly referenceSalt = randomUUID()
  private readonly writerId = randomUUID()
  private stopped = false

  constructor(private readonly deps: Im3ControlDeps) {}

  close(): void {
    this.stopped = true
    this.permit = undefined
    this.task?.cancel.abort()
    this.deps.registry.releaseWrite(this.writerId)
    this.observations.clear()
    this.secretByDoc.clear()
  }

  cancel(requestId: string): void {
    if (this.task?.id === requestId) this.task.cancel.abort()
  }

  hasPermit(permitId: string): boolean {
    return this.permit?.id === permitId
  }

  private assertEnabled(): void {
    if (this.stopped || this.deps.signal.aborted) throw new Error('IM3 页面控制会话已结束')
    const status = this.deps.isEnabled()
    if (!status.allowed) throw new Error(status.reason ?? '已关闭 IM3 业务页操作，请在设置 → 浏览器中开启')
  }

  private secretState(entry: Im3PageEntry): Set<string> {
    const current = this.secretByDoc.get(entry.page)
    if (!current || current.document !== entry.document) {
      const created = { document: entry.document, identities: new Set<string>() }
      this.secretByDoc.set(entry.page, created)
      return created.identities
    }
    return current.identities
  }

  private toControlledPage(entry: Im3PageEntry): ControlledPage {
    const lease = `im3-${this.deps.generation}-${entry.wcId}`
    return {
      page: entry.page,
      site: siteOfUrl(entry.wc.getURL()),
      scope: `${lease}:${entry.document}`,
      lease,
      guest: entry.wc,
      referenceView: this.referenceSalt,
      hasNativeBridge: true,
      source: 'im3',
      document: () => entry.document,
      isSecret: identity => this.secretState(entry).has(identity),
      markSecret: identity => { this.secretState(entry).add(identity) },
      hasSecrets: () => this.secretState(entry).size > 0,
      onObserved: () => this.deps.registry.notifyFrameHint(entry)
    }
  }

  private saveObservation(obs: Observation): void {
    this.observations.delete(obs.scope)
    this.observations.set(obs.scope, obs)
    if (this.observations.size > 16) this.observations.delete(this.observations.keys().next().value!)
  }

  private findObservation(page: ControlledPage, obsId?: string): Observation | undefined {
    const scope = observationScope(page)
    const obs = this.observations.get(scope)
    if (!obs) return undefined
    if (obsId !== undefined && obs.id !== obsId) return undefined
    if (obs.lease !== page.lease || obs.document !== page.document()) {
      this.observations.delete(scope)
      return undefined
    }
    return obs
  }

  private async prepare(command: BrowserCommand): Promise<BrowserReply> {
    this.permit = undefined
    this.assertEnabled()
    if (command.kind === 'act' && command.action === 'open') {
      return browserBlocked('IM3 业务页不支持新开独立标签，请先用 workspace_status({ source: "im3" }) 查找已有页面')
    }
    if (command.kind === 'act' && ['upload', 'download', 'resize', 'dialog', 'colorScheme', 'follow'].includes(command.action)) {
      return browserBlocked(`IM3 业务页暂不支持动作 ${command.action}`)
    }
    const entry = await this.deps.registry.resolve(command.target)
    if (!entry || entry.wc.isDestroyed()) {
      return browserBlocked('未找到对应的 IM3 业务页面，请先调用 workspace_status({ source: "im3" }) 查看当前可用页面')
    }
    const url = entry.wc.getURL()
    const id = randomUUID()
    this.permit = { id, entry, command, document: entry.document, url }
    const urlKey = stripUrlSensitiveQuery(url).slice(0, 120)
    const scope = [
      'im3', entry.page.slice(5), entry.document,
      command.kind === 'observe' && (command.picture || command.savePicture) ? 'image' : 'text',
      urlKey.length
    ].join('-')
    const key = pageObjectKey(url)
    const isObserve = command.kind === 'observe'
    const isCommit = isCommitLikeCommand(command)
    return {
      state: 'prepared', permit: id, scope, summary: describeCommand(command, entry),
      ...((isObserve || isCommit) && { site: key }),
      ...(isCommit && { object: key })
    }
  }

  private attachInputInterrupt(wc: WebContents, controller: AbortController, guard: { agentInputUntil: number }): () => void {
    const onMouse = (_event: Electron.Event, mouse: Electron.MouseInputEvent) => {
      if (mouse.type === 'mouseDown' && guard.agentInputUntil < Date.now()) {
        controller.abort(new Error('用户接管页面，已停止当前 IM3 操作'))
      }
    }
    const onInput = (_event: Electron.Event, input: Electron.InputEvent) => {
      if ((input.type === 'mouseWheel' || input.type === 'gestureScrollBegin') && guard.agentInputUntil < Date.now()) {
        controller.abort(new Error('用户滚动接管页面，已停止当前 IM3 操作'))
      }
    }
    const onKey = (_event: Electron.Event, input: Electron.Input) => {
      if (input.type === 'keyDown' && guard.agentInputUntil < Date.now()) {
        controller.abort(new Error('用户键盘接管页面，已停止当前 IM3 操作'))
      }
    }
    wc.on('before-mouse-event', onMouse)
    wc.on('input-event', onInput)
    wc.on('before-input-event', onKey)
    return () => {
      if (wc.isDestroyed()) return
      wc.removeListener('before-mouse-event', onMouse)
      wc.removeListener('input-event', onInput)
      wc.removeListener('before-input-event', onKey)
    }
  }

  async request(request: BrowserRequest): Promise<BrowserReply> {
    if (this.stopped || this.task) return browserBlocked('IM3 页面会话已停止或正在执行其他操作')
    const remaining = request.deadline - Date.now()
    if (remaining <= 0 || remaining > 120000) return browserBlocked('操作时限无效')
    const task = { id: request.requestId, cancel: new AbortController() }
    this.task = task
    const { signal } = task.cancel
    const timer = setTimeout(() => task.cancel.abort(), remaining)
    let dispatched = false
    let acquiredWrite = false

    try {
      this.assertEnabled()
      const op = request.operation
      if (op.type === 'prepare') return await this.prepare(op.command)

      const permit = this.permit
      this.permit = undefined
      if (!permit || op.permit !== permit.id) return browserBlocked('IM3 页面操作许可已失效')
      const { entry, command } = permit
      if (entry.wc.isDestroyed()) return browserBlocked('原 IM3 页面已关闭或销毁，请重新查询 workspace_status({ source: "im3" })')
      if (entry.document !== permit.document || entry.wc.getURL() !== permit.url) {
        return browserBlocked('IM3 页面在审批期间已变化，请重新观察')
      }

      const readOnly = isBrowserReadOnlyCommand(command)
      if (!readOnly) {
        const conflict = this.deps.registry.acquireWrite(this.writerId, entry.page)
        if (conflict) return { state: 'blocked', reason: conflict, unsent: true }
        acquiredWrite = true
      }

      if (command.kind === 'act' && command.action === 'display') {
        const shown = await this.deps.registry.present(entry)
        if (!shown.displayed) {
          return { state: 'blocked', reason: shown.reason ?? '目标页面当前无法自动前置', unsent: true }
        }
      }

      if (entry.wc.debugger.isAttached()) {
        return { state: 'blocked', reason: 'IM3 页面调试器正在使用中，请关闭开发者工具后重试', unsent: true }
      }

      const guard = { agentInputUntil: 0 }
      const stopInterrupt = readOnly ? () => {} : this.attachInputInterrupt(entry.wc, task.cancel, guard)
      const inspector = new GuestInspector(entry.wc, () => inspector.close(), () => { guard.agentInputUntil = Date.now() + 500 })
      const onAbort = () => inspector.close()
      signal.addEventListener('abort', onAbort, { once: true })

      try {
        const world = await inspector.start()
        const layout = new FrameLayout(inspector, world)
        const generation = inspector.generation
        const page = this.toControlledPage(entry)
        const presentation = () => this.deps.registry.presentation(entry)
        const current = () => {
          signal.throwIfAborted()
          this.assertEnabled()
          if (entry.wc.isDestroyed()) throw new ControlError('原 IM3 页面已关闭或销毁')
          if (inspector.signal.aborted || inspector.generation !== generation) throw new ControlError('网页框架已变化，请重新观察')
        }

        if (command.kind === 'observe' || command.kind === 'verify' || (command.kind === 'act' && command.action === 'reveal')) {
          const prev = 'observation' in command ? this.findObservation(page, command.observation) : this.findObservation(page)
          const extra = command.kind === 'observe' && op.pending
            ? {
                pendingUnconfirmedAction: {
                  action: op.pending.action,
                  timestamp: op.pending.timestamp,
                  note: '上次该页面操作结果待确认，请先核对业务状态后再决定是否继续，切勿盲目重复提交'
                }
              }
            : undefined
          return await observe(layout, page, command, prev, inspector.id, current, obs => this.saveObservation(obs), presentation, extra)
        }

        if (command.kind === 'evaluate') {
          // IM3 业务页默认挂有 window.native（hasNativeBridge: true），默认走隔离世界。
          const isolated = command.isolated !== false
          dispatched = true
          const reply = await inspector.evaluateScript(command.expression, {
            isolated,
            awaitPromise: command.awaitPromise,
            timeoutMs: command.timeoutMs,
            signal
          })
          if (reply.error) return browserBlocked(reply.error)
          return { state: 'done', data: JSON.stringify({ source: 'im3', page: entry.page, ...reply }) }
        }

        const readbackMode: BrowserReturnObservation = 'returnObservation' in command && command.returnObservation ? command.returnObservation : 'summary'
        if (command.action === 'display') {
          if (readbackMode === 'none') {
            page.onObserved?.()
            return { state: 'done', data: JSON.stringify({ source: 'im3', page: entry.page, displayed: true }) }
          }
          const { data } = await buildObservationData(layout, page, inspector.id, {
            mode: readbackMode, displaying: true, presentation
          }, current, obs => this.saveObservation(obs))
          return { state: 'done', data }
        }

        if (command.action === 'navigate' || command.action === 'reload' || command.action === 'back' || command.action === 'forward') {
          dispatched = true
          if (command.action === 'navigate') {
            const url = command.devServerPort !== undefined ? resolveDevServerUrl(command.devServerPort, command.url) : normalizeBrowserOpenUrl(command.url!)
            await entry.wc.loadURL(url)
          } else if (command.action === 'reload') entry.wc.reload()
          else if (command.action === 'back') entry.wc.goBack()
          else entry.wc.goForward()
          await delay(300, undefined, { signal })
          const cleanUrl = stripUrlSensitiveQuery(entry.wc.getURL())
          if (readbackMode === 'none') {
            page.onObserved?.()
            return { state: 'done', data: JSON.stringify({ source: 'im3', page: entry.page, navigated: true, url: cleanUrl }) }
          }
          const { data } = await buildObservationData(layout, page, inspector.id, {
            mode: readbackMode, extra: { navigated: true, url: cleanUrl }, presentation
          }, current, obs => this.saveObservation(obs))
          return { state: 'done', data }
        }

        const steps = commandToSteps(command)
        if (!steps) return browserBlocked(`IM3 业务页暂不支持动作 ${command.action}`)
        const sendsInteractiveInput = steps.some(step => step.op !== 'wait' && step.op !== 'scroll')
        if (sendsInteractiveInput) {
          const blockedReason = await this.deps.registry.writeBlockReason(entry)
          if (blockedReason) return { state: 'blocked', reason: blockedReason, unsent: true }
        }
        const obsId = 'observation' in command ? command.observation : undefined
        const snapshot = obsId !== undefined
          ? verifyObservationHandle(this.findObservation(page, obsId), page, obsId)
          : command.action === 'scroll' || command.action === 'wait'
            ? this.findObservation(page)
            : verifyObservationHandle(this.findObservation(page), page, '')
        const deadline = Math.min(request.deadline - 1000, Date.now() + 30000)
        const actionId = op.actionId ?? request.requestId
        const externalOpened: Array<{ url: string; kind: string }> = []
        const im3OpenedPages: Array<{ target: string; container: Im3PageEntry['container']; title: string; url: string }> = []
        const stopExternal = this.deps.registry.onExternalOpen((event) => {
          if (event.sourceWcId !== null && event.sourceWcId !== entry.wcId) return
          const clean = stripUrlSensitiveQuery(event.url).slice(0, 512)
          if (externalOpened.length < 4 && !externalOpened.some(item => item.url === clean)) {
            externalOpened.push({ url: clean, kind: event.kind })
          }
        })
        const stopCreated = this.deps.registry.onPageCreated((created) => {
          if (created.page === entry.page || created.wc.isDestroyed()) return
          if (im3OpenedPages.length < 4 && !im3OpenedPages.some(item => item.target === created.page)) {
            const clean = stripUrlSensitiveQuery(created.wc.getURL()).slice(0, 512)
            im3OpenedPages.push({
              target: created.page,
              container: created.container,
              title: safeLabel(created.wc.getTitle() || clean, 80),
              url: clean
            })
          }
        })
        dispatched = true
        let outcome: Awaited<ReturnType<typeof runStepSequence>>
        try {
          outcome = await runStepSequence(
            layout, inspector, page, steps, snapshot, actionId, deadline, signal, current, current,
            item => page.markSecret(item.identity)
          )
          // 短等 250ms 让 IM3 异步 window.open 判定（contents-policy.js）与新弹窗事件先落袋。
          await delay(250, undefined, { signal })
        } finally {
          stopExternal()
          stopCreated()
        }
        if (outcome.navigated) this.observations.delete(observationScope(page))
        const { dispatch, incomplete, meta: baseMeta } = summarizeStepOutcome(outcome, {
          sourcePage: entry.page,
          ...(outcome.navigated && !entry.wc.isDestroyed() && { navigatedUrl: entry.wc.getURL() })
        })
        const openedExternal = externalOpened.length > 0
        // 尚未派发任何输入即因前置条件中止时，返回 unsent 阻止误锁 ActionLedger 防重提账本。
        if (dispatch === 'unsent' && incomplete && !openedExternal) {
          return { state: 'blocked', reason: outcome.reason ?? '操作未执行，请重新观察后重试', unsent: true }
        }
        const meta: Record<string, unknown> = {
          ...baseMeta,
          ...(openedExternal && {
            dispatch: 'sent',
            externalOpened,
            note: '本次操作已由 IM3 唤起系统外部浏览器打开目标链接（见 externalOpened）；原 IM3 页面不会跳转，切勿重复点击。当前未接入外部浏览器，无法直接读取该外部网页内容，请如实告知用户。'
          }),
          ...(im3OpenedPages.length > 0 && { im3OpenedPages })
        }
        const finalState = openedExternal ? 'done' : (incomplete ? 'pending' : 'done')
        // P5 §4.3：点击/提交仅证明动作派发，回读失败/断线时返回 pending，让 ActionLedger 保留待确认记录防重提；
        // 但若已明确观测到 externalOpened，则事实已成立，返回 done 并携带 externalOpened 阻止模型重复点击。
        if (readbackMode === 'none') {
          page.onObserved?.()
          return {
            state: finalState,
            data: JSON.stringify({ source: 'im3', page: entry.page, ...meta, observeAgain: true })
          }
        }
        try {
          const { data } = await buildObservationData(layout, page, inspector.id, {
            mode: readbackMode,
            extra: { ...meta, readback: 'ready', observeAgain: true },
            presentation
          }, current, obs => this.saveObservation(obs))
          return { state: finalState, data }
        } catch {
          return {
            state: openedExternal ? 'done' : 'pending',
            data: JSON.stringify({
              source: 'im3', page: entry.page, ...meta,
              dispatch: openedExternal ? 'sent' : 'unknown',
              readback: 'unavailable',
              observeAgain: true,
              ...(!openedExternal && { reason: '动作已派发但回读失败，结果待确认，请先重新核对页面或业务列表，切勿重复提交' })
            })
          }
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
        stopInterrupt()
        inspector.close()
      }
    } catch (error) {
      const abortReason = signal.aborted && signal.reason instanceof Error && signal.reason.name !== 'AbortError' && signal.reason.message
        ? signal.reason.message
        : undefined
      const reason = abortReason
        ?? (error instanceof Error && error.name !== 'AbortError' && error.message
          ? error.message
          : signal.aborted ? 'IM3 页面操作已取消' : 'IM3 页面操作失败，请先重新核对页面状态')
      return { state: 'blocked', reason, ...(dispatched ? {} : { unsent: true }) }
    } finally {
      if (acquiredWrite) this.deps.registry.releaseWrite(this.writerId)
      clearTimeout(timer)
      this.task = undefined
    }
  }
}
