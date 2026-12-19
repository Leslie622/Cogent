/** 校验面板只读快照，并把 iframe 内的裁剪范围换算到主文档。 */
import type { OfficeCaptureRect, OfficeReferenceSelection } from '@shared/office-documents'
import { isWorkspaceId, parseReferenceRegion, parseWorkspaceReference, type WorkspaceReference } from '@shared/workspace-context'

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
}

function getRect(value: unknown): OfficeCaptureRect | undefined {
  const r = record(value)
  if (r === undefined) return
  const { x, y, width, height } = r
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
      ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < 2 || height < 2) return
  return { x, y, width, height }
}

export function parseOfficeSelection(value: unknown, view: { id: string; version: string }): OfficeReferenceSelection {
  const v = record(value)
  if (v?.viewId !== view.id || v.version !== view.version) throw new Error('原件已变化，请重新选择')
  const { anchor, excerpt, picture } = v
  if (typeof anchor !== 'string' || !anchor.trim() || anchor.length > 1000 || typeof excerpt !== 'string' ||
      (picture !== undefined && picture !== 'selection' && picture !== 'panel')) throw new Error('选区格式无效')
  const region = parseReferenceRegion(v.region)
  if (v.region !== undefined && region === undefined) throw new Error('选区范围无效')
  const layout = record(v.layout)
  const rect = getRect(layout?.rect)
  const viewportWidth = layout?.viewportWidth, viewportHeight = layout?.viewportHeight, revision = layout?.revision
  return {
    viewId: view.id, version: view.version, anchor, excerpt,
    ...(region !== undefined && { region }),
    ...(picture !== undefined && { picture }),
    ...(rect !== undefined && typeof viewportWidth === 'number' && Number.isSafeInteger(viewportWidth) &&
      typeof viewportHeight === 'number' && Number.isSafeInteger(viewportHeight) &&
      typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 &&
      rect.x + rect.width <= viewportWidth && rect.y + rect.height <= viewportHeight && {
      layout: { rect, viewportWidth, viewportHeight, revision }
    })
  }
}

export function officeViewIdentity(result: unknown, instanceId: string): { id: string; version: string } | undefined {
  const state = record(record(result)?.structuredContent)
  if (isWorkspaceId(state?.viewId) && state.viewId === instanceId && typeof state.version === 'string' &&
      state.version.length > 0 && state.version.length <= 200 && typeof state.structureUri === 'string' && Array.isArray(state.pages))
    return { id: instanceId, version: state.version }
}

export function panelReference(
  tab: { id: string; title: string; serverName: string },
  text: string,
  structured: unknown,
  selection?: OfficeReferenceSelection
): WorkspaceReference {
  const value = record(structured)
  const anchor = typeof value?.anchor === 'string' && value.anchor.length <= 1000 ? value.anchor : undefined
  const ref = parseWorkspaceReference({
    refId: crypto.randomUUID(), label: Array.from(tab.title.trim() || tab.serverName).slice(0, 200).join(''),
    capturedAt: Date.now(), excerpt: selection?.excerpt ?? text,
    source: selection === undefined
      ? { kind: 'mcp-app', server: tab.serverName, resourceLabel: tab.title.trim().slice(0, 400) || tab.serverName, tabId: tab.id, anchor }
      : { kind: 'office', tabId: tab.id, viewId: selection.viewId, version: selection.version, anchor: selection.anchor, region: selection.region }
  })
  if (ref === undefined || (selection === undefined && text.trim() === '')) throw new Error('引用为空或超过长度上限')
  return ref
}

export function sameOfficeSelection(left: OfficeReferenceSelection, right: OfficeReferenceSelection): boolean {
  return left.viewId === right.viewId && left.version === right.version && left.anchor === right.anchor &&
    left.excerpt === right.excerpt && JSON.stringify(left.region) === JSON.stringify(right.region)
}

export function captureRect(frame: HTMLIFrameElement, layout: NonNullable<OfficeReferenceSelection['layout']>): OfficeCaptureRect {
  const bounds = frame.getBoundingClientRect()
  // Chromium 将子 frame 按物理像素对齐，分数 DPR 下两边的 CSS 尺寸可以相差 1px。
  if (document.hidden || Math.abs(frame.clientWidth - layout.viewportWidth) > 1 ||
      Math.abs(frame.clientHeight - layout.viewportHeight) > 1 ||
      frame.offsetWidth === 0 || frame.offsetHeight === 0 || Math.abs(bounds.width - frame.offsetWidth) > 1 ||
      Math.abs(bounds.height - frame.offsetHeight) > 1) throw new Error('面板布局已变化，请重新截取')
  const { rect } = layout
  const left = bounds.left + frame.clientLeft + rect.x, top = bounds.top + frame.clientTop + rect.y
  const right = Math.min(left + rect.width, bounds.right), bottom = Math.min(top + rect.height, bounds.bottom)
  const x = Math.ceil(left), y = Math.ceil(top), width = Math.floor(right) - x, height = Math.floor(bottom) - y
  if (x < 0 || y < 0 || right > innerWidth || bottom > innerHeight || width < 2 || height < 2)
    throw new Error('请将整个选区滚动到可见范围')
  for (const pointX of [x + 0.5, x + width / 2, x + width - 0.5]) {
    for (const pointY of [y + 0.5, y + height / 2, y + height - 0.5]) {
      if (document.elementFromPoint(pointX, pointY) !== frame) throw new Error('选区被遮挡，请关闭浮层后重试')
    }
  }
  return { x, y, width, height }
}
