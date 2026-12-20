/** 用户主动加入的引用。位置以消息正文的 UTF-16 偏移为准。 */
import { isWorkspaceId, workspaceJsonBytes } from './status'
import { parseWebReferenceSource, type WebReferenceSource } from './web-reference'
import { parseDiffReferenceSource, parseFileReferenceSource, type DiffReferenceSource, type FileReferenceSource } from './file-reference'

export { parseWebReferenceSource, type WebReferenceSource } from './web-reference'
export { diffReferenceAnchor, fileReferenceAnchor, type DiffReferenceSource, type FileReferenceSource,
  parseFileReferenceTarget, type TextReferenceTarget, type RegionReferenceTarget } from './file-reference'
export * from './sheet-selection'
export const WORKSPACE_REFERENCE_SOURCES = ['office', 'mcp-app', 'web', 'file', 'diff'] as const
export type WorkspaceReferenceKind = typeof WORKSPACE_REFERENCE_SOURCES[number]
const P1_REFERENCE_SOURCES: readonly WorkspaceReferenceKind[] = ['office', 'mcp-app']

export function supportedReferenceSources(status: {
  workspaceContextVersion?: number
  workspaceReferenceSources?: readonly WorkspaceReferenceKind[]
}): readonly WorkspaceReferenceKind[] {
  return status.workspaceContextVersion === 1 ? status.workspaceReferenceSources ?? P1_REFERENCE_SOURCES : []
}

export const REFERENCE_LIMIT = { count: 16, bytes: 64 * 1024, note: 1000 } as const
export const REFERENCE_ENTRY = 'cogent.reference-input.v1'
export const REFERENCE_MEDIA_ENTRY = 'cogent.reference-media.v1'

export interface ReferenceRegion { surface: string; x: number; y: number; width: number; height: number }
export type ReferenceSource =
  | { kind: 'office'; tabId: string; viewId: string; version: string; anchor: string; region?: ReferenceRegion }
  | { kind: 'mcp-app'; server: string; resourceLabel: string; tabId?: string; anchor?: string }
  | WebReferenceSource
  | FileReferenceSource
  | DiffReferenceSource

export function referenceNeedsPicture(source: ReferenceSource): boolean {
  return (source.kind === 'web' || source.kind === 'file') && source.target.kind === 'region'
}

export interface WorkspaceReference {
  refId: string
  label: string
  capturedAt: number
  source: ReferenceSource
  excerpt: string
  note?: string
  image?: { attachmentId: string; kind: 'selection' | 'panel'; textOnly?: true }
}

export interface ReferenceItem extends WorkspaceReference { at: number }
export interface ReferenceInput { version: 1; items: ReferenceItem[] }

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const bounded = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max
const named = (value: unknown, max: number): value is string => bounded(value, max) && value.trim() !== ''
const unit = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
export const isReferenceImageId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)

export function parseReferenceRegion(value: unknown): ReferenceRegion | undefined {
  const r = record(value)
  if (r === undefined || !named(r.surface, 1000) || !unit(r.x) || !unit(r.y) || !unit(r.width) || !unit(r.height) ||
      r.width <= 0 || r.height <= 0 || r.x + r.width > 1 + Number.EPSILON || r.y + r.height > 1 + Number.EPSILON) return
  return { surface: r.surface, x: r.x, y: r.y, width: r.width, height: r.height }
}

function parseSource(value: unknown): ReferenceSource | undefined {
  const s = record(value)
  if (s === undefined) return
  if (s.kind === 'web') return parseWebReferenceSource(s)
  if (s.kind === 'file') return parseFileReferenceSource(s)
  if (s.kind === 'diff') return parseDiffReferenceSource(s)
  if (s.kind === 'office' && isWorkspaceId(s.tabId) && isWorkspaceId(s.viewId) && named(s.version, 200) && named(s.anchor, 1000)) {
    const region = parseReferenceRegion(s.region)
    if (s.region !== undefined && region === undefined) return
    return { kind: s.kind, tabId: s.tabId, viewId: s.viewId, version: s.version, anchor: s.anchor, ...(region !== undefined && { region }) }
  }
  if (s.kind === 'mcp-app' && named(s.server, 200) && named(s.resourceLabel, 400) &&
      (s.anchor === undefined || bounded(s.anchor, 1000)) && (s.tabId === undefined || isWorkspaceId(s.tabId))) {
    return { kind: s.kind, server: s.server, resourceLabel: s.resourceLabel,
      ...(s.anchor !== undefined && { anchor: s.anchor }), ...(s.tabId !== undefined && { tabId: s.tabId }) }
  }
}

export function parseWorkspaceReference(value: unknown): WorkspaceReference | undefined {
  const r = record(value)
  if (r === undefined || !isWorkspaceId(r.refId) || !named(r.label, 400) || !bounded(r.excerpt, REFERENCE_LIMIT.bytes) ||
      !bounded(r.note ?? '', REFERENCE_LIMIT.note) || typeof r.capturedAt !== 'number' ||
      !Number.isSafeInteger(r.capturedAt) || r.capturedAt < 0 || r.capturedAt > 8.64e15) return
  const source = parseSource(r.source)
  if (source === undefined) return
  const pic = record(r.image)
  let image: WorkspaceReference['image']
  if (r.image !== undefined) {
    if (!pic || !isReferenceImageId(pic.attachmentId) || (pic.kind !== 'selection' && pic.kind !== 'panel') ||
        (pic.textOnly !== undefined && pic.textOnly !== true)) return
    image = { attachmentId: pic.attachmentId, kind: pic.kind, ...(pic.textOnly === true && { textOnly: true }) }
  }
  if (!r.excerpt.trim() && !image && !source.anchor) return
  return {
    refId: r.refId, label: r.label, excerpt: r.excerpt, capturedAt: r.capturedAt, source,
    ...(typeof r.note === 'string' && { note: r.note }), ...(image !== undefined && { image })
  }
}

export function parseReferenceInput(value: unknown, text: string): ReferenceInput | undefined {
  const r = record(value)
  if (!r || r.version !== 1 || !Array.isArray(r.items) || r.items.length === 0 || r.items.length > REFERENCE_LIMIT.count) return
  const items: ReferenceItem[] = []
  const imageIds = new Set<string>()
  let previous = 0
  for (const raw of r.items as unknown[]) {
    const item = parseWorkspaceReference(raw)
    const at = record(raw)?.at
    if (!item || typeof at !== 'number' || !Number.isSafeInteger(at) || at < previous || at > text.length ||
        (/[\uD800-\uDBFF]/.test(text.charAt(at - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(at))) ||
        items.some(other => other.refId === item.refId)) return
    if (referenceNeedsPicture(item.source) && !item.image) return
    if (item.image) {
      if (imageIds.has(item.image.attachmentId)) return
      imageIds.add(item.image.attachmentId)
    }
    items.push({ ...item, at })
    previous = at
  }
  const input = { version: 1 as const, items }
  if (workspaceJsonBytes(input) <= REFERENCE_LIMIT.bytes) return input
}

export function referenceTextSegments(text: string, references?: ReferenceInput): Array<string | ReferenceItem> {
  const parts: Array<string | ReferenceItem> = []
  let start = 0
  for (const item of references?.items ?? []) {
    if (start < item.at) parts.push(text.slice(start, item.at))
    parts.push(item)
    start = item.at
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}
