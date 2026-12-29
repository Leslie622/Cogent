/** 可视化Office只消费已授权字节；来源、租约和版本仍由FilePanel上游持有。 */
import type { OfficeReferenceSurface } from '../references/office/channel'

export interface OfficeReferenceControls {
  quote?: { enabled: boolean; busy: boolean; label: string }
  region?: { enabled: boolean; busy: boolean; picking: boolean; label: string }
}

export interface VisualPreviewProps {
  buffer: ArrayBuffer
  name: string
  tabId: string
  active: boolean
  leaseId?: string
  version?: string
  loadingElapsed?: number
  referenceView?: OfficeReferenceSurface
  referenceControls?: OfficeReferenceControls
  onReferenceAction?: (action: 'quote' | 'region') => void
  onOpenUrl: (url: string) => void
}
