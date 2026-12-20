/** 主进程内的一次页面操作。导航前释放节点，导航后重新取得文档证据。 */
import type { BrowserCommand, BrowserReply } from '../../../../protocol'
import { GuestInspector } from '../inspection/inspector'
import { FrameLayout } from '../inspection/frames'
import type { BrowserTabRuntime } from '../runtime'
import { describeInput, runInputs } from './input'
import { inspectPage, observe, verifyObservation, type Observation } from './observe'
import { ControlError, type Target } from './targets'
import { pickUpload, retainUpload } from './upload'
import { navigateControl, sameSite } from './navigation'

export class PageExecutor {
  private observation?: Observation
  constructor(private readonly runtime: BrowserTabRuntime, private readonly choosing: (active: boolean) => void) {}
  reset() { this.observation = undefined }
  summary(command: BrowserCommand, target: Target) {
    return command.kind === 'act' && (command.action === 'batch' || command.action === 'click' || command.action === 'upload' || command.action === 'download')
      ? describeInput(this.observation, command, target) : ''
  }

  async execute(target: Target, command: BrowserCommand, signal: AbortSignal, guard: () => void, actionId: string): Promise<BrowserReply> {
    const { tab } = target
    const { owner, state: { lease, scopeId } } = tab
    const { guest, window, check } = this.runtime.referenceContext(owner, lease, scopeId)
    const assert = () => { signal.throwIfAborted(); guard(); check() }
    assert()
    if (command.kind === 'act' && command.action === 'display') {
      this.reset()
      return { state: 'done', data: JSON.stringify({ page: target.page, displayed: true }) }
    }
    if (guest.debugger.isAttached()) throw new ControlError('调试器正由点选或开发者工具使用')
    const inspector = new GuestInspector(guest, () => inspector.close())
    const close = () => inspector.close()
    signal.addEventListener('abort', close, { once: true })
    let destination: string | undefined
    try {
      const layout = new FrameLayout(inspector, await inspector.start())
      const generation = inspector.generation
      const current = () => {
        assert()
        if (inspector.signal.aborted || inspector.generation !== generation) throw new ControlError('网页框架已变化，请重新观察')
      }
      current()
      if (command.kind === 'act' && (command.action === 'batch' || command.action === 'click' || command.action === 'download')) {
        const previous = this.observation
        this.reset()
        current()
        const restore = !guest.isFocused()
        if (restore) guest.focus()
        try {
          return await runInputs(layout, target, command, previous, () => {
            current()
            if (!guest.isFocused()) throw new ControlError('网页失去焦点，停止输入')
          }, actionId)
        } finally {
          if (restore && !guest.isDestroyed() && guest.isFocused() && !owner.isDestroyed()) owner.focus()
        }
      }
      if (command.kind === 'act' && command.action === 'upload') {
        const snapshot = this.observation
        this.reset()
        const read = async () => {
          const page = await inspectPage(layout, target, current)
          const prior = verifyObservation(snapshot, target, command.observation, page.identity)
          const selected = page.controls.at(prior.offset + command.control - 1)
          if (!selected?.identifiable || selected.field?.type !== 'file' || selected.before !== prior.controls.at(command.control - 1)?.before ||
              page.controls.filter(item => item.identity === selected.identity).length !== 1)
            throw new ControlError('文件控件已变化或不可操作')
          return { ...selected, field: selected.field }
        }
        try {
          const initial = await read()
          const site = await inspector.query(initial.space.world, 'address')
          current()
          this.choosing(true)
          let file
          try { file = await pickUpload(window, new URL(site.url).origin, initial.field.accept ?? '', signal) }
          finally { this.choosing(false) }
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
              if (actual?.count === 1 && actual.name === file.name && actual.size === file.size)
                return { state: 'pending', data: JSON.stringify({ selected: true, bytes: file.size, reason: '网页已选择文件，请查看站点接收状态' }) }
            }
          } catch (error) {
            if (!dispatched) throw error
          } finally { if (!dispatched) await file.cleanup() }
          return { state: 'pending', data: JSON.stringify({ reason: '文件已交给网页，等待核对选择或上传结果' }) }
        } catch (error) {
          return { state: 'blocked', reason: error instanceof ControlError ? error.message : '文件选择未完成', unsent: true }
        }
      }
      if (command.kind === 'act' && command.action === 'scroll') {
        const page = await inspectPage(layout, target, current)
        verifyObservation(this.observation, target, command.observation, page.identity)
        this.reset()
        const { view } = page.root
        current()
        await layout.scroll(page.root, { x: view.width / 2, y: view.height / 2 }, 0, command.delta)
        current()
        const next = await layout.root()
        return { state: 'done', data: JSON.stringify({ from: view.scrollY, to: next.view.scrollY, observeAgain: true }) }
      }
      if (command.kind !== 'act' || !('observation' in command))
        return await observe(layout, target, command, this.observation, current, item => { this.observation = item })

      const snapshot = await inspectPage(layout, target, current)
      const prior = verifyObservation(this.observation, target, command.observation, snapshot.identity)
      if (command.action === 'follow') {
        const selected = snapshot.controls.at(prior.offset + command.control - 1)
        destination = selected?.field?.href
        if (!selected || selected.field?.type !== 'link' || prior.controls.at(command.control - 1)?.before !== selected.before || !destination ||
            !this.runtime.controlUrl(destination) || !sameSite(guest.getURL(), destination))
          throw new ControlError('链接已变化、不是普通网址或将离开本站，请用户确认')
      }
      const frames = [snapshot.root]
      for (const frame of frames) {
        if (await inspector.query(frame.world, 'dirty')) throw new ControlError('页面或子框架有未保存的输入，请用户确认后手动导航')
        const children = await inspector.query(frame.world, 'frames')
        if (!children || children.length + frames.length > 32) throw new ControlError('无法完整核对页面中的表单')
        for (const child of children) {
          const result = await inspector.child(frame.world, child.id)
          if (!result) throw new ControlError('子框架正在变化，请稍后重试')
          frames.push({ ...frame, world: result.world })
        }
        current()
      }
      current()
      this.reset()
    } finally {
      signal.removeEventListener('abort', close)
      close()
    }

    assert()
    if (command.action === 'follow' && destination) await navigateControl(this.runtime, tab, { url: destination }, guest.getURL(), signal, guard)
    else if (command.action === 'back' || command.action === 'forward' || command.action === 'reload')
      await navigateControl(this.runtime, tab, { command: command.action }, guest.getURL(), signal, guard)
    else throw new Error('导航操作类型无效')
    return { state: 'done', data: JSON.stringify({ page: target.page, navigated: true, reloaded: command.action === 'reload', observeAgain: true }) }
  }
}
