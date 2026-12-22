/** 主进程内的一次页面操作。观察按作用域保留，单步与混合批次共享执行和回读。 */
import { setTimeout as delay } from 'node:timers/promises'
import { isBrowserReadOnlyCommand, resolveDevServerUrl, resolveViewportPreset, type BrowserCommand, type BrowserDispatch, type BrowserPresentation, type BrowserReadback, type BrowserReply, type BrowserReturnObservation, type BrowserStep } from '../../../../protocol'
import { normalizeBrowserOpenUrl, stripUrlCredentials } from '../../../../shared/browser'
import { FrameLayout } from '../inspection/frames'
import { GuestInspector } from '../inspection/inspector'
import type { BrowserTabRuntime } from '../runtime'
import { markSecretField, type PageOpening, type Tab } from '../state'
import { runStepSequence } from './batch'
import { describeInput, runDownloadAction } from './input'
import { navigateControl, sameSite } from './navigation'
import { buildObservationData, inspectPage, observationScope, observe, resolveControl, verifyObservationHandle, type Observation } from './observe'
import { ControlError, type BrowserTargets, type Target } from './targets'
import { pickUpload, retainUpload, stageDirectUpload } from './upload'

type Execution = { signal: AbortSignal; writeSignal: AbortSignal; guard: () => void; inputGuard: () => void; actionId: string; deadline: number }

export class PageExecutor {
  private readonly observations = new Map<string, Observation>()
  constructor(private readonly runtime: BrowserTabRuntime, private readonly targets: BrowserTargets | undefined, private readonly confirmVisible: (tab: Tab) => Promise<boolean>) {}

  private presentation(target: Target) {
    const targets = this.targets
    return targets && (() => targets.presentation(target, this.confirmVisible))
  }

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

  async readbackAfter(target: Target, mode: BrowserReturnObservation, extra: Record<string, unknown>, signal: AbortSignal, guard: () => void, displaying = false): Promise<Extract<BrowserReply, { data: string }>> {
    const presentation = this.presentation(target)
    const receipt = async (readback: Exclude<BrowserReadback, 'ready'>, reason?: string): Promise<Extract<BrowserReply, { data: string }>> => {
      const visible = await presentation?.()
      const displayed = visible?.state === 'visible'
      return { state: readback === 'skipped' && (!displaying || displayed) ? 'done' : 'pending',
        data: JSON.stringify({ page: target.page, ...extra, ...(visible && { readback, presentation: visible }),
          ...(displaying && { displayed }), ...(readback !== 'skipped' && { observeAgain: true }), ...(reason && { readbackReason: reason }) }) }
    }
    signal.throwIfAborted()
    if (mode === 'none') return receipt('skipped')
    const { tab } = target
    const { owner, state: { lease, scopeId } } = tab
    let inspector: GuestInspector | undefined
    const close = () => inspector?.close()
    signal.addEventListener('abort', close, { once: true })
    try {
      guard()
      const { guest, check } = this.runtime.controlContext(owner, lease, scopeId, {
        requireActive: false, requireFocused: false, requireIdle: false, allowPrompts: true
      })
      if (guest.isLoadingMainFrame()) return receipt('pending', '主文档仍在加载')
      if (guest.debugger.isAttached()) return receipt('unavailable', '网页调试连接正在使用')
      inspector = new GuestInspector(guest, close)
      const layout = new FrameLayout(inspector, await inspector.start(tab.colorScheme))
      const current = () => { signal.throwIfAborted(); guard(); check() }
      const { data, presentation: visible } = await buildObservationData(layout, this.runtime, target, inspector.id, {
        mode, extra: { ...extra, ...(presentation && { readback: 'ready' }) }, presentation, displaying
      }, current, obs => this.saveObservation(obs))
      return { state: !displaying || visible?.state === 'visible' ? 'done' : 'pending', data }
    } catch {
      signal.throwIfAborted()
      return receipt('unavailable', '网页尚不可读取或已变化')
    } finally {
      signal.removeEventListener('abort', close)
      close()
    }
  }

  private async openingResult(targets: BrowserTargets, source: Target, openings: PageOpening[], mode: BrowserReturnObservation, meta: Record<string, unknown>, execution: Execution): Promise<BrowserReply> {
    const { signal, guard, deadline } = execution
    const { owner, state: { scopeId } } = source.tab
    const effects = openings.map(opening => opening.kind === 'popup' ? { kind: 'popup' as const } : {
      kind: 'tab' as const, disposition: opening.disposition, target: targets.trackOpening(opening.tabId)
    })
    const opening = openings.length === 1 ? openings[0] : undefined
    const effect = effects[0]
    const receipt = (readback: Exclude<BrowserReadback, 'ready'>, reason: string, presentation: BrowserPresentation = { state: 'unknown' }): BrowserReply => ({
      state: readback === 'skipped' ? 'done' : 'pending',
      data: JSON.stringify({ ...meta, effects, readback, presentation, ...(readback !== 'skipped' && { readbackReason: reason }) })
    })
    if (opening?.kind !== 'tab' || effect.kind !== 'tab' || !effect.target)
      return receipt(mode === 'none' ? 'skipped' : 'unavailable', '请核对工作区的新页面或原生弹窗')

    // 唯一目标才等其挂载或主文档就绪。已有事件足以立即报告多页候选。
    const timeout = mode === 'none' ? 500 : 3500
    const tab = await this.runtime.waitForOpenedTab(owner, scopeId, opening.tabId, signal, Math.min(timeout, Math.max(0, deadline - Date.now() - 2000)), mode !== 'none')
    signal.throwIfAborted()
    guard()
    if (!tab) return receipt(mode === 'none' ? 'skipped' : 'pending', '新标签尚未就绪，可按 target 观察')
    if (tab.state.error || tab.state.crashed) return receipt(mode === 'none' ? 'skipped' : 'unavailable', '新标签加载失败')
    const opened = targets.registerOpening(tab)
    if (!opened) return receipt(mode === 'none' ? 'skipped' : 'pending', '新标签尚未提交文档，可按 target 观察')
    effect.target = opened.page

    // 引用观察及跨站内容沿用目标自己的读许可，已批准的同站普通动作附带摘要。
    if (mode !== 'none' && (source.source || !sameSite(source.site, opened.site))) {
      return receipt('unavailable', '请对新页 target 单独观察', await targets.presentation(opened, this.confirmVisible))
    }
    const sourceSite = source.site
    return this.readbackAfter(opened, mode, { ...meta, effects }, signal, () => {
      guard()
      if (targets.get(opened.page) !== opened || !sameSite(sourceSite, opened.site)) throw new ControlError('新页来源已变化')
    })
  }

  async execute(target: Target, command: BrowserCommand, execution: Execution): Promise<BrowserReply> {
    const { signal, writeSignal, guard, inputGuard, actionId } = execution
    const { tab } = target
    const { owner, state: { lease, scopeId } } = tab
    const readOnly = isBrowserReadOnlyCommand(command)
    const needsActive = command.kind === 'act'
      ? command.action !== 'display' && command.action !== 'colorScheme' && command.action !== 'resize'
      : command.kind === 'evaluate' ? true
        : Boolean(command.kind === 'observe' && (command.picture || command.savePicture))
    const { guest, window, check } = this.runtime.controlContext(owner, lease, scopeId, {
      requireActive: needsActive, requireFocused: false, requireIdle: false, allowPrompts: true
    })
    const assert = () => { signal.throwIfAborted(); inputGuard(); check() }
    assert()

    const readbackMode: BrowserReturnObservation = command.kind === 'act' && 'returnObservation' in command && command.returnObservation
      ? command.returnObservation
      : 'summary'

    if (command.kind === 'act' && command.action === 'display') {
      const presentation = this.presentation(target)
      if (!presentation) return { state: tab.state.active ? 'done' : 'pending', data: JSON.stringify({ page: target.page, displayed: tab.state.active }) }
      return this.readbackAfter(target, readbackMode, {}, signal, guard, true)
    }
    if (command.kind === 'act' && command.action === 'resize') {
      const viewport = command.mode === 'fill'
        ? null
        : command.preset !== undefined
          ? resolveViewportPreset(command.preset, command.orientation)
          : { width: command.width!, height: command.height! }
      this.runtime.setViewport(owner, lease, viewport)
      await delay(60, undefined, { signal })
      return this.readbackAfter(target, readbackMode, { page: target.page, requestedViewport: viewport ?? 'fill', ...(command.preset && { preset: command.preset }), ...(command.orientation && { orientation: command.orientation }) }, signal, guard)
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
      const url = command.devServerPort !== undefined
        ? resolveDevServerUrl(command.devServerPort, command.url)
        : normalizeBrowserOpenUrl(command.url!)
      if (!this.runtime.controlUrl(url)) throw new ControlError('目标地址的协议或受保护端口不允许打开')
      this.reset(lease)
      await navigateControl(this.runtime, tab, { url }, guest.getURL(), writeSignal, inputGuard)
      return this.readbackAfter(target, readbackMode, { page: target.page, navigated: true, url: stripUrlCredentials(guest.getURL()) }, signal, guard)
    }

    if (guest.debugger.isAttached()) throw new ControlError('调试器正由点选或开发者工具使用')
    const inspector = new GuestInspector(
      guest,
      () => inspector.close(),
      () => { if (tab.control) tab.control.agentInputUntil = Date.now() + 250 }
    )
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

      if (command.kind === 'evaluate') {
        // 默认策略：普通网页默认主世界；若目标页存在宿主原生桥标记则默认专用隔离世界，显式 isolated: false 可进主世界。
        const isolated = command.isolated ?? Boolean(target.tab.hasNativeBridge)
        const remainingMs = Math.min(command.timeoutMs ?? 10000, Math.max(500, execution.deadline - Date.now() - 500), 30000)
        try {
          const outcome = await inspector.evaluateScript(command.expression, {
            awaitPromise: command.awaitPromise ?? true,
            isolated,
            timeoutMs: remainingMs,
            signal: writeSignal
          })
          const payload = JSON.stringify(outcome)
          return { state: outcome.error ? 'pending' : 'done', data: payload }
        } catch (error) {
          if (writeSignal.aborted) return { state: 'blocked', reason: '脚本执行已取消或用户已接管网页' }
          return { state: 'pending', data: JSON.stringify({ value: null, world: isolated ? 'isolated' : 'main', error: error instanceof Error ? error.message : '脚本执行失败' }) }
        }
      }

      if (readOnly || command.action === 'reveal') {
        const prev = 'observation' in command ? this.findObservation(target, command.observation) : this.findObservation(target)
        return await observe(layout, this.runtime, target, command, prev, inspector.id, current, obs => this.saveObservation(obs), this.presentation(target))
      }

      const toSequence = (): BrowserStep[] | undefined => {
        switch (command.action) {
          case 'batch': return command.steps
          case 'fill': return [{ op: 'fill', control: command.control, value: command.value, ...(command.secret === true && { secret: true }) }]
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
        const deadline = Math.min(execution.deadline - 1000, Date.now() + 30000)
        const checkWaiting = () => {
          inputGuard()
          this.runtime.controlContext(owner, lease, scopeId, { requireActive: true, requireIdle: false, allowPrompts: true })
        }
        const outcome = await runStepSequence(layout, inspector, target, steps, snapshot, actionId, deadline, writeSignal, current, checkWaiting,
          item => markSecretField(target.tab, item.identity))
        if (outcome.navigated) this.reset(lease)
        const dispatch: BrowserDispatch = outcome.openings?.length || outcome.downloads?.length ? 'sent'
          : outcome.progress.some(step => step.op !== 'wait' && step.status === '结果未知') ? 'unknown'
            : outcome.progress.some(step => step.op !== 'wait' && (step.status === '已派发' || step.status === '已核实')) ? 'sent' : 'unsent'
        const meta = {
          ...(this.targets && { sourcePage: target.page, dispatch }),
          progress: outcome.progress,
          ...(outcome.stoppedAt !== undefined && { stoppedAt: outcome.stoppedAt }),
          ...(outcome.reason && { reason: outcome.reason }),
          ...(outcome.navigated && { navigated: true, url: guest.isDestroyed() ? undefined : stripUrlCredentials(guest.getURL()) }),
          ...(outcome.windows && { windows: outcome.windows }),
          ...(outcome.downloads && { downloads: outcome.downloads })
        }
        signal.throwIfAborted()
        if (outcome.openings?.length && this.targets) {
          close()
          return this.openingResult(this.targets, target, outcome.openings, readbackMode, meta, execution)
        }
        const incomplete = outcome.progress.some(step => step.status === '未执行' || step.status === '结果未知' || Boolean(step.detail) && step.status === '已派发')
        if (readbackMode === 'none') {
          const reply = await this.readbackAfter(target, 'none', meta, signal, guard)
          return incomplete ? { ...reply, state: 'pending' } : reply
        }
        // 若仍在同文档且连接健康，直接复用当前检查器生成回读；跨文档则重新连接。
        if (!outcome.navigated && !writeSignal.aborted && !inspector.signal.aborted && inspector.generation === generation) {
          try {
            const { data } = await buildObservationData(layout, this.runtime, target, inspector.id, {
              mode: readbackMode,
              extra: { ...meta, ...(this.targets && { readback: 'ready' }) }, presentation: this.presentation(target)
            }, current, obs => this.saveObservation(obs))
            return { state: incomplete ? 'pending' : 'done', data }
          } catch { signal.throwIfAborted() }
        }
        close()
        signal.removeEventListener('abort', close)
        if (!guest.isDestroyed() && guest.isLoadingMainFrame()) {
          await this.runtime.waitForOpenedTab(owner, scopeId, tab.state.tabId, signal, Math.min(3500, Math.max(0, deadline - Date.now() - 1000)), true)
        }
        const reply = await this.readbackAfter(target, readbackMode, meta, signal, guard)
        return incomplete ? { ...reply, state: 'pending' } : reply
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
          const multiple = initial.field.multiple === true
          const batch = command.paths !== undefined
            ? await stageDirectUpload(
              command.paths,
              initial.field.accept ?? '',
              multiple,
              paths => this.runtime.authorizeUploadPaths(paths),
              writeSignal
            )
            : await pickUpload(window, new URL(site.url).origin, initial.field.accept ?? '', multiple, writeSignal)
          if (!batch) return { state: 'blocked', reason: '用户取消了文件选择', unsent: true }
          let dispatched = false
          try {
            const selected = await read()
            current()
            dispatched = true
            retainUpload(guest, batch.cleanup)
            if (await inspector.attachFile(selected.space.world, selected.element.id, batch.files.map(f => f.path))) {
              current()
              const actual = await inspector.query(selected.space.world, 'chosenFile', selected.element.id)
              current()
              const actualList = actual?.files ?? (actual?.count === 1 && actual.name !== undefined && actual.size !== undefined ? [{ name: actual.name, size: actual.size }] : [])
              const matched = actual?.count === batch.files.length && batch.files.every((f, idx) => actualList[idx]?.name === f.name && actualList[idx]?.size === f.size)
              if (matched) {
                const extra = { selected: true, count: batch.files.length, bytes: batch.totalBytes, files: batch.files.map(f => ({ name: f.name, size: f.size })) }
                if (readbackMode === 'none') return { state: 'done', data: JSON.stringify(extra) }
                const { data } = await buildObservationData(layout, this.runtime, target, inspector.id, {
                  mode: readbackMode, extra
                }, current, obs => this.saveObservation(obs))
                return { state: 'done', data }
              }
            }
          } catch (error) {
            if (!dispatched) throw error
          } finally { if (!dispatched) await batch.cleanup() }
          return { state: 'done', data: JSON.stringify({ verifyNeeded: true, observeAgain: true, note: '文件已交给网页，请重新观察确认选择或上传状态' }) }
        } catch (error) {
          return { state: 'blocked', reason: error instanceof ControlError ? error.message : (error instanceof Error ? error.message : '文件选择未完成'), unsent: true }
        }
      }

      if (command.action !== 'follow' && command.action !== 'back' && command.action !== 'forward' && command.action !== 'reload') {
        throw new Error('导航操作类型无效')
      }
      if (command.action === 'follow') {
        const snapshot = await inspectPage(layout, target, current)
        const prior = verifyObservationHandle(this.findObservation(target, command.observation), target, command.observation)
        const selected = resolveControl(snapshot.controls, prior, command.control, inspector.id)
        destination = selected.field?.href
        if (selected.field?.type !== 'link' || !destination || destination !== prior.controls[command.control - 1]?.anchor.href || !this.runtime.controlUrl(destination))
          throw new ControlError('链接已变化或目标地址不可打开')
      } else if (command.observation !== undefined) {
        verifyObservationHandle(this.findObservation(target, command.observation), target, command.observation)
      }
      this.reset(lease)
    } finally {
      signal.removeEventListener('abort', close)
      close()
    }

    assert()
    if (command.action === 'follow' && destination) await navigateControl(this.runtime, tab, { url: destination }, guest.getURL(), writeSignal, inputGuard)
    else if (command.action === 'back' || command.action === 'forward' || command.action === 'reload')
      await navigateControl(this.runtime, tab, { command: command.action }, guest.getURL(), writeSignal, inputGuard)
    else throw new Error('导航操作类型无效')
    return this.readbackAfter(target, readbackMode, { page: target.page, navigated: true, url: stripUrlCredentials(guest.getURL()), reloaded: command.action === 'reload' }, signal, guard)
  }
}
