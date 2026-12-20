/** 文件和差异查看器仅在当前挂载期间提供定位。 */
import type { DiffReferenceSource, FileReferenceSource } from '@shared/workspace-context'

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

/** 等待可量测的状态，期限独立于隐藏窗口的动画帧。 */
export function waitForReferenceView<T>(read: () => T | undefined, signal: AbortSignal, timeout = 4500): Promise<T> {
  return new Promise((resolve, reject) => {
    let frame = 0
    const timer = setTimeout(() => fail(new Error('查看器未能及时显示引用位置')), timeout)
    function cleanup() {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    function fail(error: unknown) { cleanup(); reject(error instanceof Error ? error : new Error(String(error))) }
    function abort() { fail(signal.reason) }
    function check() {
      try {
        signal.throwIfAborted()
        const state = read()
        if (state === undefined) frame = requestAnimationFrame(check)
        else { cleanup(); resolve(state) }
      } catch (error) { fail(error) }
    }
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}
