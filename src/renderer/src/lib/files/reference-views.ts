/** 文件和差异查看器仅在当前挂载期间提供定位。 */
import type { DiffReferenceSource, FileReferenceSource } from '@shared/workspace-context'

export { waitForReferenceView } from '@/lib/wait-for-view'

export type FileRevealTarget = FileReferenceSource['target'] | DiffReferenceSource
export type FileReferenceLocation = 'exact' | 'page' | 'relocated'
export interface FileRevealMaterial {
  excerpt: string
  sameContent: boolean
  alternateWordMode?: boolean
  together?: {
    lifetime: AbortSignal
    others: Array<{ target: FileReferenceSource['target']; excerpt: string }>
  }
}
export type FileReveal = (target: FileRevealTarget, signal: AbortSignal, material: FileRevealMaterial) => Promise<FileReferenceLocation>

const views = new Map<string, Map<string, FileReveal>>()

export function bindFileReferenceView(tabId: string, kind: FileRevealTarget['kind'], reveal: FileReveal): () => void {
  const bindings = views.get(tabId) ?? new Map<FileRevealTarget['kind'], FileReveal>()
  const lifetime = new AbortController()
  const binding: FileReveal = async (target, signal, material) => {
    const active = AbortSignal.any([signal, lifetime.signal])
    active.throwIfAborted()
    const result = await reveal(target, active, material)
    active.throwIfAborted()
    return result
  }
  bindings.set(kind, binding)
  views.set(tabId, bindings)
  return () => {
    lifetime.abort(new Error('原查看器已退出'))
    if (bindings.get(kind) === binding) bindings.delete(kind)
    if (bindings.size === 0 && views.get(tabId) === bindings) views.delete(tabId)
  }
}

export function fileReferenceView(tabId: string, kind: FileRevealTarget['kind']): FileReveal | undefined {
  return views.get(tabId)?.get(kind)
}
