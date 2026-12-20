/** 只给挂在真实文件工作区的查看器使用，独立预览保留普通阅读行为。 */
import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import { focusComposer } from '@/lib/composer/focus-bus'
import { activeReferenceDraft, insertConfirmedReferences } from '@/lib/composer/reference-insertion'
import { unwrapIpcError } from '@/lib/ipc'
import { fileReferenceContent, fileReferenceOrigin, referenceFileLabel } from '@/lib/files/reference-identity'
import { bindFileReferenceView, type FileReveal } from '@/lib/files/reference-views'
import { useFilePreviewStore, type Preview } from '@/stores/file-preview'
import { useWorkspaceStore } from '@/stores/workspace'
import { fileReferenceAnchor, type FileReferenceSource } from '@shared/workspace-context'
import { indexed } from '@shared/indexed'

export const FileReferenceContext = createContext<{ preview: Preview; active: boolean } | null>(null)

export interface FileSelectionMaterial {
  target: FileReferenceSource['target']
  excerpt: string
  picture?: File
  note?: string
  focus?: boolean
  check?: () => void
}

export function useFileReference(kind: FileReferenceSource['target']['kind'], active: boolean, reveal: FileReveal) {
  const context = useContext(FileReferenceContext)
  const tabId = context?.preview.tabId
  const live = useRef(context)
  const handler = useRef(reveal)
  handler.current = reveal
  live.current = context
  const running = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const enabled = active && context?.active === true
  const generation = context?.preview.generation

  useLayoutEffect(() => {
    setBusy(false)
    setError(undefined)
    if (!enabled || tabId === undefined) return
    const undo = bindFileReferenceView(tabId, kind, (target, signal, material) => handler.current(target, signal, material))
    const cancel = () => { running.current?.abort(); running.current = null; setBusy(false) }
    window.addEventListener('blur', cancel)
    return () => { running.current?.abort(); running.current = null; undo(); window.removeEventListener('blur', cancel) }
  }, [tabId, generation, enabled, kind])

  const submit = async (capture: (signal: AbortSignal) => FileSelectionMaterial | Promise<FileSelectionMaterial>): Promise<boolean> => {
    if (!enabled || running.current !== null) return false
    const job = new AbortController(); running.current = job
    setBusy(true); setError(undefined)
    const preview = context.preview, scopeId = useWorkspaceStore.getState().activeScopeId
    const check = () => {
      if (running.current !== job || live.current?.active !== true ||
        indexed(useFilePreviewStore.getState().byTab, preview.tabId)?.generation !== preview.generation)
        throw new Error('文件选区已失效，请重新选取')
    }
    try {
      const { draft } = activeReferenceDraft(scopeId, preview.tabId)
      const selection = await capture(job.signal)
      check()
      const file = preview.descriptor!
      const [origin, content] = await Promise.all([fileReferenceOrigin(file), fileReferenceContent(preview)])
      const current = () => {
        check()
        selection.check?.()
        if (activeReferenceDraft(scopeId, preview.tabId).draft.edit !== draft.edit) throw new Error('输入区已变化，请重新确认引用')
      }
      current()
      const output = file.delivery?.target
      const source: FileReferenceSource = {
        kind: 'file', tabId: preview.tabId, origin, content, target: selection.target, anchor: fileReferenceAnchor(selection.target),
        ...(output !== undefined && { output: { turnId: output.turnId, revision: output.revision, outputId: output.outputId, version: output.version } })
      }
      const draftId = await insertConfirmedReferences(scopeId, preview.tabId, [{ reference: {
        refId: crypto.randomUUID(), label: referenceFileLabel(file.name), capturedAt: Date.now(), excerpt: selection.excerpt, source,
        ...(selection.note !== undefined && selection.note !== '' && { note: selection.note })
      }, picture: selection.picture }], current)
      if (selection.focus !== false) {
        requestAnimationFrame(() => {
          const workspace = useWorkspaceStore.getState()
          if (workspace.activeScopeId === scopeId && indexed(workspace.scopes, scopeId)?.activeId === preview.tabId) focusComposer(draftId)
        })
      }
      return true
    } catch (cause) {
      if (running.current === job) setError(unwrapIpcError(cause))
      return false
    } finally {
      if (running.current === job) { running.current = null; setBusy(false) }
    }
  }
  return { enabled, busy, error, submit }
}
