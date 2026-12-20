/** 主壳与 Main 的点选合同。几何使用相对于网页可视区的 0–1 坐标。 */
import type { ReferenceBox, WebReferenceMode, WebReferenceSource } from '../../protocol'

export type { ReferenceBox, WebReferenceMode, WebReferenceSource }
export interface ReferencePoint { x: number; y: number }
export type ReferenceOutline = ReferencePoint[]
export interface WebSelection {
  mode: WebReferenceMode
  from: ReferencePoint
  to: ReferencePoint
  level: number
  pressed?: string
  box?: ReferenceBox
  masks?: ReferenceBox[]
  existingText?: true
}

export interface WebHit {
  token: string
  pressToken?: string
  anchor: string
  depth: number
  level: number
  point: ReferencePoint
  outlines: ReferenceOutline[]
}
export interface WebSelectionPreview {
  source: WebReferenceSource
  label: string
  capturedAt: number
  excerpt: string
  nearby: string
  styles: string
  png?: string
  pictureError?: string
}
export type WebRevealResult =
  | { status: 'exact' | 'relocated'; outlines: ReferenceOutline[] }
  | { status: 'candidates' | 'changed'; candidates: Array<{ id: string; label: string; detail: string }> }
  | { status: 'unavailable' | 'incomplete'; reason: string }

type Page = { lease: string; scopeId: string }
type Picking = Page & { operation: string }
export interface BrowserReferenceMethods {
  referenceStart: { params: Picking; result: void }
  referenceEnd: { params: Picking; result: void }
  referenceHit: { params: Picking & { point: ReferencePoint; level: number; press?: true }; result: WebHit | null }
  referenceRange: { params: Picking & { from: ReferencePoint; to: ReferencePoint }; result: ReferenceOutline[] }
  referenceNext: { params: Picking & { point?: ReferencePoint; direction: -1 | 1; level: number }; result: WebHit | null }
  referenceScroll: { params: Picking & { point: ReferencePoint; x: number; y: number }; result: void }
  referenceCapture: { params: Picking & { selection: WebSelection }; result: WebSelectionPreview }
  referenceReveal: { params: Picking & { source: WebReferenceSource; candidate?: string }; result: WebRevealResult }
}

export interface BrowserReferenceEvent {
  type: 'reference-ended'
  tabId: string
  scopeId: string
  lease: string
  operation: string
  reason: string
}
