/** 可见区域的观察、唯一控件重定位与诚实的正文脱敏/截断。 */
import { FrameLayout, type FrameSpace, outlines } from '../inspection/frames'
import { bounds } from '../inspection/geometry'
import { ReferenceIdentity, publicText } from '../inspection/identity'
import { ReferenceLocator } from '../inspection/locator'
import type { ElementDetails, FieldState } from '../inspection/document.mjs'
import { captureMaskedFullPagePng, captureReferencePicture } from '../inspection/picture'
import type { BrowserCommand, BrowserPresentation, BrowserReply, BrowserReturnObservation } from '../../../../protocol'
import { stripUrlCredentials } from '../../../../shared/browser'
import type { BrowserTabRuntime } from '../runtime'
import { isSecretField } from '../state'
import { ControlError, token, type Target } from './targets'

export interface ControlAnchor {
  framePath: string[]
  tag: string
  role: string
  name: string
  context: string
  key: string
  formKey?: string
  domPath?: string
  rowKey: string
  fieldType?: string
  href?: string
}

export interface ObservationControl {
  nodeId: number
  worldId: string
  inspectorId: string
  anchor: ControlAnchor
  identity: string
  label: string
  before: string
  frameSite: string
}

export interface Observation {
  id: string
  page: string
  scope: string
  lease: string
  document: number
  identity: string
  offset: number
  nextCursor?: string
  controls: ObservationControl[]
}

export interface VisibleControl {
  space: FrameSpace
  element: ElementDetails
  anchor: ControlAnchor
  identity: string
  identifiable: boolean
  frameSite: string
  field: FieldState | null
  before: string
}

const REPLY_BYTE_BUDGET = 30 * 1024

/** 正文与标签共用同一套凭据脱敏规则，但不隐式截断到 512 字符。 */
export function sanitizeText(text: string, max: number): string {
  return publicText(text, max)
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|tmp)\/)\S+/gi, '[已隐藏]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/([?&](?:token|secret|password|apikey|api_key|sig|signature|auth|session|cookie)=)[^&\s#]+/gi, '$1[已隐藏]')
    .replace(/((?:密码|验证码|口令|密钥|token|password|secret|apikey)\s*[:：=]\s*)\S+/gi, '$1[已隐藏]')
    .slice(0, max)
}

export function safeLabel(text: string, max = 100): string {
  return sanitizeText(text, max)
}

export function observationScope(target: Target): string {
  const lease = target.tab.state.lease
  return target.source ? `${lease}:ref:${target.page}` : `${lease}:${target.tab.document}`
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
  let truncated = false
  const add = async (space: FrameSpace, element: ElementDetails) => {
    const content = await identity.content(layout, space, cache)
    const frame = await layout.inspector.query(space.world, 'address')
    const fPath = await identity.path(layout, space)
    const field = await layout.inspector.query(space.world, 'field', element.id)
    const anchor: ControlAnchor = {
      framePath: fPath,
      tag: element.tag,
      role: element.role,
      name: element.name,
      context: element.context,
      key: element.key,
      ...(element.formKey && { formKey: element.formKey }),
      ...(element.domPath && { domPath: element.domPath }),
      rowKey: element.rowKey ?? '',
      ...(field?.type && { fieldType: field.type }),
      ...(field?.href && { href: field.href })
    }
    // 语义身份只依赖所属框架、标签、角色、属性和上下文，不混入整页正文或用户正在输入的值。
    const key = identity.digest(fPath, anchor.tag, anchor.role, anchor.name, anchor.context, anchor.key, anchor.formKey ?? '', anchor.rowKey, anchor.fieldType ?? '')
    const before = identity.digest(field && [field.type, field.value, field.checked, field.disabled, field.readOnly, field.options, field.href, field.accept, field.files])
    const parsedFrame = new URL(frame.url)
    const frameSite = /^https?:$/u.test(parsedFrame.protocol) ? parsedFrame.origin : target.site
    controls.push({ element, space, anchor, identity: key, frameSite, field, before, identifiable: content !== undefined })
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
      if (list.truncated || !list.complete) truncated = true
      for (const element of list.elements) {
        if (element.box.width > 0 && element.box.height > 0) await add(space, element)
      }
      const frames = await layout.inspector.query(space.world, 'frames')
      if (!frames) { truncated = true; continue }
      for (const frame of frames) {
        if (!outlines(space, [frame.box]).length) continue
        if (queue.length >= 24) { truncated = true; break }
        const child = await layout.child(space, frame.id).catch(() => undefined)
        if (!child) continue
        if (child.visible.length) queue.push(child)
      }
    }
  }
  check()
  const secretFields = target.tab.secretFields
  if (secretFields !== undefined && secretFields.document === target.tab.document && secretFields.identities.size > 0) {
    // 每次检查器都会重建隔离世界 WeakSet；按主进程记录重新关联当前文档内已标记控件。
    for (const item of controls) {
      if (isSecretField(target.tab, item.identity)) {
        await layout.inspector.query(item.space.world, 'markSecret', item.element.id).catch(() => {})
      }
    }
  }
  return { root, controls, truncated, identity: identity.digest(page, controls.map(item => item.identity)) }
}

export function verifyObservation(previous: Observation | undefined, target: Target, id: string, current: string) {
  if (!previous || previous.id !== id || previous.lease !== target.tab.state.lease ||
      previous.document !== target.tab.document || previous.scope !== observationScope(target) ||
      previous.identity !== current) {
    throw new ControlError('页面或目标已变化，请重新观察')
  }
  return previous
}

/** 按页面实例、作用域与文档核对观察有效期，允许同文档局部动态重绘后继续重定位。 */
export function verifyObservationHandle(previous: Observation | undefined, target: Target, id: string) {
  if (!previous || previous.id !== id || previous.lease !== target.tab.state.lease ||
      previous.document !== target.tab.document || previous.scope !== observationScope(target)) {
    throw new ControlError('观察编号已失效或页面已导航，请重新调用 browser_observe')
  }
  return previous
}

const sameFrame = (a: string[], b: string[]) => a.length === b.length && a.every((part, i) => part === b[i])

function uniqueMatch(candidates: VisibleControl[]): VisibleControl | 'ambiguous' | undefined {
  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) return 'ambiguous'
  return undefined
}

/** 唯一目标解析：严禁回退旧数组下标或默认首个匹配。 */
export function resolveControl(
  controls: VisibleControl[],
  snapshot: Observation,
  index: number,
  inspectorId: string
): VisibleControl {
  const prior = snapshot.controls.at(index - 1)
  if (!prior) throw new ControlError(`无效的控件编号：${index}`)
  const targetAnchor = prior.anchor

  // 1) 同一次检查器连接内，先核对原 DOM 节点 ID 与语义一致（覆盖连续批内操作）。
  if (prior.inspectorId === inspectorId) {
    const exactNode = controls.find(c =>
      c.element.id === prior.nodeId &&
      c.space.world.id === prior.worldId &&
      sameFrame(c.anchor.framePath, targetAnchor.framePath) &&
      c.anchor.tag === targetAnchor.tag &&
      c.anchor.role === targetAnchor.role &&
      c.anchor.fieldType === targetAnchor.fieldType
    )
    if (exactNode) return exactNode
  }

  // 2) 跨连接或节点重建：按所属框架、标签、角色和类型收窄候选集合。
  const scoped = controls.filter(c =>
    sameFrame(c.anchor.framePath, targetAnchor.framePath) &&
    c.anchor.tag === targetAnchor.tag &&
    c.anchor.role === targetAnchor.role &&
    c.anchor.fieldType === targetAnchor.fieldType
  )
  const checks: Array<() => VisibleControl | 'ambiguous' | undefined> = []
  if (targetAnchor.key) {
    if (targetAnchor.formKey) {
      checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.key === targetAnchor.key && c.anchor.formKey === targetAnchor.formKey && c.anchor.context === targetAnchor.context)))
      checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.key === targetAnchor.key && c.anchor.formKey === targetAnchor.formKey)))
    }
    checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.key === targetAnchor.key && c.anchor.context === targetAnchor.context && (!targetAnchor.rowKey || c.anchor.rowKey === targetAnchor.rowKey))))
    checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.key === targetAnchor.key && c.anchor.context === targetAnchor.context)))
    checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.key === targetAnchor.key && (!targetAnchor.rowKey || c.anchor.rowKey === targetAnchor.rowKey))))
    checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.key === targetAnchor.key)))
  }
  if (targetAnchor.name) {
    if (targetAnchor.formKey) {
      checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.name === targetAnchor.name && c.anchor.formKey === targetAnchor.formKey && c.anchor.context === targetAnchor.context)))
      checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.name === targetAnchor.name && c.anchor.formKey === targetAnchor.formKey)))
    }
    checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.name === targetAnchor.name && c.anchor.context === targetAnchor.context && c.anchor.rowKey === targetAnchor.rowKey)))
    if (targetAnchor.href) {
      checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.name === targetAnchor.name && c.anchor.href === targetAnchor.href)))
    }
    checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.name === targetAnchor.name)))
  }
  if (targetAnchor.domPath) {
    checks.push(() => uniqueMatch(scoped.filter(c => c.anchor.domPath === targetAnchor.domPath && c.anchor.name === targetAnchor.name && c.anchor.key === targetAnchor.key)))
  }
  let sawAmbiguous = false
  for (const check of checks) {
    const matched = check()
    if (matched === 'ambiguous') {
      sawAmbiguous = true
      continue
    }
    if (matched) return matched
  }
  if (sawAmbiguous) {
    throw new ControlError(`控件 ${index}（${prior.label || targetAnchor.role}）存在多个候选匹配，已停止以避免误操作，请重新观察后确认`)
  }
  throw new ControlError(`控件 ${index}（${prior.label || targetAnchor.role}）已消失或发生变化，无法唯一确认，请重新观察`)
}

export function describeMatches(controls: VisibleControl[], role?: string, name?: string): VisibleControl[] {
  const normalizedRole = role?.toLowerCase()
  const normalizedName = name?.trim().toLowerCase()
  return controls.filter(c => {
    if (normalizedRole && c.anchor.role.toLowerCase() !== normalizedRole) return false
    if (normalizedName && !c.anchor.name.toLowerCase().includes(normalizedName)) return false
    return true
  })
}

export function toObservationControl(c: VisibleControl, inspectorId: string): ObservationControl {
  return {
    nodeId: c.element.id,
    worldId: c.space.world.id,
    inspectorId,
    anchor: c.anchor,
    identity: c.identity,
    label: safeLabel(c.element.name, 60),
    before: c.before,
    frameSite: c.frameSite
  }
}

export async function buildObservationData(
  layout: FrameLayout,
  runtime: BrowserTabRuntime,
  target: Target,
  inspectorId: string,
  options: {
    mode: Exclude<BrowserReturnObservation, 'none'>
    offset?: number
    textOffset?: number
    diagnostics?: boolean
    aria?: boolean
    extra?: Record<string, unknown>
    presentation?: () => Promise<BrowserPresentation>
    displaying?: boolean
    inspected?: Awaited<ReturnType<typeof inspectPage>>
  },
  check: () => void,
  save: (observation: Observation) => void
): Promise<{ data: string; observation: Observation; presentation?: BrowserPresentation }> {
  const inspected = options.inspected ?? await inspectPage(layout, target, check)
  const { controls, root, truncated: pageTruncated, identity } = inspected
  const offset = options.offset ?? 0
  const maxItems = options.mode === 'summary' ? 80 : 120
  const itemsBudget = options.mode === 'summary' ? 16000 : 22000
  const textLimit = options.mode === 'summary' ? 2200 : 6000
  const id = token()
  const items: Array<Record<string, unknown>> = []
  for (const { element, field, identity: controlIdentity } of controls.slice(offset, offset + maxItems)) {
    const secret = field !== null && (field.sensitive === true || isSecretField(target.tab, controlIdentity))
    const optionSlice: string[] = []
    if (field?.options) {
      let optBytes = 0
      for (const raw of field.options.slice(0, 150)) {
        const label = safeLabel(raw, 48)
        const nextBytes = Buffer.byteLength(label) + 4
        if (optionSlice.length >= 30 && optBytes + nextBytes > 3000) break
        optionSlice.push(label)
        optBytes += nextBytes
      }
    }
    const entry: Record<string, unknown> = {
      control: items.length + 1,
      ref: `r${id}-${items.length + 1}`,
      role: element.role,
      label: safeLabel(element.name),
      ...(element.nearby && { nearby: safeLabel(element.nearby, options.mode === 'summary' ? 80 : 100) }),
      ...(field && {
        type: field.type,
        ...(field.disabled && { disabled: true }),
        ...(field.readOnly && { readOnly: true }),
        ...(field.value && !['link', 'download', 'button', 'file', 'password'].includes(field.type) && !secret && { value: sanitizeText(field.value, 120) }),
        ...((field.type === 'password' || secret) && field.value.length > 0 && { hasValue: true }),
        ...(['checkbox', 'radio'].includes(field.type) && { checked: field.checked }),
        ...(field.accept && { accept: safeLabel(field.accept, 128) }),
        ...(field.files !== undefined && field.type === 'file' && { files: field.files }),
        ...(field.linkTarget && { linkTarget: field.linkTarget }),
        ...(field.type === 'link' && field.href && runtime.controlUrl(field.href) && {
          followable: true, destinationSite: new URL(field.href).origin
        }),
        ...(field.options && { options: optionSlice }),
        ...(field.optionCount !== undefined && field.optionCount > optionSlice.length && { optionCount: field.optionCount })
      }),
      ...(target.source && { box: element.box, styles: Object.fromEntries(Object.entries(element.styles).map(([k, v]) => [k, safeLabel(v)])) })
    }
    if (Buffer.byteLength(JSON.stringify([...items, entry])) > itemsBudget) break
    items.push(entry)
  }

  let ariaError: string | undefined
  let ariaResult: Awaited<ReturnType<typeof layout.inspector.ariaSnapshot>> | undefined
  if (options.aria && offset === 0 && !target.source) {
    try {
      const secretFields = target.tab.secretFields
      if (secretFields !== undefined && secretFields.document === target.tab.document && secretFields.identities.size > 0) {
        for (const item of controls) {
          if (item.space.world.id === root.world.id && isSecretField(target.tab, item.identity)) {
            await layout.inspector.markPlaywrightSecret(item.space.world, item.element.id).catch(() => {})
          }
        }
      }
      ariaResult = await layout.inspector.ariaSnapshot(root.world, 200)
    } catch (err) {
      ariaError = err instanceof Error ? err.message : String(err)
    }
  }
  const ariaYaml = ariaResult?.yaml
    ? ariaResult.yaml
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '')
      .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
      .replace(/([?&](?:token|secret|password|apikey|api_key|sig|signature|auth|session|cookie)=)[^&\s#]+/gi, '$1[已隐藏]')
      .slice(0, 12000)
    : undefined
  const ariaTruncated = Boolean(ariaResult && ariaYaml !== undefined && ariaYaml.length < ariaResult.yaml.length)

  const pageMeta = await layout.inspector.query(root.world, 'pageMeta').catch(() => undefined)
  const textOffset = options.textOffset ?? 0
  const textResult = offset === 0 && !target.source
    ? await layout.inspector.query(root.world, 'visibleText', textLimit, textOffset).catch(() => undefined)
    : undefined
  const sanitizedText = textResult?.text ? sanitizeText(textResult.text, textLimit) : ''
  const textWasTruncated = Boolean(textResult && (textResult.truncated || sanitizedText.length < textResult.text.length))
  const nextTextOffset = textWasTruncated && textResult
    ? textResult.nextOffset ?? (textOffset + sanitizedText.length)
    : undefined

  const nextCursor = controls.length > offset + items.length && items.length > 0 ? token() : undefined
  const saved: Observation = {
    id,
    page: target.page,
    scope: observationScope(target),
    lease: target.tab.state.lease,
    document: target.tab.document,
    identity,
    offset,
    nextCursor,
    controls: controls.slice(offset, offset + items.length).map(c => toObservationControl(c, inspectorId))
  }
  const presentation = await options.presentation?.()
  check()
  save(saved)

  const dialog = runtime.activePrompt(target.tab)
  const timeline = target.tab.controlTimeline?.filter(entry => entry.document === target.tab.document).slice(-8)
  const rawDiagnostics = options.diagnostics
    ? (target.tab.controlDiagnostics?.filter(entry => entry.document === target.tab.document && Date.now() - entry.at < 120000) ?? [])
    : []
  const diagnosticsList = rawDiagnostics.map(({ type, level, message, line, url, status, method, durationMs, redirected, resourceType }) => ({
    type, level, message, line, url, status, method,
    ...(durationMs !== undefined && { durationMs }),
    ...(redirected !== undefined && { redirected }),
    ...(resourceType !== undefined && { resourceType })
  }))
  const payload: Record<string, unknown> = {
    ...(options.extra ?? {}),
    page: target.page,
    observation: id,
    ...(presentation && { presentation }),
    ...(options.displaying && { displayed: presentation?.state === 'visible' }),
    ...(pageMeta && {
      url: stripUrlCredentials(pageMeta.url),
      title: safeLabel(pageMeta.title, 120),
      readyState: pageMeta.readyState,
      viewport: {
        width: Math.round(root.view.width),
        height: Math.round(root.view.height),
        scrollX: Math.round(pageMeta.scrollX),
        scrollY: Math.round(pageMeta.scrollY),
        scrollWidth: Math.round(pageMeta.scrollWidth),
        scrollHeight: Math.round(pageMeta.scrollHeight)
      }
    }),
    ...(sanitizedText && {
      visibleText: sanitizedText,
      textOffset,
      textTruncated: textWasTruncated,
      ...(textResult && { textTotalLength: textResult.totalLength }),
      ...(nextTextOffset !== undefined && { nextTextOffset })
    }),
    ...(ariaYaml && {
      ariaSnapshot: ariaYaml,
      ariaTruncated,
      ...(ariaResult?.iframeRefs.length && { ariaIframeRefs: ariaResult.iframeRefs })
    }),
    ...(ariaError && { ariaError }),
    ...(dialog && { dialog }),
    items,
    nextCursor,
    truncated: nextCursor !== undefined || pageTruncated,
    ...(timeline?.length && options.mode === 'full' && { timeline }),
    ...(options.diagnostics && {
      diagnostics: diagnosticsList,
      diagnosticsTotal: diagnosticsList.length
    })
  }

  // 总字节严格不超过协议上限，超额时优先裁剪正文与非核心列表项，绝不截断序列化后的 JSON。
  let json = JSON.stringify(payload)
  if (Buffer.byteLength(json) > REPLY_BYTE_BUDGET && Array.isArray(payload.diagnostics) && payload.diagnostics.length > 32) {
    while (Buffer.byteLength(json) > REPLY_BYTE_BUDGET && diagnosticsList.length > 32) {
      diagnosticsList.shift()
      payload.diagnosticsTruncated = true
      json = JSON.stringify(payload)
    }
  }
  if (Buffer.byteLength(json) > REPLY_BYTE_BUDGET && typeof payload.ariaSnapshot === 'string') {
    const allowed = Math.max(200, payload.ariaSnapshot.length - (Buffer.byteLength(json) - REPLY_BYTE_BUDGET) - 200)
    payload.ariaSnapshot = payload.ariaSnapshot.slice(0, allowed)
    payload.ariaTruncated = true
    json = JSON.stringify(payload)
  }
  if (Buffer.byteLength(json) > REPLY_BYTE_BUDGET && typeof payload.visibleText === 'string') {
    const allowed = Math.max(200, payload.visibleText.length - (Buffer.byteLength(json) - REPLY_BYTE_BUDGET) - 200)
    payload.visibleText = payload.visibleText.slice(0, allowed)
    payload.textTruncated = true
    payload.nextTextOffset = textOffset + allowed
    json = JSON.stringify(payload)
  }
  while (Buffer.byteLength(json) > REPLY_BYTE_BUDGET && items.length > 0) {
    items.pop()
    saved.controls.pop()
    payload.truncated = true
    json = JSON.stringify(payload)
  }
  if (saved.controls.length < controls.length - offset) {
    saved.nextCursor ??= token()
    payload.nextCursor = saved.nextCursor
    payload.truncated = true
    json = JSON.stringify(payload)
  }
  return { data: json, observation: saved, presentation }
}

export async function observe(
  layout: FrameLayout,
  runtime: BrowserTabRuntime,
  target: Target,
  command: BrowserCommand,
  previous: Observation | undefined,
  inspectorId: string,
  check: () => void,
  save: (observation: Observation) => void,
  presentation?: () => Promise<BrowserPresentation>
): Promise<BrowserReply> {
  const inspected = await inspectPage(layout, target, check, command.kind === 'act' && command.action === 'reveal')
  const { controls, root, identity } = inspected
  if (command.kind === 'verify') {
    const old = verifyObservationScope(previous, target, command.observation)
    const item = resolveControl(controls, old, command.control, inspectorId)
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
    if (previous?.nextCursor !== command.cursor || previous.lease !== target.tab.state.lease ||
        previous.document !== target.tab.document || previous.scope !== observationScope(target) ||
        previous.identity !== identity) {
      throw new ControlError('观察分页已失效，请重新读取第一页')
    }
    offset = previous.offset + previous.controls.length
  }

  let image: string | undefined
  let pictureStatus: string | undefined
  let savedPicturePath: string | undefined
  const wantPicture = command.kind === 'observe' && (command.picture || command.savePicture)
  if (wantPicture) {
    try {
      if (target.source && controls[0]) {
        const item = controls[0]
        const crop = outlines(item.space, [item.element.box], item.element.clips)
        const box = bounds(crop.flat())
        const masks = await layout.masks(root, box)
        check()
        const pngBase64 = await captureReferencePicture(target.tab.guest!, root, crop, masks, layout.inspector.signal)
        if (command.savePicture) {
          const saved = await runtime.saveScreenshotPng(target.tab.owner, target.tab.state.lease, Buffer.from(pngBase64, 'base64'))
          savedPicturePath = saved.path
        }
        if (command.picture && pngBase64.length <= 2 * 1024 * 1024) image = pngBase64
        else if (command.picture) pictureStatus = '裁图过大'
      } else {
        const masks = await layout.masks(root, { x: 0, y: 0, width: root.view.surfaceWidth, height: root.view.surfaceHeight })
        check()
        const captured = await captureMaskedFullPagePng(target.tab.guest!, root, masks, layout.inspector.signal)
        if (command.savePicture) {
          const saved = await runtime.saveScreenshotPng(target.tab.owner, target.tab.state.lease, captured.png)
          savedPicturePath = saved.path
        }
        if (command.picture) image = captured.base64
      }
    } catch (error) {
      pictureStatus = error instanceof Error ? error.message : '截图失败'
    }
  }
  check()
  const { data } = await buildObservationData(layout, runtime, target, inspectorId, {
    mode: 'full',
    offset,
    textOffset: command.kind === 'observe' ? command.textOffset : undefined,
    diagnostics: command.kind === 'observe' && command.diagnostics,
    aria: command.kind === 'observe' && command.aria,
    inspected,
    presentation,
    extra: {
      ...(pictureStatus && { pictureStatus }),
      ...(savedPicturePath && { savedPicturePath })
    }
  }, check, save)
  return { state: 'done', data, image }
}

function verifyObservationScope(previous: Observation | undefined, target: Target, id: string) {
  return verifyObservationHandle(previous, target, id)
}
