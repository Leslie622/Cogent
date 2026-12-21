/** 主进程内的一次页面操作。观察按作用域保留，单步与混合批次共享执行和回读。 */
import type { BrowserCommand, BrowserReply, BrowserReturnObservation, BrowserStep } from '../../../../protocol'
import { normalizeBrowserOpenUrl } from '../../../../shared/browser'
import { FrameLayout } from '../inspection/frames'
import { GuestInspector } from '../inspection/inspector'
import type { BrowserTabRuntime } from '../runtime'
import { runStepSequence } from './batch'
import { describeInput, runDownloadAction } from './input'
import { navigateControl } from './navigation'
import { buildObservationData, inspectPage, observationScope, observe, resolveControl, verifyObservationHandle, type Observation } from './observe'
import { ControlError, type Target } from './targets'
import { pickUpload, retainUpload } from './upload'

export class PageExecutor {
  private readonly observations = new Map<string, Observation>()
  constructor(private readonly runtime: BrowserTabRuntime) {}

  reset(lease?: string) {
    if (lease === undefined) { this.observations.clear(); return }
    for (const [key, obs] of this.observations) if (obs.lease === lease) this.observations.delete(key)
  }

  private saveObservation(obs: Observation) {
    this.observations.delete(obs.scope)
    this.observations.set(obs.scope, obs)
    if (this.observations.size > 16) this.observations.delete(this.observations.keys().next().value!)
  }

  private findObservation(target: Target, id?: string): Observation | undefined {
    const scope = observationScope(target)
    const obs = this.observations.get(scope)
    if (!obs) return undefined
    if (id !== undefined && obs.id !== id) return undefined
    if (obs.lease !== target.tab.state.lease || obs.document !== target.tab.document) {
      this.observations.delete(scope)
      return undefined
    }
    return obs
  }

  summary(command: BrowserCommand, target: Target) {
    if (command.kind === 'act' && ['batch', 'fill', 'select', 'check', 'click', 'hover', 'drag', 'upload', 'download', 'press', 'scroll', 'wait'].includes(command.action)) {
      const obsId = 'observation' in command ? command.observation : undefined
      return describeInput(this.findObservation(target, obsId), command as Parameters<typeof describeInput>[1], target)
    }
    return ''
  }

  async readbackAfter(target: Target, mode: BrowserReturnObservation, extra: Record<string, unknown>, signal: AbortSignal, guard: () => void): Promise<BrowserReply> {
    if (mode === 'none' || signal.aborted) return { state: 'done', data: JSON.stringify(extra) }
    const { tab } = target
    const { owner, state: { lease, scopeId } } = tab
    const { guest, check } = this.runtime.controlContext(owner, lease, scopeId, {
      requireActive: false, requireFocused: false, requireIdle: false, allowPrompts: true
    })
    if (guest.debugger.isAttached()) return { state: 'done', data: JSON.stringify({ ...extra, observeAgain: true }) }
    const inspector = new GuestInspector(guest, () => inspector.close())
    const close = () => inspector.close()
    signal.addEventListener('abort', close, { once: true })
    try {
      const layout = new FrameLayout(inspector, await inspector.start(tab.colorScheme))
      const current = () => { signal.throwIfAborted(); guard(); check() }
      const { data } = await buildObservationData(layout, this.runtime, target, inspector.id, {
        mode, extra
      }, current, obs => this.saveObservation(obs))
      return { state: 'done', data }
    } catch {
      return { state: 'done', data: JSON.stringify({ ...extra, observeAgain: true }) }
    } finally {
      signal.removeEventListener('abort', close)
      close()
    }
  }

  async execute(target: Target, command: BrowserCommand, signal: AbortSignal, guard: () => void, actionId: string): Promise<BrowserReply> {
    const { tab } = target
    const { owner, state: { lease, scopeId } } = tab
    const readOnly = command.kind !== 'act'
    const needsActive = command.kind === 'act'
      ? command.action !== 'display' && command.action !== 'colorScheme' && command.action !== 'resize'
      : Boolean(command.kind === 'observe' && (command.picture || command.savePicture))
    const { guest, window, check } = this.runtime.controlContext(owner, lease, scopeId, {
      requireActive: needsActive, requireFocused: false, requireIdle: false, allowPrompts: true
    })
    const assert = () => { signal.throwIfAborted(); guard(); check() }
    assert()

    const readbackMode: BrowserReturnObservation = command.kind === 'act' && 'returnObservation' in command && command.returnObservation
      ? command.returnObservation
      : 'summary'

    if (command.kind === 'act' && command.action === 'display') {
      return { state: 'done', data: JSON.stringify({ page: target.page, displayed: true }) }
    }
    if (command.kind === 'act' && command.action === 'resize') {
      const viewport = command.mode === 'fill' ? null : { width: command.width!, height: command.height! }
      this.runtime.setViewport(owner, lease, viewport)
      return this.readbackAfter(target, readbackMode, { page: target.page, viewport: viewport ?? 'fill' }, signal, guard)
    }
    if (command.kind === 'act' && command.action === 'colorScheme') {
      tab.colorScheme = command.scheme
      return { state: 'done', data: JSON.stringify({ page: target.page, scheme: command.scheme, note: '将在后续观察、核对与截图中应用该配色偏好' }) }
    }
    if (command.kind === 'act' && command.action === 'dialog') {
      const answered = this.runtime.replyActivePrompt(tab, command.decision, command.promptText)
      if (!answered.answered) return { state: 'blocked', reason: '当前没有可由工具应答的 alert/confirm/prompt 弹窗（HTTP 认证需手动处理）', unsent: true }
      return this.readbackAfter(target, readbackMode, { dialog: answered.kind, decision: command.decision }, signal, guard)
    }
    if (command.kind === 'act' && command.action === 'navigate') {
      const url = normalizeBrowserOpenUrl(command.url)
      if (!this.runtime.controlUrl(url)) throw new ControlError('目标地址的协议或受保护端口不允许打开')
      this.reset(lease)
      await navigateControl(this.runtime, tab, { url }, guest.getURL(), signal, guard)
      return this.readbackAfter(target, readbackMode, { page: target.page, navigated: true, url: guest.getURL() }, signal, guard)
    }

    if (guest.debugger.isAttached()) throw new ControlError('调试器正由点选或开发者工具使用')
    const inspector = new GuestInspector(guest, () => inspector.close())
    const close = () => inspector.close()
    signal.addEventListener('abort', close, { once: true })
    let destination: string | undefined
    try {
      const layout = new FrameLayout(inspector, await inspector.start(tab.colorScheme))
      const generation = inspector.generation
      const current = () => {
        assert()
        if (inspector.signal.aborted || inspector.generation !== generation) throw new ControlError('网页框架已变化，请重新观察')
      }
      current()

      if (readOnly || command.action === 'reveal') {
        const prev = 'observation' in command ? this.findObservation(target, command.observation) : this.findObservation(target)
        return await observe(layout, this.runtime, target, command, prev, inspector.id, current, obs => this.saveObservation(obs))
      }

      const toSequence = (): BrowserStep[] | undefined => {
        switch (command.action) {
          case 'batch': return command.steps
          case 'fill': return [{ op: 'fill', control: command.control, value: command.value }]
          case 'select': return [{ op: 'select', control: command.control, value: command.value }]
          case 'check': return [{ op: 'check', control: command.control, checked: command.checked }]
          case 'click': return [{ op: 'click', control: command.control, x: command.x, y: command.y, button: command.button, doubleClick: command.doubleClick, modifiers: command.modifiers }]
          case 'hover': return [{ op: 'hover', control: command.control, x: command.x, y: command.y }]
          case 'drag': return [{ op: 'drag', fromControl: command.fromControl, toControl: command.toControl, from: command.from, to: command.to, steps: command.steps, modifiers: command.modifiers }]
          case 'press': return [{ op: 'press', key: command.key, control: command.control, modifiers: command.modifiers }]
          case 'scroll': return [{ op: 'scroll', delta: command.delta, deltaX: command.deltaX, deltaY: command.deltaY, control: command.control, x: command.x, y: command.y }]
          case 'wait': return [{ op: 'wait', text: command.text, urlIncludes: command.urlIncludes, state: command.state, control: command.control, role: command.role, name: command.name, timeoutMs: command.timeoutMs }]
          default: return undefined
        }
      }

      const steps = toSequence()
      if (steps) {
        const obsId = 'observation' in command ? command.observation : undefined
        const snapshot = obsId !== undefined
          ? verifyObservationHandle(this.findObservation(target, obsId), target, obsId)
          : this.findObservation(target)
        const deadline = Date.now() + 30000
        const outcome = await runStepSequence(layout, inspector, target, steps, snapshot, actionId, deadline, signal, current)
        if (outcome.navigated) this.reset(lease)
        const meta = {
          progress: outcome.progress,
          ...(outcome.stoppedAt !== undefined && { stoppedAt: outcome.stoppedAt }),
          ...(outcome.reason && { reason: outcome.reason }),
          ...(outcome.navigated && { navigated: true, url: guest.isDestroyed() ? undefined : guest.getURL() }),
          ...(outcome.windows && { windows: outcome.windows }),
          ...(outcome.downloads && { downloads: outcome.downloads })
        }
        if (readbackMode === 'none' || signal.aborted) return { state: 'done', data: JSON.stringify(meta) }
        // 若仍在同文档且连接健康，直接复用当前检查器生成回读；跨文档则重新连接。
        if (!outcome.navigated && !inspector.signal.aborted && inspector.generation === generation) {
          const { data } = await buildObservationData(layout, this.runtime, target, inspector.id, {
            mode: readbackMode,
            extra: meta
          }, current, obs => this.saveObservation(obs))
          return { state: 'done', data }
        }
        close()
        signal.removeEventListener('abort', close)
        return await this.readbackAfter(target, readbackMode, meta, signal, guard)
      }

      if (command.action === 'download') {
        const prev = verifyObservationHandle(this.findObservation(target, command.observation), target, command.observation)
        return await runDownloadAction(layout, this.runtime, target, command, prev, current, actionId)
      }

      if (command.action === 'upload') {
        const snapshot = verifyObservationHandle(this.findObservation(target, command.observation), target, command.observation)
        const read = async () => {
          const page = await inspectPage(layout, target, current)
          const selected = resolveControl(page.controls, snapshot, command.control, inspector.id)
          if (!selected.identifiable || selected.field?.type !== 'file')
            throw new ControlError('文件控件已变化或不可操作')
          return { ...selected, field: selected.field }
        }
        try {
          const initial = await read()
          const site = await inspector.query(initial.space.world, 'address')
          current()
          const file = await pickUpload(window, new URL(site.url).origin, initial.field.accept ?? '', signal)
          if (!file) return { state: 'blocked', reason: '用户取消了文件选择', unsent: true }
          let dispatched = false
          try {
            const selected = await read()
            current()
            dispatched = true
            retainUpload(guest, file.cleanup)
            if (await inspector.attachFile(selected.space.world, selected.element.id, file.path)) {
              current()
              const actual = await inspector.query(selected.space.world, 'chosenFile', selected.element.id)
              current()
              if (actual?.count === 1 && actual.name === file.name && actual.size === file.size) {
                if (readbackMode === 'none') return { state: 'done', data: JSON.stringify({ selected: true, bytes: file.size }) }
                const { data } = await buildObservationData(layout, this.runtime, target, inspector.id, {
                  mode: readbackMode, extra: { selected: true, bytes: file.size }
                }, current, obs => this.saveObservation(obs))
                return { state: 'done', data }
              }
            }
          } catch (error) {
            if (!dispatched) throw error
          } finally { if (!dispatched) await file.cleanup() }
          return { state: 'done', data: JSON.stringify({ verifyNeeded: true, observeAgain: true, note: '文件已交给网页，请重新观察确认选择或上传状态' }) }
        } catch (error) {
          return { state: 'blocked', reason: error instanceof ControlError ? error.message : '文件选择未完成', unsent: true }
        }
      }

      if (command.action !== 'follow' && command.action !== 'back' && command.action !== 'forward' && command.action !== 'reload') {
        throw new Error('导航操作类型无效')
      }
      const snapshot = await inspectPage(layout, target, current)
      const prior = verifyObservationHandle(this.findObservation(target, command.observation), target, command.observation)
      if (command.action === 'follow') {
        const selected = resolveControl(snapshot.controls, prior, command.control, inspector.id)
        destination = selected.field?.href
        if (!destination || !this.runtime.controlUrl(destination))
          throw new ControlError('链接已变化或目标地址不可打开')
      }
      this.reset(lease)
    } finally {
      signal.removeEventListener('abort', close)
      close()
    }

    assert()
    if (command.action === 'follow' && destination) await navigateControl(this.runtime, tab, { url: destination }, guest.getURL(), signal, guard)
    else if (command.action === 'back' || command.action === 'forward' || command.action === 'reload')
      await navigateControl(this.runtime, tab, { command: command.action }, guest.getURL(), signal, guard)
    else throw new Error('导航操作类型无效')
    return this.readbackAfter(target, readbackMode, { page: target.page, navigated: true, url: guest.getURL(), reloaded: command.action === 'reload' }, signal, guard)
  }
}
