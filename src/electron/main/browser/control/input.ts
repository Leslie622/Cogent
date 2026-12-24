/** 通用网页控件动作与摘要。所有控件目标统一走唯一语义/节点解析，禁止按旧数组下标兜底。 */
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserCommand, BrowserModifier, BrowserMouseButton, BrowserPoint, BrowserReply, BrowserStep } from '../../../../protocol'
import { framePath, outlines, type FrameLayout, type FrameSpace } from '../inspection/frames'
import { bounds, center } from '../inspection/geometry'
import type { BrowserTabRuntime } from '../runtime'
import { watchPageEffects } from './effects'
import { modifierMask } from './keyboard'
import { inspectPage, resolveControl, safeLabel, verifyObservationHandle, type Observation, type VisibleControl } from './observe'
import { fromBrowserTab, type ControlledPage } from './page-adapter'
import { ControlError, type Target } from './targets'

type InputCommand = Extract<BrowserCommand, { action: 'batch' | 'fill' | 'select' | 'check' | 'click' | 'hover' | 'drag' | 'download' | 'upload' | 'press' | 'scroll' | 'wait' }>

function describeStepSummary(step: BrowserStep, observation: Observation | undefined): string {
  const nameOf = (index: number) => {
    const field = observation?.controls.at(index - 1)
    if (!field) throw new ControlError(`无效的控件编号：${index}`)
    return `${index} ${field.label || field.anchor.role}`
  }
  switch (step.op) {
    case 'fill': {
      const label = nameOf(step.control)
      const field = observation?.controls.at(step.control - 1)
      return `${label} → ${(step.secret === true || field?.anchor.fieldType === 'password') ? '••••••' : safeLabel(step.value, 60)}`
    }
    case 'select': return `${nameOf(step.control)} 选 ${safeLabel(step.value, 60)}`
    case 'check': return `${nameOf(step.control)} ${step.checked ? '选中' : '取消选中'}`
    case 'click': return step.control !== undefined ? `点击 ${nameOf(step.control)}` : `点击 (${Math.round(step.x!)},${Math.round(step.y!)})`
    case 'hover': return step.control !== undefined ? `悬停 ${nameOf(step.control)}` : `悬停 (${Math.round(step.x!)},${Math.round(step.y!)})`
    case 'press': return `按键 ${step.key}` + (step.control !== undefined ? ` @ ${nameOf(step.control)}` : '')
    case 'drag': {
      const from = step.fromControl !== undefined ? nameOf(step.fromControl) : `(${Math.round(step.from!.x)},${Math.round(step.from!.y)})`
      const to = step.toControl !== undefined ? nameOf(step.toControl) : `(${Math.round(step.to!.x)},${Math.round(step.to!.y)})`
      return `拖拽 ${from} → ${to}`
    }
    case 'scroll': return `滚动 (${step.deltaX ?? 0},${step.deltaY ?? step.delta ?? 0})` + (step.control !== undefined ? ` @ ${nameOf(step.control)}` : '')
    case 'wait': return `等待 ${[step.state, step.urlIncludes && `url含"${safeLabel(step.urlIncludes, 30)}"`, step.text && `文本"${safeLabel(step.text, 30)}"`, step.control !== undefined && `控件${step.control}`, step.role && `role=${step.role}`].filter(Boolean).join('/')}`
  }
}

export function describeInput(observation: Observation | undefined, command: InputCommand, page: Pick<ControlledPage, 'lease' | 'document'>): string {
  const needsObs = command.action === 'batch' || command.action === 'fill' || command.action === 'select' ||
    command.action === 'check' || command.action === 'click' || command.action === 'hover' ||
    command.action === 'drag' || command.action === 'upload' || command.action === 'download' ||
    (command.action === 'scroll' && command.control !== undefined) ||
    (command.action === 'press' && command.control !== undefined) ||
    (command.action === 'wait' && command.control !== undefined)
  if (needsObs && (!observation || observation.id !== command.observation || observation.lease !== page.lease || observation.document !== page.document())) {
    throw new ControlError('操作需要本页最新观察编号')
  }
  switch (command.action) {
    case 'batch': return command.steps.map((step, i) => ` · ${i + 1}. ${describeStepSummary(step, observation)}`).join('')
    case 'upload': {
      const field = observation?.controls.at(command.control - 1)
      if (!field) throw new ControlError(`无效的控件编号：${command.control}`)
      const names = command.paths?.length ? ` [${command.paths.map(p => safeLabel(basename(p), 40)).join(', ')}]` : ''
      return ` · ${command.control} ${field.label || field.anchor.role}${names}`
    }
    case 'download': {
      const field = observation?.controls.at(command.control - 1)
      if (!field) throw new ControlError(`无效的控件编号：${command.control}`)
      return ` · ${command.control} ${field.label || field.anchor.role}`
    }
    case 'press': return ' · ' + describeStepSummary({ op: 'press', key: command.key, control: command.control, modifiers: command.modifiers }, observation)
    case 'wait': return ' · ' + describeStepSummary({ op: 'wait', state: command.state, text: command.text, urlIncludes: command.urlIncludes, control: command.control, role: command.role, name: command.name, timeoutMs: command.timeoutMs }, observation)
    case 'fill': return ' · ' + describeStepSummary({ op: 'fill', control: command.control, value: command.value, ...(command.secret === true && { secret: true }) }, observation)
    case 'select': return ' · ' + describeStepSummary({ op: 'select', control: command.control, value: command.value }, observation)
    case 'check': return ' · ' + describeStepSummary({ op: 'check', control: command.control, checked: command.checked }, observation)
    case 'click': return ' · ' + describeStepSummary({ op: 'click', control: command.control, x: command.x, y: command.y, button: command.button, doubleClick: command.doubleClick, modifiers: command.modifiers }, observation)
    case 'hover': return ' · ' + describeStepSummary({ op: 'hover', control: command.control, x: command.x, y: command.y }, observation)
    case 'drag': return ' · ' + describeStepSummary({ op: 'drag', fromControl: command.fromControl, toControl: command.toControl, from: command.from, to: command.to, steps: command.steps, modifiers: command.modifiers }, observation)
    case 'scroll': return ' · ' + describeStepSummary({ op: 'scroll', delta: command.delta, deltaX: command.deltaX, deltaY: command.deltaY, control: command.control, x: command.x, y: command.y }, observation)
  }
}

export function supportsFormStep(item: VisibleControl, step: Extract<BrowserStep, { op: 'fill' | 'select' | 'check' }>) {
  const field = item.field
  if (!field || field.disabled) return false
  switch (step.op) {
    case 'check': return field.type === 'checkbox' || (field.type === 'radio' && step.checked)
    case 'select': return field.type === 'select'
    case 'fill':
      if (field.readOnly) return false
      return field.type === 'date' ? /^\d{4}-\d{2}-\d{2}$/.test(step.value)
        : ['text', 'password', 'textarea', 'editable', 'search', 'url', 'number', 'email', 'tel'].includes(field.type)
  }
}

export function formStepSatisfied(item: VisibleControl, step: Extract<BrowserStep, { op: 'fill' | 'select' | 'check' }>) {
  if (!item.field) return false
  if (step.op === 'check') return item.field.checked === step.checked
  if (step.op === 'select') return item.field.value === step.value || item.field.selectedValue === step.value
  return item.field.value === step.value
}

async function resolveControlPoint(layout: FrameLayout, root: FrameSpace, item: VisibleControl) {
  let element = item.element
  let paths = outlines(item.space, [element.box], element.clips)
  if (!paths.length) {
    await layout.reveal(item.space, element.id)
    if (item.space.ancestor) item.space = await layout.refresh(item.space).catch(() => item.space)
    const fresh = await layout.inspector.query(item.space.world, 'inspect', element.id)
    if (fresh) {
      element = fresh
      item.element = fresh
      paths = outlines(item.space, [fresh.box], fresh.clips)
    }
  }
  if (!paths.length) throw new ControlError('目标不在可见区域内')
  let visiblePt = await layout.visiblePoint(root, item.space, element, paths)
  if (!visiblePt) {
    // 首次按 nearest 滚入可能被 sticky 顶栏/底栏遮挡，改用 center 居中重试一次。
    await layout.reveal(item.space, element.id, 'center')
    if (item.space.ancestor) item.space = await layout.refresh(item.space).catch(() => item.space)
    const fresh = await layout.inspector.query(item.space.world, 'inspect', element.id)
    if (fresh) {
      element = fresh
      item.element = fresh
      paths = outlines(item.space, [fresh.box], fresh.clips)
    }
    if (!paths.length) throw new ControlError('目标不在可见区域内')
    visiblePt = await layout.visiblePoint(root, item.space, element, paths)
    if (!visiblePt) {
      const centerPt = center(bounds(paths[0]))
      const blocker = await layout.hit(root, centerPt, 0).catch(() => null)
      const desc = blocker && blocker.element.id !== element.id
        ? `（被 ${blocker.element.tag}${blocker.element.name ? `「${safeLabel(blocker.element.name, 24)}」` : ''} 遮挡）`
        : ''
      throw new ControlError(`目标被页面元素遮挡，无法点击${desc}`)
    }
  }
  const rootPt = visiblePt
  const targetFrame = item.space.world.session
    ? framePath(item.space).find(frame => frame.world.session === item.space.world.session)!
    : root
  return { world: item.space.world.session ? targetFrame.world : root.world, point: targetFrame.fromRoot(rootPt) }
}

function assertViewportPoint(root: FrameSpace, point: BrowserPoint) {
  if (point.x < 0 || point.y < 0 || point.x > root.view.surfaceWidth || point.y > root.view.surfaceHeight)
    throw new ControlError(`坐标 (${Math.round(point.x)}, ${Math.round(point.y)}) 超出当前视口 ${Math.round(root.view.surfaceWidth)}×${Math.round(root.view.surfaceHeight)}`)
}

export async function dispatchClick(
  layout: FrameLayout,
  root: FrameSpace,
  target: { control?: VisibleControl; point?: BrowserPoint },
  options: { button?: BrowserMouseButton; doubleClick?: boolean; modifiers?: readonly BrowserModifier[] },
  check: () => void,
  dispatched?: () => void
) {
  let world = root.world
  let pt: BrowserPoint
  if (target.control) {
    const resolved = await resolveControlPoint(layout, root, target.control)
    world = resolved.world
    pt = resolved.point
  } else {
    assertViewportPoint(root, target.point!)
    pt = target.point!
  }
  const mask = modifierMask(options.modifiers)
  const mod = mask > 0 ? { modifiers: mask } : {}
  const button = options.button ?? 'left'
  const clickCount = options.doubleClick ? 2 : 1
  check()
  await layout.inspector.input(world, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, ...mod })
  check()
  dispatched?.()
  await layout.inspector.input(world, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button, clickCount, ...mod })
  check()
  await layout.inspector.input(world, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button, clickCount, ...mod })
}

export async function dispatchHover(
  layout: FrameLayout,
  root: FrameSpace,
  target: { control?: VisibleControl; point?: BrowserPoint },
  check: () => void
) {
  let world = root.world
  let pt: BrowserPoint
  if (target.control) {
    const resolved = await resolveControlPoint(layout, root, target.control)
    world = resolved.world
    pt = resolved.point
  } else {
    assertViewportPoint(root, target.point!)
    pt = target.point!
  }
  check()
  await layout.inspector.input(world, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y })
}

export async function dispatchDrag(
  layout: FrameLayout,
  root: FrameSpace,
  from: { control?: VisibleControl; point?: BrowserPoint },
  to: { control?: VisibleControl; point?: BrowserPoint },
  steps: number,
  modifiers: readonly BrowserModifier[] | undefined,
  check: () => void
) {
  const resolveEnd = async (end: { control?: VisibleControl; point?: BrowserPoint }) => {
    if (end.control) {
      const resolved = await resolveControlPoint(layout, root, end.control)
      return resolved.point
    }
    assertViewportPoint(root, end.point!)
    return end.point!
  }
  const start = await resolveEnd(from)
  const end = await resolveEnd(to)
  const mask = modifierMask(modifiers)
  const mod = mask > 0 ? { modifiers: mask } : {}
  const count = Math.max(1, Math.min(30, steps))
  check()
  await layout.inspector.input(root.world, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y, ...mod })
  check()
  await layout.inspector.input(root.world, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', clickCount: 1, buttons: 1, ...mod })
  for (let i = 1; i <= count; i++) {
    const ratio = i / count
    check()
    await layout.inspector.input(root.world, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: start.x + (end.x - start.x) * ratio,
      y: start.y + (end.y - start.y) * ratio,
      button: 'left',
      buttons: 1,
      ...mod
    })
  }
  check()
  await layout.inspector.input(root.world, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', clickCount: 1, ...mod })
}

export async function runDownloadAction(
  layout: FrameLayout,
  runtime: BrowserTabRuntime,
  target: Target,
  command: Extract<BrowserCommand, { action: 'download' }>,
  previous: Observation | undefined,
  check: () => void,
  actionId: string
): Promise<BrowserReply> {
  const pageAdapter = fromBrowserTab(target, runtime)
  const snapshot = verifyObservationHandle(previous, pageAdapter, command.observation)
  const page = await inspectPage(layout, pageAdapter, check)
  const item = resolveControl(page.controls, snapshot, command.control, layout.inspector.id)
  const url = item.field?.href
  if (!url || !runtime.controlUrl(url)) throw new ControlError('目标不是可下载的 http(s) 链接')
  const guest = target.tab.guest!
  const effects = watchPageEffects(target.tab, guest, actionId)
  try {
    check()
    guest.downloadURL(url)
    const limit = Date.now() + 4000
    while (Date.now() < limit) {
      const seen = effects.read()
      if (seen.downloads.length > 0) return { state: 'done', data: JSON.stringify({ started: true, windows: seen.windows, downloads: seen.downloads }) }
      check()
      await delay(60, undefined, { signal: layout.inspector.signal })
    }
    return { state: 'done', data: JSON.stringify({ started: true, verifyNeeded: true, note: '已触发下载请求，请在下载列表中确认保存状态' }) }
  } finally {
    effects.close()
  }
}
