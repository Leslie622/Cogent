/** 混合动作序列与条件等待执行器。复用同一检查器连接，在触发动作前记录基线，绝不按旧数组下标错配控件。 */
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserStep } from '../../../../protocol'
import { FrameLayout, outlines } from '../inspection/frames'
import type { GuestInspector } from '../inspection/inspector'
import { watchPageEffects } from './effects'
import { dispatchClick, dispatchDrag, dispatchHover, formStepSatisfied, supportsFormStep } from './input'
import { dispatchKeyPress, resolveFocusedWorld } from './keyboard'
import { describeMatches, inspectPage, resolveControl, type Observation, type VisibleControl } from './observe'
import { ControlError, type Target } from './targets'

export type StepStatus = '已满足' | '已派发' | '已核实' | '未执行' | '结果未知'
export interface StepOutcome {
  step: number
  op: BrowserStep['op']
  status: StepStatus
  detail?: string
}

interface WaitBaseline {
  url: string
  document: number
  text?: string
  control?: { value?: string; checked?: boolean; text?: string; visible: boolean }
}

const textSampleLimit = 12000

async function captureBaseline(
  layout: FrameLayout,
  target: Target,
  snapshot: Observation | undefined,
  waitStep: Extract<BrowserStep, { op: 'wait' }>,
  controls: VisibleControl[]
): Promise<WaitBaseline> {
  const guest = target.tab.guest!
  const baseline: WaitBaseline = { url: guest.getURL(), document: target.tab.document }
  if (waitStep.state === 'changed') {
    const root = await layout.root()
    if (waitStep.control !== undefined && snapshot) {
      try {
        const item = resolveControl(controls, snapshot, waitStep.control, layout.inspector.id)
        baseline.control = {
          value: item.field?.value,
          checked: item.field?.checked,
          text: item.element.text,
          visible: true
        }
      } catch {
        baseline.control = { visible: false }
      }
    } else {
      const visible = await layout.inspector.query(root.world, 'visibleText', textSampleLimit, 0).catch(() => undefined)
      baseline.text = visible?.text ?? ''
    }
  }
  return baseline
}

async function runWaitStep(
  layout: FrameLayout,
  target: Target,
  snapshot: Observation | undefined,
  step: Extract<BrowserStep, { op: 'wait' }>,
  baseline: WaitBaseline,
  deadline: number,
  signal: AbortSignal,
  check: () => void
): Promise<{ met: boolean; detail?: string }> {
  const stepDeadline = Math.min(deadline, Date.now() + (step.timeoutMs ?? 5000))
  const guest = target.tab.guest!
  const inspector = layout.inspector
  let generation = -1
  for (;;) {
    check()
    const sameDocument = !snapshot || target.tab.document === snapshot.document
    if (step.control !== undefined && !sameDocument) return { met: false, detail: '网页已导航，旧控件编号不再适用' }
    if (generation !== inspector.generation) {
      const world = await inspector.mainWorld().catch(() => undefined)
      if (world) {
        layout = new FrameLayout(inspector, world)
        generation = inspector.generation
      }
    }
    const root = await layout.root().catch(() => undefined)
    const meta = root ? await layout.inspector.query(root.world, 'pageMeta').catch(() => undefined) : undefined
    const currentUrl = meta?.url ?? (guest.isDestroyed() ? '' : guest.getURL())
    const docChanged = target.tab.document !== baseline.document
    const urlChanged = currentUrl !== baseline.url

    const urlOk = step.urlIncludes === undefined || currentUrl.includes(step.urlIncludes)
    let stateOk = true
    let textOk = step.text === undefined
    let targetOk = true

    if (step.state === 'domcontentloaded') {
      const ready = meta?.readyState === 'interactive' || meta?.readyState === 'complete'
      stateOk = ready && (docChanged || urlChanged || !guest.isLoadingMainFrame())
    } else if (step.state === 'load') {
      stateOk = meta?.readyState === 'complete' && !guest.isLoadingMainFrame()
    } else if (step.state === 'changed') {
      if (step.control !== undefined && snapshot && sameDocument && root) {
        const page = await inspectPage(layout, target, check).catch(() => undefined)
        if (!page) stateOk = false
        else {
          try {
            const item = resolveControl(page.controls, snapshot, step.control, layout.inspector.id)
            const cur = { value: item.field?.value, checked: item.field?.checked, text: item.element.text, visible: true }
            stateOk = !baseline.control || cur.visible !== baseline.control.visible ||
              cur.value !== baseline.control.value || cur.checked !== baseline.control.checked || cur.text !== baseline.control.text
          } catch {
            stateOk = baseline.control?.visible !== false
          }
        }
      } else if (docChanged || urlChanged) {
        stateOk = true
      } else if (root) {
        const visible = await layout.inspector.query(root.world, 'visibleText', textSampleLimit, 0).catch(() => undefined)
        stateOk = (visible?.text ?? '') !== (baseline.text ?? '')
      } else {
        stateOk = false
      }
    } else if (step.state === 'visible' || step.state === 'hidden') {
      const page = await inspectPage(layout, target, check).catch(() => undefined)
      if (!page) {
        stateOk = false
      } else if (step.control !== undefined && snapshot && sameDocument) {
        let exists = false
        try { resolveControl(page.controls, snapshot, step.control, layout.inspector.id); exists = true } catch { exists = false }
        stateOk = step.state === 'visible' ? exists : !exists
      } else if (step.role !== undefined || step.name !== undefined) {
        const matched = describeMatches(page.controls, step.role, step.name).length > 0
        stateOk = step.state === 'visible' ? matched : !matched
      } else if (step.text !== undefined && root) {
        const visible = await layout.inspector.query(root.world, 'visibleText', textSampleLimit, 0).catch(() => undefined)
        const has = Boolean(visible?.text.includes(step.text))
        stateOk = step.state === 'visible' ? has : !has
        textOk = true
      } else {
        stateOk = false
      }
    }

    if (!textOk && root) {
      const visible = await layout.inspector.query(root.world, 'visibleText', textSampleLimit, 0).catch(() => undefined)
      textOk = Boolean(visible?.text.includes(step.text!))
    }

    if ((step.role !== undefined || step.name !== undefined) && step.state !== 'visible' && step.state !== 'hidden') {
      const page = await inspectPage(layout, target, check).catch(() => undefined)
      targetOk = Boolean(page && describeMatches(page.controls, step.role, step.name).length > 0)
    }

    if (urlOk && stateOk && textOk && targetOk) {
      return { met: true, detail: docChanged ? '文档已切换且条件满足' : '条件已满足' }
    }
    if (Date.now() >= stepDeadline) {
      return { met: false, detail: '等待超时' }
    }
    await delay(100, undefined, { signal })
  }
}

export interface BatchResult {
  progress: StepOutcome[]
  stoppedAt?: number
  reason?: string
  navigated: boolean
  windows?: Array<'tab' | 'popup'>
  openings?: ReturnType<ReturnType<typeof watchPageEffects>['read']>['openings']
  downloads?: ReturnType<ReturnType<typeof watchPageEffects>['read']>['downloads']
}

export async function runStepSequence(
  layout: FrameLayout,
  inspector: GuestInspector,
  target: Target,
  steps: BrowserStep[],
  snapshot: Observation | undefined,
  actionId: string,
  deadline: number,
  signal: AbortSignal,
  check: () => void,
  checkWaiting: () => void = check,
  markSecret?: (item: VisibleControl) => void
): Promise<BatchResult> {
  const progress: StepOutcome[] = steps.map((step, i) => ({ step: i + 1, op: step.op, status: '未执行' }))
  const guest = target.tab.guest!
  let effects: ReturnType<typeof watchPageEffects> | undefined
  const initialDoc = target.tab.document
  let navigated = false
  let pendingBaseline: WaitBaseline | undefined
  let activeIndex = 0

  const finish = (): BatchResult => {
    const seen = effects?.read()
    return {
      progress,
      navigated: navigated || target.tab.document !== initialDoc,
      ...(seen?.windows.length && { windows: seen.windows, openings: seen.openings }),
      ...(seen?.downloads.length && { downloads: seen.downloads })
    }
  }
  const stopWith = (index: number, status: StepStatus, reason: string): BatchResult => {
    progress[index].status = status
    progress[index].detail = reason
    return { ...finish(), stoppedAt: index + 1, reason }
  }

  try {
    for (let i = 0; i < steps.length; i++) {
      activeIndex = i
      const step = steps[i]
      if (step.op === 'wait') checkWaiting()
      else check()
      if (Date.now() >= deadline) return stopWith(i, '未执行', '序列总超时')
      const nextStep = steps.at(i + 1)
      const sameDoc = target.tab.document === initialDoc
      const previous = effects?.read()
      if (previous?.windows.length || previous?.downloads.length) return stopWith(i, '未执行', '已有新窗口或下载，停止后续步骤')

      if (step.op !== 'wait' && !sameDoc) {
        return stopWith(i, '未执行', '页面已切换到新文档，停止使用旧观察编号继续操作')
      }

      const page = step.op === 'wait'
        ? undefined
        : await inspectPage(layout, target, check)

      // 在触发动作前记录下一步 wait 的基线，确保同步 DOM 更新或快速跳转也不会漏检。
      if (nextStep?.op === 'wait' && step.op !== 'wait') {
        pendingBaseline = await captureBaseline(layout, target, snapshot, nextStep, page?.controls ?? [])
      }

      if (step.op === 'wait') {
        const baseline = pendingBaseline ?? { url: guest.getURL(), document: target.tab.document }
        pendingBaseline = undefined
        const waited = await runWaitStep(layout, target, snapshot, step, baseline, deadline, signal, checkWaiting)
        progress[i].status = waited.met ? '已核实' : '结果未知'
        if (waited.detail) progress[i].detail = waited.detail
        if (!waited.met) return stopWith(i, '结果未知', waited.detail ?? '等待超时')
        if (target.tab.document !== initialDoc) navigated = true
        continue
      }

      const activePage = page!
      const beforeDoc = target.tab.document
      const beforeUrl = guest.getURL()
      const lateEffect = effects?.read()
      if (lateEffect?.windows.length || lateEffect?.downloads.length) return stopWith(i, '未执行', '已有新窗口或下载，停止后续步骤')
      effects?.close()
      const currentEffects = effects = watchPageEffects(target.tab, guest, actionId, true)
      const markSent = () => {
        currentEffects.arm()
        progress[i].status = '已派发'
      }

      switch (step.op) {
        case 'fill':
        case 'select':
        case 'check': {
          if (!snapshot) return stopWith(i, '未执行', '缺少有效观察编号')
          const item = resolveControl(activePage.controls, snapshot, step.control, inspector.id)
          if (!supportsFormStep(item, step)) {
            const reason = item.field?.disabled || (step.op === 'fill' && item.field?.readOnly)
              ? '控件为只读或已禁用' : '控件不支持此输入'
            return stopWith(i, '未执行', reason)
          }
          if (step.op === 'fill' && step.secret === true) {
            markSecret?.(item)
            await inspector.query(item.space.world, 'markSecret', item.element.id).catch(() => {})
          }
          if (formStepSatisfied(item, step)) { progress[i].status = '已满足'; continue }
          const { world } = item.space
          const id = item.element.id
          if (!outlines(item.space, [item.element.box], item.element.clips).length) {
            await layout.reveal(item.space, id)
          }
          if (!await inspector.query(world, 'focusControl', id, step.op === 'fill'))
            return stopWith(i, '未执行', '目标控件无法聚焦')
          if (!await inspector.query(world, 'isFocused', id))
            return stopWith(i, '未执行', '目标控件未持有焦点，已停止')
          check()
          try {
            if (step.op !== 'check') markSent()
            if (step.op === 'fill') {
              if (item.field?.type === 'date') {
                if (!await inspector.query(world, 'setDate', id, step.value))
                  return stopWith(i, '结果未知', '日期格式或范围不符合网页要求')
              } else if (world.session) {
                await inspector.input(world, 'Input.insertText', { text: step.value })
              } else {
                inspector.markInput()
                await guest.insertText(step.value)
              }
            } else if (step.op === 'select') {
              if (!await inspector.query(world, 'setOption', id, step.value))
                return stopWith(i, '结果未知', '下拉选项已变化')
            } else {
              await dispatchClick(layout, activePage.root, { control: item }, {}, check, markSent)
            }
          } catch (error) {
            return stopWith(i, progress[i].status === '已派发' ? '结果未知' : '未执行', error instanceof ControlError ? error.message : '输入响应中断')
          }
          const actual = await inspector.query(world, 'field', id).catch(() => null)
          if (actual && (step.op === 'check' ? actual.checked === step.checked
            : step.op === 'select' ? actual.value === step.value || actual.selectedValue === step.value
              : actual.value === step.value)) {
            progress[i].status = '已核实'
          } else {
            progress[i].detail = actual ? '当前值与输入值不同（可能被页面改写或联动）' : '控件已随页面变化'
          }
          break
        }
        case 'click': {
          let controlItem: VisibleControl | undefined
          if (step.control !== undefined) {
            if (!snapshot) return stopWith(i, '未执行', '缺少有效观察编号')
            controlItem = resolveControl(activePage.controls, snapshot, step.control, inspector.id)
          }
          await dispatchClick(
            layout,
            activePage.root,
            controlItem ? { control: controlItem } : { point: { x: step.x!, y: step.y! } },
            { button: step.button, doubleClick: step.doubleClick, modifiers: step.modifiers },
            check,
            markSent
          )
          break
        }
        case 'hover': {
          let controlItem: VisibleControl | undefined
          if (step.control !== undefined) {
            if (!snapshot) return stopWith(i, '未执行', '缺少有效观察编号')
            controlItem = resolveControl(activePage.controls, snapshot, step.control, inspector.id)
          }
          progress[i].status = '已派发'
          await dispatchHover(layout, activePage.root, controlItem ? { control: controlItem } : { point: { x: step.x!, y: step.y! } }, check)
          progress[i].status = '已核实'
          break
        }
        case 'drag': {
          const resolveEnd = (index: number | undefined, pt: { x: number; y: number } | undefined) => {
            if (index !== undefined) {
              if (!snapshot) throw new ControlError('缺少有效观察编号')
              return { control: resolveControl(activePage.controls, snapshot, index, inspector.id) }
            }
            return { point: pt! }
          }
          progress[i].status = '已派发'
          await dispatchDrag(layout, activePage.root, resolveEnd(step.fromControl, step.from), resolveEnd(step.toControl, step.to), step.steps ?? 8, step.modifiers, check)
          progress[i].status = '已核实'
          break
        }
        case 'press': {
          let world = activePage.root.world
          if (step.control !== undefined) {
            if (!snapshot) return stopWith(i, '未执行', '缺少有效观察编号')
            const item = resolveControl(activePage.controls, snapshot, step.control, inspector.id)
            if (!outlines(item.space, [item.element.box], item.element.clips).length) {
              await layout.reveal(item.space, item.element.id)
            }
            if (!await inspector.query(item.space.world, 'focusControl', item.element.id, false))
              return stopWith(i, '未执行', '目标控件无法聚焦')
            if (!await inspector.query(item.space.world, 'isFocused', item.element.id))
              return stopWith(i, '未执行', '目标控件未持有焦点，已停止')
            world = item.space.world
          } else {
            world = await resolveFocusedWorld(layout, activePage.root)
          }
          await dispatchKeyPress(inspector, guest, world, step.key, step.modifiers, check, markSent)
          break
        }
        case 'scroll': {
          const dx = step.deltaX ?? 0
          const dy = step.deltaY ?? step.delta ?? 0
          progress[i].status = '已派发'
          if (step.control !== undefined) {
            if (!snapshot) return stopWith(i, '未执行', '缺少有效观察编号')
            const item = resolveControl(activePage.controls, snapshot, step.control, inspector.id)
            await inspector.query(item.space.world, 'scrollContainer', item.element.id, dx, dy)
          } else {
            const point = step.x !== undefined && step.y !== undefined
              ? { x: step.x, y: step.y }
              : { x: activePage.root.view.width / 2, y: activePage.root.view.height / 2 }
            await layout.scroll(activePage.root, point, dx, dy)
          }
          progress[i].status = '已核实'
          break
        }
      }

      // 浏览器事件先到就直接结束等待。输入 API 的返回只确认派发。
      if ((step.op === 'click' || step.op === 'press') && target.tab.document === beforeDoc && !guest.isDestroyed() && guest.getURL() === beforeUrl)
        await currentEffects.wait(signal)
      const seen = currentEffects.read()
      if (seen.windows.length || seen.downloads.length) {
        if (i < steps.length - 1) return stopWith(i, progress[i].status, '已触发新窗口或下载，停止后续步骤')
      }
      if (target.tab.document !== beforeDoc || !guest.isDestroyed() && guest.getURL() !== beforeUrl) {
        navigated = true
        if (target.tab.document !== beforeDoc && nextStep && nextStep.op !== 'wait') {
          return stopWith(i, progress[i].status, '已触发页面导航，停止使用旧观察继续写入')
        }
      }
    }

    return finish()
  } catch (error) {
    const reason = error instanceof ControlError ? error.message : '操作已中断'
    return stopWith(activeIndex, progress[activeIndex].status === '已派发' ? '结果未知' : '未执行', reason)
  } finally {
    effects?.close()
  }
}
