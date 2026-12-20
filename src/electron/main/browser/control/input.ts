/** 逐项复核目标和原值。任何一次派发后的不确定结果均结束整批。 */
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserCommand, BrowserReply, BrowserStep } from '../../../../protocol'
import { framePath, outlines, type FrameLayout, type FrameSpace } from '../inspection/frames'
import { inspectPage, safeLabel, verifyObservation, type Observation, type VisibleControl } from './observe'
import { ControlError, type Target } from './targets'
import { watchPageEffects } from './effects'
import { sameSite } from './navigation'

type Write = Extract<BrowserCommand, { action: 'batch' | 'click' | 'download' }>
type InputCommand = Write | Extract<BrowserCommand, { action: 'upload' }>
type Step = BrowserStep | { op: 'click'; control: number } | { op: 'download'; control: number }
const stepsOf = (command: Write): Step[] => command.action === 'batch' ? command.steps : [{ op: command.action, control: command.control }]

export function describeInput(observation: Observation | undefined, command: InputCommand, target: Target) {
  if (!observation || observation.id !== command.observation || observation.page !== target.page)
    throw new ControlError('操作需要本页最新观察编号')
  const steps = command.action === 'upload' ? [{ op: 'click' as const, control: command.control }] : stepsOf(command)
  return steps.map(step => {
    const field = observation.controls.at(step.control - 1)
    if (!field) throw new ControlError('无效的控件编号')
    const value = step.op === 'click' || step.op === 'download' ? '' : ' → ' + (step.op === 'check' ? step.checked ? '选中' : '取消选中' : safeLabel(step.value, 80))
    return ' · ' + step.control + ' ' + field.label + value + (field.frameSite === target.site ? '' : ' · ' + field.frameSite)
  }).join('')
}

function supports(item: VisibleControl, step: Step) {
  const field = item.field
  if (!field) return false
  switch (step.op) {
    case 'click': return field.type === 'button'
    case 'download': return field.type === 'download' && field.href !== undefined
    case 'check': return field.type === 'checkbox' || (field.type === 'radio' && step.checked)
    case 'select': return field.type === 'select' && field.options?.filter(value => value === step.value).length === 1
    case 'fill':
      return field.type === 'date' ? /^\d{4}-\d{2}-\d{2}$/.test(step.value)
        : ['text', 'textarea', 'editable', 'search', 'url', 'number', 'email', 'tel'].includes(field.type)
  }
}

function satisfied(item: VisibleControl, step: Step) {
  if (!item.field || step.op === 'click' || step.op === 'download') return false
  return step.op === 'check' ? item.field.checked === step.checked : item.field.value === step.value
}

async function activate(layout: FrameLayout, root: FrameSpace, item: VisibleControl, target: Target, check: () => void) {
  const { world } = item.space
  if (world.session) {
    const top = framePath(item.space).find(frame => frame.world.session === world.session)!
    const point = await layout.visiblePoint(root, item.space, item.element, outlines(item.space, [item.element.box], item.element.clips))
    if (!point) throw new ControlError('点击位置已被遮挡')
    const { x, y } = top.fromRoot(point)
    const mouse = { x, y, button: 'left', clickCount: 1 }
    check()
    await layout.inspector.input(world, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse })
    check()
    await layout.inspector.input(world, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse })
  } else {
    const guest = target.tab.guest!
    check()
    guest.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
    check()
    guest.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
  }
}

export async function runInputs(layout: FrameLayout, target: Target, command: Write, previous: Observation | undefined,
  check: () => void, actionId: string): Promise<BrowserReply> {
  const progress = stepsOf(command).map(step => ({ control: step.control, status: '未执行' }))
  const steps = stepsOf(command)
  let sent = false
  let effects: ReturnType<typeof watchPageEffects> | undefined
  const inspector = layout.inspector
  try {
    const start = await inspectPage(layout, target, check)
    const snapshot = verifyObservation(previous, target, command.observation, start.identity)
    const before = snapshot.controls.map(item => item.before)
    const find = (controls: VisibleControl[], step: Step) => {
      const item = controls.at(snapshot.offset + step.control - 1)
      if (!item?.identifiable || !supports(item, step) || controls.filter(c => c.identity === item.identity).length !== 1 ||
          item.identity !== snapshot.controls.at(step.control - 1)?.identity) throw new ControlError('控件不存在、重复、受保护或不支持自动输入')
      return item
    }
    for (const step of steps) find(start.controls, step)
    const read = async (step: Step) => {
      const page = await inspectPage(layout, target, check)
      if (page.identity !== snapshot.identity || before.some((value, i) => page.controls[snapshot.offset + i]?.before !== value))
        throw new ControlError('记录、控件或原值已变化，已停止')
      return { root: page.root, item: find(page.controls, step) }
    }
    for (const [index, step] of steps.entries()) {
      const { item } = await read(step)
      if (satisfied(item, step)) { progress[index].status = '已满足'; continue }
      const { world } = item.space
      const id = item.element.id
      if (step.op === 'download') {
        const guest = target.tab.guest!
        const url = item.field?.href
        if (!url || !/^https?:\/\//iu.test(url) || !sameSite(guest.getURL(), url))
          throw new ControlError('下载地址与当前站点不一致')
        check()
        effects = watchPageEffects(target.tab, guest, actionId)
        sent = true
        progress[index].status = '待核对'
        guest.downloadURL(url)
        const limit = Date.now() + 5000
        while (Date.now() < limit) {
          const seen = effects.read()
          if (seen.downloads.length === 1)
            return { state: 'done', data: JSON.stringify({ actionId, ...seen }) }
          if (seen.downloads.length > 1) break
          check()
          await delay(60, undefined, { signal: inspector.signal })
        }
        throw new ControlError('未能唯一关联下载，请在下载列表核对')
      }
      const receipt = step.op === 'click' ? await inspector.query(world, 'receipt') : ''
      check()
      sent = true
      progress[index].status = '待核对'
      if (!await inspector.query(world, 'focusControl', id, step.op === 'fill')) throw new ControlError('字段无法聚焦')
      const { root, item: focused } = await read(step)
      if (!focused.field?.focused || focused.element.id !== id) throw new ControlError('焦点或字段已变化')
      check()
      if (step.op === 'fill') {
        if (focused.field.type === 'date') {
          if (!await inspector.query(world, 'setDate', id, step.value)) throw new ControlError('日期格式或范围不符合网页要求')
        } else if (world.session) await inspector.input(world, 'Input.insertText', { text: step.value })
        else await target.tab.guest!.insertText(step.value)
      } else if (step.op === 'select') {
        if (!await inspector.query(world, 'setOption', id, step.value)) throw new ControlError('选项已变化')
      } else {
        if (step.op === 'click') effects = watchPageEffects(target.tab, target.tab.guest!, actionId)
        await activate(layout, root, focused, target, check)
      }
      check()
      if (step.op === 'click') {
        const deadline = Date.now() + 2500
        while (Date.now() < deadline) {
          const seen = effects?.read()
          if (seen?.windows.length || seen?.downloads.length)
            return { state: 'pending', data: JSON.stringify({ actionId, ...seen, reason: '请在弹出的窗口或下载列表核对结果' }) }
          const next = await inspector.query(world, 'receipt')
          check()
          if (next && next !== receipt) {
            const record = item.element.nearby.match(/[A-Z]{1,12}-[0-9]{2,20}/)?.[0]
            const confirmed = !!record && next.includes(record) && /(?:草稿号|回执号|receipt)\s*[:：#]?\s*[A-Z0-9-]{4,40}/i.test(next)
            return { state: confirmed ? 'done' : 'pending', data: JSON.stringify({ confirmed, receipt: safeLabel(next) }) }
          }
          await delay(80, undefined, { signal: inspector.signal })
        }
        throw new ControlError('未找到与本次操作匹配的新业务回执')
      }
      await inspector.query(world, 'blurControl', id)
      const after = await inspectPage(layout, target, check)
      const actual = find(after.controls, step)
      if (!satisfied(actual, step) || after.identity !== snapshot.identity) throw new ControlError('字段回读未通过，停止后续输入')
      progress[index].status = '已核对'
      before[step.control - 1] = actual.before
      if (before.some((value, i) => after.controls[snapshot.offset + i]?.before !== value)) throw new ControlError('其他字段发生联动变化')
    }
    return { state: 'done', data: JSON.stringify({ progress, observeAgain: true }) }
  } catch (error) {
    const reason = error instanceof ControlError ? error.message : '操作已中断'
    return sent ? { state: 'pending', data: JSON.stringify({ actionId, reason, progress, ...effects?.read() }) } : { state: 'blocked', reason, unsent: true }
  } finally { effects?.close() }
}
