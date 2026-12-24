/** 可见区域的观察、唯一控件重定位与诚实的正文脱敏/截断。 */
import { FrameLayout, HiddenViewportError, type FrameSpace, outlines } from '../inspection/frames'
import { bounds } from '../inspection/geometry'
import { ReferenceIdentity, publicText } from '../inspection/identity'
import { ReferenceLocator } from '../inspection/locator'
import type { ElementDetails, FieldState } from '../inspection/document.mjs'
import { captureMaskedFullPagePng, captureReferencePicture } from '../inspection/picture'
import type { BrowserCommand, BrowserPresentation, BrowserReply, BrowserReturnObservation } from '../../../../protocol'
import { stripUrlSensitiveQuery } from '../../../../shared/browser'
import type { ControlledPage } from './page-adapter'
import { ControlError, token } from './targets'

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

export function observationScope(page: Pick<ControlledPage, 'scope'>): string {
  return page.scope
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

export async function inspectPage(layout: FrameLayout, page: ControlledPage, check: () => void, reveal = false) {
  const identity = new ReferenceIdentity(page.referenceView)
  const root = await layout.root()
  const pageHash = await identity.page(layout, root)
  const controls: VisibleControl[] = []
  const cache = new Map<FrameSpace['world'], Promise<string | null>>()
  let truncated = false
  const add = async (
    space: FrameSpace,
    element: ElementDetails,
    frameMeta: { content: string | undefined; frameUrl: string; fPath: string[] }
  ) => {
    const field = element.field !== undefined
      ? element.field
      : await layout.inspector.query(space.world, 'field', element.id)
    const owner = space.ancestor?.owner
    const resolvedName = element.name || (field?.type === 'editable' && owner ? (owner.name || owner.key || '编辑区域') : '')
    const anchor: ControlAnchor = {
      framePath: frameMeta.fPath,
      tag: element.tag,
      role: element.role,
      name: resolvedName,
      context: element.context,
      key: element.key,
      ...(element.formKey && { formKey: element.formKey }),
      ...(element.domPath && { domPath: element.domPath }),
      rowKey: element.rowKey ?? '',
      ...(field?.type && { fieldType: field.type }),
      ...(field?.href && { href: field.href })
    }
    // 语义身份只依赖所属框架、标签、角色、属性和上下文，不混入整页正文或用户正在输入的值。
    const key = identity.digest(frameMeta.fPath, anchor.tag, anchor.role, anchor.name, anchor.context, anchor.key, anchor.formKey ?? '', anchor.rowKey, anchor.fieldType ?? '')
    const before = identity.digest(field && [field.type, field.value, field.checked, field.disabled, field.readOnly, field.options, field.href, field.accept, field.files])
    let frameSite = page.site
    try {
      const parsedFrame = new URL(frameMeta.frameUrl)
      if (/^https?:$/u.test(parsedFrame.protocol)) frameSite = parsedFrame.origin
    } catch { /* 非法或 about:blank 子帧沿用宿主站点 */ }
    const namedElement = resolvedName === element.name ? element : { ...element, name: resolvedName }
    controls.push({ element: namedElement, space, anchor, identity: key, frameSite, field, before, identifiable: frameMeta.content !== undefined })
  }
  const loadFrameMeta = async (space: FrameSpace) => {
    const [content, frame, fPath] = await Promise.all([
      identity.content(layout, space, cache),
      layout.inspector.query(space.world, 'address'),
      identity.path(layout, space)
    ])
    return { content, frameUrl: frame.url, fPath }
  }
  if (page.sourceRef) {
    const locator = new ReferenceLocator(layout, identity, check)
    const found = await locator.resolve(page.sourceRef, reveal)
    if (!found.target) throw new ControlError('reason' in found.result ? found.result.reason : '原记录已变化或存在同名目标，请用户重新点选')
    const meta = await loadFrameMeta(found.target.space)
    await add(found.target.space, found.target.element, meta)
  } else {
    const queue = [root]
    for (const space of queue) {
      check()
      const list = await layout.inspector.query(space.world, 'controls', { includeFields: true })
      if (list.truncated || !list.complete) truncated = true
      const visibleElements = list.elements.filter(el => el.box.width > 0 && el.box.height > 0)
      if (visibleElements.length > 0) {
        const frameMeta = await loadFrameMeta(space)
        for (const element of visibleElements) await add(space, element, frameMeta)
      }
      const frames = await layout.inspector.query(space.world, 'frames')
      if (!frames) { truncated = true; continue }
      for (const frame of frames) {
        if (frame.box.width <= 0 || frame.box.height <= 0) continue
        if (queue.length >= 24) { truncated = true; break }
        const child = await layout.child(space, frame.id).catch(() => undefined)
        if (!child) continue
        queue.push(child)
      }
    }
  }
  check()
  if (page.hasSecrets()) {
    // 每次检查器都会重建隔离世界 WeakSet；按主进程记录重新关联当前文档内已标记控件，必须在读取正文与截图前完成。
    for (const item of controls) {
      if (page.isSecret(item.identity)) {
        await layout.inspector.query(item.space.world, 'markSecret', item.element.id).catch(() => {})
      }
    }
  }
  // 所有帧（含子 iframe）的原生交互控件优先排在 clickable 兜底项之前，
  // 避免主帧大量无 ARIA 卡片占满 summary 80 项预算而把子帧表单/编辑器切出观察窗口。
  const ordered = [
    ...controls.filter(c => !c.element.clickable),
    ...controls.filter(c => c.element.clickable)
  ]
  return { root, controls: ordered, truncated, identity: identity.digest(pageHash, ordered.map(item => item.identity)) }
}

export function verifyObservation(previous: Observation | undefined, page: ControlledPage, id: string, current: string) {
  if (!previous || previous.id !== id || previous.lease !== page.lease ||
      previous.document !== page.document() || previous.scope !== observationScope(page) ||
      previous.identity !== current) {
    throw new ControlError('页面或目标已变化，请重新观察')
  }
  return previous
}

/** 按页面实例、作用域与文档核对观察有效期，允许同文档局部动态重绘后继续重定位。 */
export function verifyObservationHandle(previous: Observation | undefined, page: ControlledPage, id: string) {
  if (!previous || previous.id !== id || previous.lease !== page.lease ||
      previous.document !== page.document() || previous.scope !== observationScope(page)) {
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
  page: ControlledPage,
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
  const inspected = options.inspected ?? await inspectPage(layout, page, check)
  const { controls, root, truncated: pageTruncated, identity } = inspected
  const offset = options.offset ?? 0
  const maxItems = options.mode === 'summary' ? 80 : 120
  const itemsBudget = options.mode === 'summary' ? 16000 : 22000
  const textLimit = options.mode === 'summary' ? 2200 : 6000
  const id = token()
  const items: Array<Record<string, unknown>> = []
  for (const { element, field, identity: controlIdentity } of controls.slice(offset, offset + maxItems)) {
    const secret = field !== null && (field.sensitive === true || page.isSecret(controlIdentity))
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
      ...(element.clickable && { clickable: true }),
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
        ...(field.type === 'link' && field.href && page.controlUrl?.(field.href) && {
          followable: true, destinationSite: new URL(field.href).origin
        }),
        ...(field.options && { options: optionSlice }),
        ...(field.optionCount !== undefined && field.optionCount > optionSlice.length && { optionCount: field.optionCount })
      }),
      ...(page.sourceRef && { box: element.box, styles: Object.fromEntries(Object.entries(element.styles).map(([k, v]) => [k, safeLabel(v)])) })
    }
    if (Buffer.byteLength(JSON.stringify([...items, entry])) > itemsBudget) break
    items.push(entry)
  }

  let ariaError: string | undefined
  let ariaResult: Awaited<ReturnType<typeof layout.inspector.ariaSnapshot>> | undefined
  if (options.aria && offset === 0 && !page.sourceRef) {
    try {
      if (page.hasSecrets()) {
        for (const item of controls) {
          if (item.space.world.id === root.world.id && page.isSecret(item.identity)) {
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
  const wantHeadTail = options.mode === 'summary' && textOffset === 0
  const textResult = offset === 0 && !page.sourceRef
    ? await layout.inspector.query(root.world, 'visibleText', textLimit, textOffset, wantHeadTail ? 600 : 0).catch(() => undefined)
    : undefined
  let sanitizedText = ''
  let textWasTruncated = false
  let nextTextOffset: number | undefined
  if (textResult?.text) {
    const useHeadTail = wantHeadTail && Boolean(textResult.tail) && textResult.totalLength > textLimit + 200
    if (useHeadTail) {
      const head = sanitizeText(textResult.text.slice(0, 1400), 1400)
      const tail = sanitizeText(textResult.tail!, 600)
      sanitizedText = `${head}\n…[已省略中间部分，可用 textOffset 续读]…\n${tail}`
      textWasTruncated = true
      nextTextOffset = textOffset + 1400
    } else {
      sanitizedText = sanitizeText(textResult.text, textLimit)
      textWasTruncated = textResult.truncated || sanitizedText.length < textResult.text.length
      if (textWasTruncated) nextTextOffset = textResult.nextOffset ?? (textOffset + sanitizedText.length)
    }
  }

  const nextCursor = controls.length > offset + items.length && items.length > 0 ? token() : undefined
  const saved: Observation = {
    id,
    page: page.page,
    scope: observationScope(page),
    lease: page.lease,
    document: page.document(),
    identity,
    offset,
    nextCursor,
    controls: controls.slice(offset, offset + items.length).map(c => toObservationControl(c, inspectorId))
  }
  const presentation = await options.presentation?.()
  check()
  save(saved)
  page.onObserved?.()

  const dialog = page.activePrompt?.()
  const timeline = page.timeline?.()
  const rawDiagnostics = options.diagnostics ? (page.diagnostics?.() ?? []) : []
  const diagnosticsList = rawDiagnostics.map(({ type, level, message, line, url, status, method, durationMs, redirected, resourceType }) => ({
    type, level, message, line,
    ...(url !== undefined && { url: stripUrlSensitiveQuery(url) }),
    status, method,
    ...(durationMs !== undefined && { durationMs }),
    ...(redirected !== undefined && { redirected }),
    ...(resourceType !== undefined && { resourceType })
  }))
  const payload: Record<string, unknown> = {
    ...(options.extra ?? {}),
    ...(page.source && { source: page.source }),
    page: page.page,
    observation: id,
    ...(presentation && { presentation }),
    ...(options.displaying && { displayed: presentation?.state === 'visible' }),
    ...(pageMeta && {
      url: stripUrlSensitiveQuery(pageMeta.url),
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
  page: ControlledPage,
  command: BrowserCommand,
  previous: Observation | undefined,
  inspectorId: string,
  check: () => void,
  save: (observation: Observation) => void,
  presentation?: () => Promise<BrowserPresentation>,
  extra?: Record<string, unknown>
): Promise<BrowserReply> {
  let inspected: Awaited<ReturnType<typeof inspectPage>>
  try {
    inspected = await inspectPage(layout, page, check, command.kind === 'act' && command.action === 'reveal')
  } catch (error) {
    if (command.kind === 'observe' && error instanceof HiddenViewportError) {
      const world = await layout.inspector.mainWorld()
      const meta = await layout.inspector.query(world, 'pageMeta').catch(() => undefined)
      const vis = await presentation?.()
      const payload = {
        ...(extra ?? {}),
        ...(page.source && { source: page.source }),
        page: page.page,
        hiddenContainer: true,
        ...(vis && { presentation: vis }),
        ...(meta && {
          url: stripUrlSensitiveQuery(meta.url),
          title: safeLabel(meta.title, 120),
          readyState: meta.readyState
        }),
        items: [],
        note: error.message
      }
      page.onObserved?.()
      return { state: 'done', data: JSON.stringify(payload) }
    }
    throw error
  }
  const { controls, root, identity } = inspected
  if (command.kind === 'verify') {
    const old = verifyObservationScope(previous, page, command.observation)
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
    if (previous?.nextCursor !== command.cursor || previous.lease !== page.lease ||
        previous.document !== page.document() || previous.scope !== observationScope(page) ||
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
      const pictureSource = page.captureFrame
        ? { key: page, capture: () => page.captureFrame!(layout.inspector.signal) }
        : page.guest
      if (!pictureSource) throw new Error('当前页面不支持截图')
      if (page.sourceRef && controls[0]) {
        const item = controls[0]
        const crop = outlines(item.space, [item.element.box], item.element.clips)
        const box = bounds(crop.flat())
        const masks = await layout.masks(root, box)
        check()
        const pngBase64 = await captureReferencePicture(pictureSource, root, crop, masks, layout.inspector.signal)
        if (command.savePicture && page.saveScreenshotPng) {
          const saved = await page.saveScreenshotPng(Buffer.from(pngBase64, 'base64'))
          savedPicturePath = saved.path
        }
        if (command.picture && pngBase64.length <= 2 * 1024 * 1024) image = pngBase64
        else if (command.picture) pictureStatus = '裁图过大'
      } else {
        const masks = await layout.masks(root, { x: 0, y: 0, width: root.view.surfaceWidth, height: root.view.surfaceHeight })
        check()
        const captured = await captureMaskedFullPagePng(pictureSource, root, masks, layout.inspector.signal)
        if (command.savePicture && page.saveScreenshotPng) {
          const saved = await page.saveScreenshotPng(captured.png)
          savedPicturePath = saved.path
        }
        if (command.picture) image = captured.base64
      }
    } catch (error) {
      pictureStatus = error instanceof Error ? error.message : '截图失败'
    }
  }
  check()
  const { data } = await buildObservationData(layout, page, inspectorId, {
    mode: 'full',
    offset,
    textOffset: command.kind === 'observe' ? command.textOffset : undefined,
    diagnostics: command.kind === 'observe' && command.diagnostics,
    aria: command.kind === 'observe' && command.aria,
    inspected,
    presentation,
    extra: {
      ...(extra ?? {}),
      ...(pictureStatus && { pictureStatus }),
      ...(savedPicturePath && { savedPicturePath })
    }
  }, check, save)
  return { state: 'done', data, image }
}

function verifyObservationScope(previous: Observation | undefined, page: ControlledPage, id: string) {
  return verifyObservationHandle(previous, page, id)
}
