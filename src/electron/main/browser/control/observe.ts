/** 可见区域的固定查询。重定位和可见命中共享 P3，临时节点只在当前连接内使用。 */
import { FrameLayout, type FrameSpace, outlines } from '../inspection/frames'
import { bounds } from '../inspection/geometry'
import { ReferenceIdentity, publicText } from '../inspection/identity'
import { ReferenceLocator } from '../inspection/locator'
import type { ElementDetails, FieldState } from '../inspection/document.mjs'
import { captureReferencePicture } from '../inspection/picture'
import type { BrowserCommand, BrowserReply } from '../../../../protocol'
import { ControlError, token, type Target } from './targets'

export interface Observation { id: string; page: string; document: number; identity: string; offset: number; nextCursor?: string; controls: Array<{ identity: string; label: string; before: string; frameSite: string }> }
export interface VisibleControl { space: FrameSpace; element: ElementDetails; identity: string; identifiable: boolean; frameSite: string; field: FieldState | null; before: string }
export function safeLabel(text: string, max = 100) {
  return publicText(text, 512).replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|tmp)\/)\S+|(?:[?&]\w+=|Bearer\s+)\S+/gi, '[已隐藏]')
    .replace(/(?:密码|验证码|口令|token|password|secret|授权码)\s*[:：=]?\s*\S+/gi, '[已隐藏]').slice(0, max)
}

export function compareStyle(actual: string, expected: string) {
  const normalize = (v: string) => {
    const value = v.trim().toLowerCase()
    if (/^#(?:[a-f\d]{3}|[a-f\d]{6})$/.test(value)) {
      const hex = value.length === 4 ? value.slice(1).split('').map(c => c + c).join('') : value.slice(1)
      return 'rgb(' + [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',') + ')'
    }
    return value.replace(/,\s*/g, ',')
  }
  return normalize(actual) === normalize(expected)
}

export async function inspectPage(layout: FrameLayout, target: Target, check: () => void, reveal = false) {
  const identity = new ReferenceIdentity(target.tab.state.referenceView!)
  const root = await layout.root()
  const page = await identity.page(layout, root)
  const controls: VisibleControl[] = []
  const cache = new Map<FrameSpace['world'], Promise<string | null>>()
  const add = async (space: FrameSpace, element: ElementDetails) => {
    const content = await identity.content(layout, space, cache)
    // 空白页仍可报告结构。没有足够的正文证据时，执行器只允许只读。
    const frame = await layout.inspector.query(space.world, 'address')
    const key = identity.digest(page, await identity.path(layout, space), content, identity.element(element), space.world.id, frame)
    const field = await layout.inspector.query(space.world, 'field', element.id)
    const before = identity.digest(field && [field.type, field.value, field.checked, field.options, field.href, field.accept, field.files])
    const parsedFrame = new URL(frame.url)
    const frameSite = /^https?:$/u.test(parsedFrame.protocol) ? parsedFrame.origin : target.site
    controls.push({ element, space, identity: key, frameSite, field, before, identifiable: content !== undefined })
  }
  if (target.source) {
    const locator = new ReferenceLocator(layout, identity, check)
    const found = await locator.resolve(target.source, reveal)
    if (!found.target) throw new ControlError('reason' in found.result ? found.result.reason : '原记录已变化或存在同名目标，请用户重新点选')
    await add(found.target.space, found.target.element)
  } else {
    const queue = [root]
    for (const space of queue) {
      check()
      const list = await layout.inspector.query(space.world, 'controls')
      if (!list.complete) throw new ControlError('网页过大，请引用目标缩小范围')
      for (const element of list.elements) {
        const paths = outlines(space, [element.box], element.clips)
        if (paths.length && await layout.visibleHit(root, space, element, paths)) await add(space, element)
      }
      const frames = await layout.inspector.query(space.world, 'frames')
      if (!frames) throw new ControlError('未完成框架查找')
      for (const frame of frames) {
        if (!outlines(space, [frame.box]).length) continue
        if (queue.length >= 24) throw new ControlError('子框架过多，请引用具体目标')
        const child = await layout.child(space, frame.id)
        if (!child) throw new ControlError('子框架尚未就绪')
        if (child.visible.length) queue.push(child)
      }
    }
  }
  check()
  return { root, controls, identity: identity.digest(page, controls.map(item => item.identity)) }
}

export function verifyObservation(previous: Observation | undefined, target: Target, id: string, current: string) {
  if (!previous || previous.id !== id || previous.page !== target.page || previous.document !== target.tab.document || previous.identity !== current)
    throw new ControlError('页面或目标已变化，请重新观察')
  return previous
}

export async function observe(layout: FrameLayout, target: Target, command: BrowserCommand, previous: Observation | undefined,
  check: () => void, save: (observation: Observation) => void): Promise<BrowserReply> {
  const { controls, root, identity } = await inspectPage(layout, target, check, command.kind === 'act' && command.action === 'reveal')
  if (command.kind === 'verify') {
    const old = verifyObservation(previous, target, command.observation, identity)
    const key = old.controls.at(command.control - 1)?.identity
    const matches = controls.filter(c => c.identity === key)
    const item = matches.at(0)
    if (!item || matches.length !== 1) throw new ControlError('控件已变化或不唯一，请重新观察')
    const property = command.property.replace(/[A-Z]/g, c => '-' + c.toLowerCase())
    if (property === 'value' || property === 'checked') {
      const field = item.field
      if (!field || ['button', 'link', 'download', 'file'].includes(field.type) ||
          (property === 'checked') !== ['checkbox', 'radio'].includes(field.type))
        throw new ControlError('此字段没有可核对的公开状态')
      const match = (property === 'checked' ? String(field.checked) : field.value) === command.expected
      return { state: match ? 'done' : 'conflict', data: JSON.stringify({ match, property, checkedAt: Date.now() }) }
    }
    if (!Object.hasOwn(item.element.styles, property)) throw new ControlError('此控件没有可核对的样式属性')
    const actual = item.element.styles[property]
    const match = compareStyle(actual, command.expected)
    return { state: match ? 'done' : 'conflict', data: JSON.stringify({ match, property, actual: safeLabel(actual), checkedAt: Date.now() }) }
  }
  let offset = 0
  if (command.kind === 'observe' && command.cursor !== undefined) {
    if (previous?.nextCursor !== command.cursor || previous.page !== target.page ||
        previous.document !== target.tab.document || previous.identity !== identity)
      throw new ControlError('观察分页已失效，请重新读取第一页')
    offset = previous.offset + previous.controls.length
  }
  const id = token()
  const items: Array<{ control: number; role: string; label: string; nearby: string }> = []
  let image: string | undefined
  let pictureStatus: string | undefined
  for (const { element, field } of controls.slice(offset, offset + 80)) {
    const entry = { control: items.length + 1, role: element.role, label: safeLabel(element.name), nearby: safeLabel(element.nearby),
      ...(field && { type: field.type, accept: field.accept && safeLabel(field.accept, 128), files: field.files, options: field.options?.slice(0, 30).map(o => safeLabel(o, 48)) }),
      ...(target.source && { box: element.box, styles: Object.fromEntries(Object.entries(element.styles).map(([k, v]) => [k, safeLabel(v)])) }) }
    if (Buffer.byteLength(JSON.stringify([...items, entry])) > 15000) break
    items.push(entry)
  }
  if (command.kind === 'observe' && command.picture) {
    const item = controls.at(0)
    if (target.source && item) {
      const crop = outlines(item.space, [item.element.box], item.element.clips)
      const box = bounds(crop.flat())
      const masks = await layout.masks(root, box)
      check()
      const png = await captureReferencePicture(target.tab.guest!, root, crop, masks, layout.inspector.signal)
      const next = await inspectPage(layout, target, check)
      if (next.identity !== identity || JSON.stringify([root.view, item.element.box, masks]) !==
          JSON.stringify([next.root.view, next.controls[0].element.box, await layout.masks(next.root, box)]))
        throw new ControlError('截图期间画面发生变化，未发送图片')
      if (png.length <= 2 * 1024 * 1024) image = png
      else pictureStatus = '裁图过大'
    } else pictureStatus = '请先引用具体区域'
  }
  check()
  const nextCursor = controls.length > offset + items.length && items.length > 0 ? token() : undefined
  save({ id, page: target.page, document: target.tab.document, identity, offset, nextCursor, controls: controls.slice(offset, offset + items.length).map(c =>
    ({ identity: c.identity, label: safeLabel(c.element.name, 60), before: c.before, frameSite: c.frameSite })) })
  return { state: 'done', data: JSON.stringify({ page: target.page, observation: id, items, nextCursor, truncated: nextCursor !== undefined, pictureStatus,
      ...(command.kind === 'observe' && command.diagnostics && {
        diagnostics: target.tab.controlDiagnostics?.filter(entry => entry.document === target.tab.document && Date.now() - entry.at < 60000)
          .map(({ type, line }) => ({ type, line })) ?? []
      }) }), image }
}
