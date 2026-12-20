/** 网页选区只负责把用户确认的内容组装成引用。 */
import type { WebSelectionPreview } from '@shared/browser-reference'
import { insertConfirmedReferences } from '@/lib/composer/reference-insertion'

export interface SelectedWebReference {
  id: string
  preview: WebSelectionPreview
  note: string
  picture: boolean
  styles: boolean
  nearby: boolean
}

export function addWebReferences(scopeId: string, tabId: string, selected: SelectedWebReference[], checkCurrent: () => void) {
  return insertConfirmedReferences(scopeId, tabId, selected.map(item => {
    const { preview } = item
    const png = item.picture ? preview.png : undefined
    return {
      reference: {
        refId: item.id, label: preview.label, source: preview.source, capturedAt: preview.capturedAt,
        excerpt: [preview.excerpt, item.styles && preview.styles, item.nearby && preview.nearby].filter(Boolean).join('\n\n'),
        note: item.note.trim() || undefined
      },
      picture: png === undefined ? undefined :
        new File([Uint8Array.from(atob(png), value => value.charCodeAt(0))], '网页引用.png', { type: 'image/png' })
    }
  }), checkCurrent)
}
