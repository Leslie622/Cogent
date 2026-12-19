/** 浏览器引用的本机定位材料。模型投影只使用类别和可读位置。 */
import { isWorkspaceId } from './status'

export type WebReferenceMode = 'element' | 'text' | 'region'
export interface ReferenceBox { x: number; y: number; width: number; height: number }
export interface WebElementAnchor {
  tag: string
  identity: string
  context: string
  key?: string
}
type WebTarget =
  | ({ kind: 'element' } & WebElementAnchor)
  | ({ kind: 'text'; start: number; end: number; digest: string } & WebElementAnchor)
  | { kind: 'region'; container?: WebElementAnchor; box?: ReferenceBox; layout?: string }

export interface WebReferenceSource {
  kind: 'web'
  tabId: string
  viewId: string
  anchor: string
  page: string
  document: string
  content?: string
  frames: string[]
  target: WebTarget
}

const fingerprint = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const elementTag = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const unit = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1

function parseBox(value: unknown): ReferenceBox | undefined {
  const box = asRecord(value)
  if (!box) return
  const { x, y, width, height } = box
  if (unit(x) && unit(y) && unit(width) && unit(height) && width > 0 && height > 0 &&
      x + width <= 1 + Number.EPSILON && y + height <= 1 + Number.EPSILON) return { x, y, width, height }
}

function parseElement(value: Record<string, unknown> | undefined): WebElementAnchor | undefined {
  if (!value) return
  const { tag, identity, context, key } = value
  if (elementTag(tag) && fingerprint(identity) && fingerprint(context) && (key === undefined || fingerprint(key))) {
    return { tag, identity, context, ...(key !== undefined && { key }) }
  }
}

function parseTarget(value: unknown): WebTarget | undefined {
  const target = asRecord(value)
  if (!target) return
  if (target.kind === 'region') {
    if (target.container === undefined && target.box === undefined && target.layout === undefined) return { kind: 'region' }
    const container = parseElement(asRecord(target.container))
    const box = parseBox(target.box)
    if (container && box && fingerprint(target.layout)) return { kind: 'region', container, box, layout: target.layout }
    return
  }
  const element = parseElement(target)
  if (!element) return
  if (target.kind === 'element') return { kind: 'element', ...element }
  const { start, end, digest } = target
  if (target.kind === 'text' && typeof start === 'number' && typeof end === 'number' && Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) && start >= 0 && start < end && end <= 65536 && fingerprint(digest)) {
    return { kind: 'text', ...element, start, end, digest }
  }
}

export function parseWebReferenceSource(value: unknown): WebReferenceSource | undefined {
  const source = asRecord(value)
  if (!source || source.kind !== 'web') return
  const { tabId, viewId, anchor, page, document, content, frames } = source
  if (!isWorkspaceId(tabId) || !isWorkspaceId(viewId) || typeof anchor !== 'string' || !anchor.trim() || anchor.length > 1000 ||
      !fingerprint(page) || !fingerprint(document) || (content !== undefined && !fingerprint(content)) ||
      !Array.isArray(frames) || frames.length > 8 || !frames.every(fingerprint)) return
  const target = parseTarget(source.target)
  if (target) return { kind: 'web', tabId, viewId, anchor, page, document, ...(content !== undefined && { content }), frames: [...frames], target }
}
