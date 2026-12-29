/** P6 外部浏览器控制薄壳：复用终态 A 共享内核，提供回合级 attach/detach、取消禁重挂、轻量写前校验、截图遮盖与 dialog 处理。 */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeImage, type NativeImage } from 'electron'
import {
  browserBlocked, isBrowserReadOnlyCommand, resolveDevServerUrl,
  type BrowserCommand, type BrowserReply, type BrowserRequest, type BrowserReturnObservation
} from '../../../../protocol'
import { normalizeBrowserOpenUrl } from '../../../../shared/browser'
import { commandToSteps, runStepSequence, summarizeStepOutcome } from '../control/batch'
import { buildObservationData, observationScope, observe, safeLabel, verifyObservationHandle, type Observation } from '../control/observe'
import type { ControlledPage } from '../control/page-adapter'
import { ControlError } from '../control/targets'
import { FrameLayout } from '../inspection/frames'
import { GuestInspector } from '../inspection/inspector'
import type { CdpTransport } from '../inspection/transport'
import { sanitizeExternalUrl, type ExternalBrowserManager, type ExternalPageEntry } from './manager'

interface ExternalPermit {
  id: string
  command: BrowserCommand
  entry?: ExternalPageEntry
  document?: number
}

interface PreWriteField {
  value?: string
  checked?: boolean
  selectedValue?: string
}

interface DialogState {
  type: string
  message: string
  defaultPrompt?: string
}

export interface ExternalControlDeps {
  manager: ExternalBrowserManager
  isEnabled: () => { allowed: boolean; reason?: string }
  defaultOpenBrowser: () => 'builtin' | 'chrome' | 'edge'
  signal: AbortSignal
  generation: number
}

function describeExternalCommand(command: BrowserCommand, entry?: ExternalPageEntry): string {
  if (command.kind === 'act' && command.action === 'open') {
    const label = command.browser === 'edge' ? 'Edge' : command.browser === 'chrome' ? 'Chrome' : '外部浏览器'
    return `打开外部网页 · ${label}${command.environment === 'isolated' ? ' · 隔离环境' : ''}`
  }
  const sourceLabel = entry ? `${entry.profileLabel} · ${safeLabel(entry.title() || sanitizeExternalUrl(entry.url()), 40)}` : '外部网页'
  if (command.kind === 'observe') return `查看外部网页 · ${sourceLabel}`
  if (command.kind === 'verify') return `核对外部网页 · ${sourceLabel}`
  if (command.kind === 'evaluate') return `执行脚本 · ${sourceLabel}`
  if (command.action === 'close') return `关闭外部标签 · ${sourceLabel}`
  if (command.action === 'display') return `切换到外部标签 · ${sourceLabel}`
  return `操作外部网页（${command.action}）· ${sourceLabel}`
}

export class ExternalBrowserControlSession {
  private permit?: ExternalPermit
  private task?: { id: string; cancel: AbortController }
  private readonly observations = new Map<string, Observation>()
  private readonly preWriteSnapshots = new Map<string, { obsId: string; fields: Map<number, PreWriteField> }>()
  private readonly secretByDoc = new Map<string, { document: number; identities: Set<string> }>()
  private readonly attachedTransports = new Map<string, { transport: CdpTransport; offEvent: () => void }>()
  private readonly activeDialogs = new Map<string, DialogState>()
  private readonly canceledProfiles = new Set<string>()
  private readonly referenceSalt = randomUUID()
  private readonly writerId = randomUUID()
  private readonly offDetach: () => void
  private stopped = false

  constructor(private readonly deps: ExternalControlDeps) {
    this.offDetach = deps.manager.onDebuggerDetach((installId, tabId, reason) => {
      if (reason === 'canceled_by_user') {
        this.canceledProfiles.add(installId)
      }
      // 仅移除被 detach 的特定 tabId，不能误清同一资料下其他仍附着的标签。
      for (const [pkey, attached] of [...this.attachedTransports.entries()]) {
        if (pkey.startsWith(`ext:${installId}:`) && pkey.endsWith(`:${tabId}`)) {
          attached.offEvent()
          this.attachedTransports.delete(pkey)
          this.activeDialogs.delete(pkey)
        }
      }
    })
  }

  hasPermit(permitId: string): boolean {
    return this.permit?.id === permitId
  }

  cancel(requestId: string): void {
    if (this.task?.id === requestId) this.task.cancel.abort()
  }

  close(): void {
    if (this.stopped) return
    this.stopped = true
    this.permit = undefined
    this.task?.cancel.abort()
    this.offDetach()
    this.deps.manager.releaseWrite(this.writerId)
    for (const attached of this.attachedTransports.values()) {
      attached.offEvent()
      void Promise.resolve(attached.transport.detach()).catch(() => {})
    }
    this.attachedTransports.clear()
    this.activeDialogs.clear()
    this.observations.clear()
    this.preWriteSnapshots.clear()
    this.secretByDoc.clear()
  }

  private assertEnabled(): void {
    if (this.stopped || this.deps.signal.aborted) throw new Error('外部浏览器控制会话已结束')
    const status = this.deps.isEnabled()
    if (!status.allowed) throw new Error(status.reason ?? '已关闭「允许 AI 操作浏览器」，请在设置 → 浏览器中开启')
  }

  private secretState(entry: ExternalPageEntry): Set<string> {
    const current = this.secretByDoc.get(entry.physicalKey)
    if (!current || current.document !== entry.document) {
      const created = { document: entry.document, identities: new Set<string>() }
      this.secretByDoc.set(entry.physicalKey, created)
      return created.identities
    }
    return current.identities
  }

  private async ensureAttached(entry: ExternalPageEntry): Promise<CdpTransport> {
    if (entry.installId && this.canceledProfiles.has(entry.installId)) {
      throw new ControlError('你已取消浏览器调试，本回合不再自动重新连接')
    }
    const existing = this.attachedTransports.get(entry.physicalKey)
    if (existing && existing.transport.isAlive() && existing.transport.isAttached()) {
      return existing.transport
    }
    existing?.offEvent()
    const transport = entry.createTransport()
    await transport.attach()
    const offEvent = transport.onEvent((method, params) => {
      if (method === 'Page.javascriptDialogOpening') {
        this.activeDialogs.set(entry.physicalKey, {
          type: typeof params.type === 'string' ? params.type : 'alert',
          message: typeof params.message === 'string' ? params.message : '',
          ...(typeof params.defaultPrompt === 'string' && { defaultPrompt: params.defaultPrompt })
        })
      } else if (method === 'Page.javascriptDialogClosed') {
        this.activeDialogs.delete(entry.physicalKey)
      }
    })
    this.attachedTransports.set(entry.physicalKey, { transport, offEvent })
    return transport
  }

  private toControlledPage(entry: ExternalPageEntry, transport: CdpTransport): ControlledPage {
    const lease = `ext-${this.deps.generation}-${entry.page.slice(5)}`
    return {
      page: entry.page,
      site: (() => {
        try { return new URL(entry.url()).origin } catch { return 'external' }
      })(),
      scope: `${lease}:${entry.document}`,
      lease,
      referenceView: this.referenceSalt,
      hasNativeBridge: false,
      source: 'external',
      url: () => entry.url(),
      isAlive: () => entry.isAlive(),
      isLoadingMainFrame: () => false,
      captureFrame: async () => {
        const res = await transport.send<{ data?: string }>('Page.captureScreenshot', { format: 'png' })
        if (!res.data) throw new Error('外部浏览器未返回截图数据')
        const buf = Buffer.from(res.data, 'base64')
        if (buf.length > 16 * 1024 * 1024) throw new Error('外部浏览器截图超出 16 MiB 上限')
        const image: NativeImage = nativeImage.createFromBuffer(buf)
        if (image.isEmpty()) throw new Error('外部浏览器截图解码失败')
        return image
      },
      document: () => entry.document,
      isSecret: identity => this.secretState(entry).has(identity),
      markSecret: identity => { this.secretState(entry).add(identity) },
      hasSecrets: () => this.secretState(entry).size > 0
    }
  }

  private saveObservation(obs: Observation): void {
    this.observations.delete(obs.scope)
    this.observations.set(obs.scope, obs)
    if (this.observations.size > 16) {
      const oldest = this.observations.keys().next().value!
      this.observations.delete(oldest)
      this.preWriteSnapshots.delete(oldest)
    }
  }

  private findObservation(page: ControlledPage, obsId?: string): Observation | undefined {
    const scope = observationScope(page)
    const obs = this.observations.get(scope)
    if (!obs) return undefined
    if (obsId !== undefined && obs.id !== obsId) return undefined
    if (obs.lease !== page.lease || obs.document !== page.document()) {
      this.observations.delete(scope)
      this.preWriteSnapshots.delete(scope)
      return undefined
    }
    return obs
  }

  private async capturePreWriteFields(layout: FrameLayout, snapshot: Observation): Promise<void> {
    const fields = new Map<number, PreWriteField>()
    const root = await layout.root().catch(() => undefined)
    if (!root) return
    const list = await layout.inspector.query(root.world, 'controls', { includeFields: true }).catch(() => undefined)
    if (!list) return
    for (let i = 0; i < snapshot.controls.length; i++) {
      const ctrl = snapshot.controls[i]
      if (ctrl.worldId !== root.world.id) continue
      const el = list.elements.find(candidate => candidate.id === ctrl.nodeId)
      if (!el?.field) continue
      fields.set(i + 1, {
        value: el.field.value,
        checked: el.field.checked,
        selectedValue: el.field.selectedValue
      })
    }
    this.preWriteSnapshots.delete(snapshot.scope)
    this.preWriteSnapshots.set(snapshot.scope, { obsId: snapshot.id, fields })
    while (this.preWriteSnapshots.size > 16) {
      const oldest = this.preWriteSnapshots.keys().next().value
      if (oldest === undefined) break
      this.preWriteSnapshots.delete(oldest)
    }
  }

  /** 写前轻量核对：仅在首次交互前比对目标控件的 value/checked/selectedValue，避免 options 与 onFocus 格式化误报。 */
  private async checkBorrowedFieldUnchanged(layout: FrameLayout, snapshot: Observation, command: BrowserCommand): Promise<string | undefined> {
    if (command.kind !== 'act') return undefined
    const recorded = this.preWriteSnapshots.get(snapshot.scope)
    if (!recorded || recorded.obsId !== snapshot.id) return undefined
    const targets: Array<{ control: number; op: 'fill' | 'select' | 'check' }> = []
    if (command.action === 'fill' || command.action === 'select' || command.action === 'check') {
      targets.push({ control: command.control, op: command.action })
    } else if (command.action === 'batch') {
      for (const step of command.steps) {
        if (step.op === 'fill' || step.op === 'select' || step.op === 'check') {
          targets.push({ control: step.control, op: step.op })
        }
      }
    }
    if (targets.length === 0) return undefined
    const root = await layout.root().catch(() => undefined)
    if (!root) return undefined
    for (const target of targets) {
      const before = recorded.fields.get(target.control)
      const meta = snapshot.controls.at(target.control - 1)
      if (!before || !meta || meta.worldId !== root.world.id) continue
      const current = await layout.inspector.query(root.world, 'field', meta.nodeId).catch(() => undefined)
      if (!current) continue
      const changed = target.op === 'check'
        ? current.checked !== before.checked
        : target.op === 'select'
          ? current.selectedValue !== before.selectedValue
          : current.value !== before.value
      if (changed) {
        return `检测到控件 ${target.control} 的值在观察后已被修改，已停止写入并保留页面现值，请重新观察确认`
      }
    }
    return undefined
  }

  private prepare(command: BrowserCommand): BrowserReply {
    this.permit = undefined
    this.assertEnabled()
    if (command.kind === 'act' && command.action === 'open') {
      const brand = command.browser ?? this.deps.defaultOpenBrowser()
      if (brand === 'builtin') return browserBlocked('内置浏览器打开操作应走内置路由')
      if (command.environment !== 'isolated') {
        try {
          this.deps.manager.resolveExtensionProfile(brand, command.profile)
        } catch (error) {
          return browserBlocked(error instanceof Error ? error.message : '目标外部浏览器未连接')
        }
      }
      const id = randomUUID()
      this.permit = { id, command }
      return { state: 'prepared', permit: id, scope: `ext-open-${brand}`, summary: describeExternalCommand(command) }
    }
    const entry = this.deps.manager.resolve(command.target)
    if (!entry || !entry.isAlive()) {
      return browserBlocked('未找到对应的外部浏览器页面，请先调用 workspace_status({ source: "external" }) 查看可用标签')
    }
    if (entry.installId && this.canceledProfiles.has(entry.installId)) {
      return browserBlocked('你已取消浏览器调试，本回合不再自动重新连接')
    }
    // 日常扩展资料与借用直连/Electron 实例默认关闭任意脚本，待审批界面支持完整脚本展示后再评估开放。
    if (command.kind === 'evaluate' && entry.connection !== 'isolated') {
      return browserBlocked('外部日常资料与借用实例默认禁用 browser_evaluate（仅自建隔离环境开放），请改用 browser_observe / browser_act')
    }
    if (command.kind === 'act' && command.action === 'upload') {
      return browserBlocked('外部浏览器暂不支持 upload 直传，请改用 click 点击页面上传按钮以弹出系统文件选择框由用户选择')
    }
    if (command.kind === 'act' && ['download', 'resize', 'colorScheme', 'follow'].includes(command.action)) {
      return browserBlocked(`外部浏览器当前阶段暂不支持动作 ${command.action}`)
    }
    const id = randomUUID()
    this.permit = { id, command, entry, document: entry.document }
    const scope = ['ext', entry.page.slice(5), entry.document, command.kind === 'observe' && command.picture ? 'image' : 'text'].join('-')
    return { state: 'prepared', permit: id, scope, summary: describeExternalCommand(command, entry) }
  }

  async request(request: BrowserRequest): Promise<BrowserReply> {
    if (request.operation.type === 'prepare') {
      try { return this.prepare(request.operation.command) }
      catch (error) { return browserBlocked(error instanceof Error ? error.message : '外部浏览器操作不可用') }
    }
    if (this.stopped || this.task) return browserBlocked('外部页面会话已停止或正在执行其他操作')
    const op = request.operation
    const permit = this.permit
    this.permit = undefined
    if (!permit || permit.id !== op.permit) return browserBlocked('外部网页操作许可已失效，请重新观察后重试')

    const controller = new AbortController()
    const taskId = request.requestId
    this.task = { id: taskId, cancel: controller }
    const deadlineTimer = setTimeout(() => controller.abort(), Math.max(0, request.deadline - Date.now()))
    const signal = controller.signal
    const command = permit.command
    let dispatched = false
    let acquiredWrite = false

    try {
      this.assertEnabled()
      if (command.kind === 'act' && command.action === 'open') {
        const brand = command.browser ?? this.deps.defaultOpenBrowser()
        if (brand === 'builtin') return browserBlocked('内置浏览器打开操作应走内置路由')
        const rawUrl = command.devServerPort !== undefined
          ? resolveDevServerUrl(command.devServerPort, command.url)
          : command.url?.trim()
        if (!rawUrl || rawUrl === 'about:blank') {
          dispatched = true
          const opened = command.environment === 'isolated'
            ? await this.deps.manager.openBlankInIsolated(brand, command.profile)
            : await this.deps.manager.openBlankInExtension(brand, command.profile)
          return {
            state: 'done',
            data: JSON.stringify({
              source: 'external',
              opened: true,
              browser: opened.browser,
              connection: command.environment === 'isolated' ? 'isolated' : 'extension',
              profileLabel: opened.profileLabel,
              url: 'about:blank'
            })
          }
        }
        const normalized = normalizeBrowserOpenUrl(rawUrl)
        dispatched = true
        const entry = command.environment === 'isolated'
          ? await this.deps.manager.openInIsolated(brand, normalized, command.profile)
          : await this.deps.manager.openInExtension(brand, normalized, command.profile)
        return {
          state: 'done',
          data: JSON.stringify({
            source: 'external',
            page: entry.page,
            opened: true,
            browser: entry.browser,
            connection: entry.connection,
            profileLabel: entry.profileLabel,
            url: sanitizeExternalUrl(entry.url()),
            observeAgain: true
          })
        }
      }

      const entry = permit.entry!
      if (!entry.isAlive()) return { state: 'blocked', reason: '原外部浏览器标签已关闭或连接已断开', unsent: true }
      const isRead = isBrowserReadOnlyCommand(command)
      if (!isRead) {
        const busy = this.deps.manager.acquireWrite(entry.physicalKey, this.writerId)
        if (busy) return { state: 'blocked', reason: busy, unsent: true }
        acquiredWrite = true
      }

      if (command.kind === 'act' && command.action === 'close') {
        const cleanUrl = sanitizeExternalUrl(entry.url())
        const attached = this.attachedTransports.get(entry.physicalKey)
        if (attached) {
          attached.offEvent()
          this.attachedTransports.delete(entry.physicalKey)
        }
        this.activeDialogs.delete(entry.physicalKey)
        const closeScope = `ext-${this.deps.generation}-${entry.page.slice(5)}:${entry.document}`
        this.observations.delete(closeScope)
        this.preWriteSnapshots.delete(closeScope)
        this.secretByDoc.delete(entry.physicalKey)
        dispatched = true
        await this.deps.manager.closePage(entry)
        return {
          state: 'done',
          data: JSON.stringify({ source: 'external', page: entry.page, closed: true, url: cleanUrl })
        }
      }

      if (command.kind === 'act' && command.action === 'display') {
        dispatched = true
        await this.deps.manager.displayPage(entry)
        const base = {
          source: 'external',
          page: entry.page,
          displayed: true,
          presentation: { state: 'visible' as const, visibleTarget: entry.page },
          url: sanitizeExternalUrl(entry.url())
        }
        if (command.returnObservation === undefined || command.returnObservation === 'none') {
          return { state: 'done', data: JSON.stringify(base) }
        }
        const transport = await this.ensureAttached(entry)
        const inspector = new GuestInspector(transport, () => inspector.close())
        try {
          const world = await inspector.start()
          const layout = new FrameLayout(inspector, world)
          const generation = inspector.generation
          const page = this.toControlledPage(entry, transport)
          const current = () => {
            signal.throwIfAborted()
            this.assertEnabled()
            if (!entry.isAlive()) throw new ControlError('原外部浏览器标签已关闭或断连')
            if (inspector.signal.aborted || inspector.generation !== generation) throw new ControlError('外部网页框架已变化，请重新观察')
          }
          const { data } = await buildObservationData(layout, page, inspector.id, {
            mode: command.returnObservation,
            extra: { ...base, readback: 'ready', observeAgain: true }
          }, current, obs => this.saveObservation(obs))
          const saved = this.findObservation(page)
          if (saved) await this.capturePreWriteFields(layout, saved)
          return { state: 'done', data }
        } finally {
          inspector.close()
        }
      }

      const transport = await this.ensureAttached(entry)
      const activeDialog = this.activeDialogs.get(entry.physicalKey)
      if (command.kind === 'act' && command.action === 'dialog') {
        if (!activeDialog) return { state: 'blocked', reason: '当前外部页面没有待处理的弹窗', unsent: true }
        dispatched = true
        await transport.send('Page.handleJavaScriptDialog', {
          accept: command.decision === 'accept',
          ...(command.promptText !== undefined && { promptText: command.promptText })
        })
        await delay(60, undefined, { signal })
        return {
          state: 'done',
          data: JSON.stringify({ source: 'external', page: entry.page, dialogHandled: true, decision: command.decision, observeAgain: true })
        }
      }
      if (activeDialog && command.kind !== 'observe') {
        return { state: 'blocked', reason: `页面存在挂起的 ${activeDialog.type} 弹窗（${safeLabel(activeDialog.message, 80)}），请先处理弹窗`, unsent: true }
      }

      const inspector = new GuestInspector(transport, () => inspector.close())
      try {
        const world = await inspector.start()
        const layout = new FrameLayout(inspector, world)
        const generation = inspector.generation
        const page = this.toControlledPage(entry, transport)
        const current = () => {
          signal.throwIfAborted()
          this.assertEnabled()
          if (!entry.isAlive()) throw new ControlError('原外部浏览器标签已关闭或断连')
          if (inspector.signal.aborted || inspector.generation !== generation) throw new ControlError('外部网页框架已变化，请重新观察')
        }

        if (command.kind === 'observe' || command.kind === 'verify' || (command.kind === 'act' && command.action === 'reveal')) {
          const prev = 'observation' in command ? this.findObservation(page, command.observation) : this.findObservation(page)
          const extra = command.kind === 'observe' && activeDialog ? { activeDialog } : undefined
          const reply = await observe(layout, page, command, prev, inspector.id, current, obs => this.saveObservation(obs), undefined, extra)
          if (command.kind === 'observe' && reply.state === 'done') {
            const saved = this.findObservation(page)
            if (saved) await this.capturePreWriteFields(layout, saved)
          }
          return reply
        }

        if (command.kind === 'evaluate') {
          dispatched = true
          const reply = await inspector.evaluateScript(command.expression, {
            isolated: command.isolated !== false,
            awaitPromise: command.awaitPromise,
            timeoutMs: command.timeoutMs,
            signal
          })
          return { state: reply.error ? 'pending' : 'done', data: JSON.stringify({ source: 'external', page: entry.page, ...reply }) }
        }

        const readbackMode: BrowserReturnObservation = command.returnObservation ?? 'summary'
        if (command.action === 'reload' || command.action === 'back' || command.action === 'forward') {
          dispatched = true
          if (command.action === 'reload') await transport.send('Page.reload')
          else if (command.action === 'back') await transport.send('Runtime.evaluate', { expression: 'history.back()' })
          else await transport.send('Runtime.evaluate', { expression: 'history.forward()' })
          await delay(300, undefined, { signal })
          if (readbackMode === 'none') {
            return { state: 'done', data: JSON.stringify({ source: 'external', page: entry.page, navigated: true, url: sanitizeExternalUrl(entry.url()) }) }
          }
          const { data } = await buildObservationData(layout, page, inspector.id, {
            mode: readbackMode, extra: { navigated: true, url: sanitizeExternalUrl(entry.url()) }
          }, current, obs => this.saveObservation(obs))
          return { state: 'done', data }
        }

        const steps = commandToSteps(command)
        if (!steps) return browserBlocked(`外部浏览器暂不支持动作 ${command.action}`)
        const obsId = 'observation' in command ? command.observation : undefined
        if (obsId === undefined && command.action !== 'scroll' && command.action !== 'wait') {
          throw new ControlError(`${command.action} 需要传入 observation 编号，请先调用 browser_observe`)
        }
        const snapshot = obsId !== undefined
          ? verifyObservationHandle(this.findObservation(page, obsId), page, obsId)
          : this.findObservation(page)

        if (snapshot && entry.connection !== 'isolated') {
          const drift = await this.checkBorrowedFieldUnchanged(layout, snapshot, command)
          if (drift) return { state: 'blocked', reason: drift, unsent: true }
        }

        const deadline = Math.min(request.deadline - 1000, Date.now() + 30000)
        dispatched = true
        const outcome = await runStepSequence(
          layout, inspector, page, steps, snapshot, request.requestId, deadline, signal, current, current,
          item => page.markSecret(item.identity)
        )
        if (outcome.navigated) {
          const scope = observationScope(page)
          this.observations.delete(scope)
          this.preWriteSnapshots.delete(scope)
        }
        const { dispatch, incomplete, meta } = summarizeStepOutcome(outcome, {
          sourcePage: entry.page,
          ...(outcome.navigated && entry.isAlive() && { navigatedUrl: sanitizeExternalUrl(entry.url()) })
        })
        if (dispatch === 'unsent' && incomplete) {
          return { state: 'blocked', reason: outcome.reason ?? '操作未执行，请重新观察后重试', unsent: true }
        }
        const finalState = incomplete ? 'pending' : 'done'
        if (readbackMode === 'none') {
          return { state: finalState, data: JSON.stringify({ source: 'external', page: entry.page, ...meta, observeAgain: true }) }
        }
        try {
          const { data } = await buildObservationData(layout, page, inspector.id, {
            mode: readbackMode,
            extra: { ...meta, readback: 'ready', observeAgain: true }
          }, current, obs => this.saveObservation(obs))
          const saved = this.findObservation(page)
          if (saved) await this.capturePreWriteFields(layout, saved)
          return { state: finalState, data }
        } catch {
          return {
            state: 'pending',
            data: JSON.stringify({
              source: 'external', page: entry.page, ...meta,
              dispatch: 'unknown', readback: 'unavailable', observeAgain: true,
              reason: '操作已发出但回读失败，结果可能已生效，请先只读核对页面，切勿盲目重试'
            })
          }
        }
      } finally {
        inspector.close()
      }
    } catch (error) {
      const reason = error instanceof ControlError
        ? error.message
        : signal.aborted
          ? '外部浏览器操作已取消'
          : error instanceof Error && error.message
            ? error.message
            : '外部浏览器操作中断，请先核对页面状态'
      return { state: 'blocked', reason, ...(dispatched ? {} : { unsent: true }) }
    } finally {
      clearTimeout(deadlineTimer)
      if (acquiredWrite) this.deps.manager.releaseWrite(this.writerId)
      if (this.task.id === taskId) this.task = undefined
    }
  }
}
