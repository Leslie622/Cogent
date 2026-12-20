/** 从历史找回授权文件或冻结差异。展示状态仍由各查看器持有。 */
import type { DiffReferenceSource, FileReferenceSource, SheetInspection, WorkspaceReference } from '@shared/workspace-context'
import { useFilePreviewStore } from '@/stores/file-preview'
import { indexed } from '@shared/indexed'
import { useWorkspaceStore } from '@/stores/workspace'
import { acquireFile, cancelFileOperation, releaseFile } from '../lib/files/client'
import { getFileNavigatorOwner } from '../lib/files/navigator-owner'
import { fileReferenceContent, fileReferenceOrigin } from '../lib/files/reference-identity'
import { fileReferenceView, waitForReferenceView, type FileRevealMaterial } from '../lib/files/reference-views'
import type { FileTabSource } from '../lib/files/types'
import { inspectSelection } from '../lib/files/inspect-selection'

export type FileReferenceOpenMode = 'original' | 'choose' | { current: FileTabSource } |
  { together: readonly WorkspaceReference[]; lifetime: AbortSignal }
type SourceMode = Exclude<FileReferenceOpenMode, { together: readonly WorkspaceReference[] }>

export function sameQuotedFile(first: FileReferenceSource, second: WorkspaceReference['source']): second is FileReferenceSource {
  return second.kind === 'file' && first.origin === second.origin && first.content === second.content
}

function togetherMaterial(reference: WorkspaceReference & { source: FileReferenceSource },
  mode: Extract<FileReferenceOpenMode, { lifetime: AbortSignal }>): NonNullable<FileRevealMaterial['together']> {
  const target = reference.source.target
  const others = mode.together.flatMap(item => {
    if (item.refId === reference.refId || !sameQuotedFile(reference.source, item.source)) return []
    const peer = item.source.target
    if (peer.kind !== target.kind) return []
    if (peer.kind === 'pdf-text' && target.kind === 'pdf-text' &&
      (peer.line !== target.line || peer.rendering !== target.rendering)) return []
    return [{ target: peer, excerpt: item.excerpt }]
  })
  return { lifetime: mode.lifetime, others }
}

function scopeFor(scopeId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const state = useWorkspaceStore.getState()
  const scope = Object.hasOwn(state.scopes, scopeId) ? state.scopes[scopeId] : undefined
  if (state.activeScopeId !== scopeId || scope === undefined) throw new Error('请返回引用所在的对话')
  return scope
}

function watchReferenceTab(scopeId: string, parent: AbortSignal, reason: string) {
  const initial = scopeFor(scopeId, parent)
  const collapsed = initial.collapsed || useWorkspaceStore.getState().autoCollapsed
  const controller = new AbortController()
  const dispose = useWorkspaceStore.subscribe(state => {
    const scope = indexed(state.scopes, scopeId)
    if (state.activeScopeId !== scopeId || scope === undefined || scope.activeId !== initial.activeId ||
      (scope.collapsed || state.autoCollapsed) !== collapsed) controller.abort(new Error(reason))
  })
  return { signal: AbortSignal.any([parent, controller.signal]), dispose }
}

async function originalSource(scopeId: string, source: FileReferenceSource, label: string, mode: SourceMode, signal: AbortSignal): Promise<FileTabSource> {
  const scope = scopeFor(scopeId, signal)
  if (typeof mode === 'object') return mode.current
  if (mode === 'choose') {
    const owner = getFileNavigatorOwner({ scopeId, projectId: scope.projectId,
      ...(scopeId.startsWith('draft:') ? {} : { sessionId: scopeId }), grantIds: scope.grantIds })
    const context = await owner.openContext('file')
    scopeFor(scopeId, signal)
    if (context === null) throw new Error(owner.getSnapshot().error ?? '请选择一个原文件')
    if (context.selectedPaths.length !== 1) throw new Error('请选择一个原文件')
    return { scope: { contextId: context.contextId, workspaceScopeId: scopeId, refs: [] }, target: context.selectedPaths[0] }
  }
  if (source.output !== undefined && !scopeId.startsWith('draft:'))
    return { scope: { sessionId: scopeId, refs: [] }, target: label, outputTarget: { sessionId: scopeId, ...source.output } }
  const tab = scope.tabs.find(item => item.id === source.tabId) ??
    useWorkspaceStore.getState().recent.find(item => item.scopeId === scopeId && item.id === source.tabId)
  if (tab?.kind === 'file') return tab.source
  throw new Error('原文件标签已关闭或已换文件，可选择原件，历史摘录仍可查看')
}

async function withReferenceLease<T>(scopeId: string, reference: WorkspaceReference & { source: FileReferenceSource },
  mode: SourceMode, signal: AbortSignal, run: (source: FileTabSource, lease: Awaited<ReturnType<typeof acquireFile>>) => T | Promise<T>) {
  const target = await originalSource(scopeId, reference.source, reference.label, mode, signal)
  const operationId = crypto.randomUUID()
  const cancel = () => { void cancelFileOperation(operationId).catch(() => {}) }
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const lease = await acquireFile(target.scope, target.target, operationId, target.outputTarget)
    try {
      if (await fileReferenceOrigin(lease.descriptor) !== reference.source.origin) throw new Error('无法核实原文件来源，请选择原件')
      scopeFor(scopeId, signal)
      return await run(target, lease)
    } finally { await releaseFile(lease.leaseId).catch(() => {}) }
  } finally { signal.removeEventListener('abort', cancel) }
}

async function fileTab(scopeId: string, reference: WorkspaceReference & { source: FileReferenceSource }, mode: SourceMode, signal: AbortSignal) {
  const { source } = reference
  const scope = scopeFor(scopeId, signal)
  const tab = scope.tabs.find(item => item.id === source.tabId && item.kind === 'file')
  const preview = indexed(useFilePreviewStore.getState().byTab, source.tabId)
  if (mode === 'original' && tab?.kind === 'file') {
    if (preview !== undefined && preview.descriptor !== null && await fileReferenceOrigin(preview.descriptor) === source.origin) {
      scopeFor(scopeId, signal)
      if (useFilePreviewStore.getState().byTab[tab.id] === preview) return () => tab.id
    }
  }
  return withReferenceLease(scopeId, reference, mode, signal, async (target, lease) => {
    if (typeof mode === 'object') {
      if (source.target.kind !== 'cells') throw new Error('新版定位只适用于表格引用')
      const result = await inspectSelection(lease.leaseId, lease.descriptor.version, source.content, source.target, signal)
      if (result.status !== 'read') throw new Error('新版选区已变化，请重新核对')
    }
    return () => {
      const current = scopeFor(scopeId, signal)
      const workspace = useWorkspaceStore.getState()
      const existing = current.tabs.find(item => item.kind === 'file' && item.resourceKey === 'canonical:' + lease.canonicalKey)
      if (existing === undefined) return workspace.openFile(target, scopeId)
      // 原生重选可产生另一个授权上下文，沿用已核实的文件标签和新授权。
      if (mode !== 'original') workspace.navigateFile(existing.id, target)
      return existing.id
    }
  })
}

export async function revealFileReference(scopeId: string, reference: WorkspaceReference & { source: FileReferenceSource }, signal: AbortSignal,
  mode: FileReferenceOpenMode = 'original') {
  const group = typeof mode === 'object' && 'together' in mode ? mode : undefined
  const openMode = typeof mode === 'object' && 'together' in mode ? 'original' : mode
  const preparing = watchReferenceTab(scopeId, signal, '原文件核对期间已切换标签')
  const activate = await fileTab(scopeId, reference, openMode, preparing.signal).finally(preparing.dispose)
  preparing.signal.throwIfAborted()
  const tabId = activate()
  useWorkspaceStore.getState().activate(tabId)
  const running = watchReferenceTab(scopeId, signal, '引用定位期间已切换标签')
  try {
    if (typeof openMode === 'object') await useFilePreviewStore.getState().loadTab(tabId, true)
    const preview = await waitForReferenceView(() => {
      const view = indexed(useFilePreviewStore.getState().byTab, tabId)
      if (view?.error) throw new Error(view.error)
      return view !== undefined && !view.evicted && !view.loading && view.descriptor !== null ? view : undefined
    }, running.signal)
    const [origin, content] = await Promise.all([fileReferenceOrigin(preview.descriptor!), fileReferenceContent(preview)])
    running.signal.throwIfAborted()
    const verifyGeneration = () => {
      if (indexed(useFilePreviewStore.getState().byTab, tabId)?.generation !== preview.generation) throw new Error('原文件视图已变化')
    }
    verifyGeneration()
    if (origin !== reference.source.origin) throw new Error('查看器中的文件已变化')
    const { target } = reference.source
    const sameContent = content === reference.source.content
    if (!sameContent && target.kind !== 'code' && target.kind !== 'markdown')
      throw new Error('原文件版本已变化，可查看历史摘录或重新选取当前版本')
    const store = useFilePreviewStore.getState()
    const together = group !== undefined && sameContent ? togetherMaterial(reference, group) : undefined
    const docxMode = () => indexed(useFilePreviewStore.getState().views, tabId)?.docxMode ?? 'pdf'
    if ((target.kind === 'office-text' || target.kind === 'pdf-text') && target.uniqueWordText && sameContent && together === undefined) {
      const activeMode = docxMode()
      const alternate = target.kind === 'office-text' && activeMode === 'pdf' ? 'pdf-text' :
        target.kind === 'pdf-text' && activeMode === 'web' ? 'office-text' : undefined
      if (alternate !== undefined) {
        const checkMode = () => {
          verifyGeneration()
          if (docxMode() !== activeMode) throw new Error('定位期间已切换文档视图')
        }
        try {
          const reveal = await waitForReferenceView(() => { checkMode(); return fileReferenceView(tabId, alternate) }, running.signal)
          const result = await reveal(target, running.signal, { excerpt: reference.excerpt, sameContent, alternateWordMode: true })
          running.signal.throwIfAborted()
          checkMode()
          return result
        } catch {
          running.signal.throwIfAborted()
          checkMode()
          // 当前版面证据不足，恢复引用采集时的显示模式。
        }
      }
    }
    if (target.kind === 'code') store.setView(tabId, { markdownMode: 'source' }, preview.generation)
    if (target.kind === 'markdown') store.setView(tabId, { markdownMode: 'render' }, preview.generation)
    if (target.kind === 'office-text') store.setView(tabId, { docxMode: 'web' }, preview.generation)
    if (target.kind === 'region' && target.surface === 'image') store.setView(tabId, { markdownMode: 'render' }, preview.generation)
    if ((target.kind === 'pdf-text' || target.kind === 'region' && target.surface === 'pdf') && target.rendering !== undefined)
      store.setView(tabId, { docxMode: 'pdf' }, preview.generation)
    const reveal = await waitForReferenceView(() => {
      verifyGeneration()
      return fileReferenceView(tabId, target.kind)
    }, running.signal)
    const result = await reveal(target, running.signal, { excerpt: reference.excerpt, sameContent, together })
    running.signal.throwIfAborted()
    verifyGeneration()
    return result
  } finally { running.dispose() }
}

export async function compareSheetReference(scopeId: string, reference: WorkspaceReference & { source: FileReferenceSource },
  signal: AbortSignal, mode: 'original' | 'choose' = 'original'): Promise<{ result: SheetInspection; file: FileTabSource }> {
  const { target, content } = reference.source
  if (target.kind !== 'cells' || target.evidence === undefined) throw new Error('此引用没有新版识别列')
  const work = watchReferenceTab(scopeId, signal, '核对新版期间已切换标签')
  try {
    const result = await withReferenceLease(scopeId, reference, mode, work.signal, async (file, lease) => ({
      result: await inspectSelection(lease.leaseId, lease.descriptor.version, content, target, work.signal),
      file
    }))
    work.signal.throwIfAborted()
    return result
  } finally { work.dispose() }
}

export async function revealDiffReference(scopeId: string, source: DiffReferenceSource, excerpt: string, signal: AbortSignal) {
  const preparing = watchReferenceTab(scopeId, signal, '差异读取期间已切换标签')
  const diff = await window.cogent.engineRequest('changes.diff', {
    sessionId: scopeId, turnId: source.turnId, revision: source.revision, changeId: source.changeId
  }).finally(preparing.dispose)
  preparing.signal.throwIfAborted()
  if (diff.status !== 'text' || diff.revision !== source.revision) throw new Error('原差异记录已不可用')
  const tabId = useWorkspaceStore.getState().openDiff(diff, scopeId)
  const running = watchReferenceTab(scopeId, signal, '差异定位期间已切换标签')
  try {
    const reveal = await waitForReferenceView(() => fileReferenceView(tabId, 'diff'), running.signal)
    const result = await reveal(source, running.signal, { excerpt, sameContent: true })
    running.signal.throwIfAborted()
    return result
  } finally { running.dispose() }
}
