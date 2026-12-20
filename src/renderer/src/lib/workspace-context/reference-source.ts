/** 回跳和重试只由当前会话中仍持有原实例的来源处理。 */
import type { WorkspaceReference } from '@shared/workspace-context'
import type { OfficePictureKind } from '@shared/office-documents'
import { useWorkspaceStore } from '@/stores/workspace'
import type { WebReferenceSource } from '@shared/browser-reference'
import { revealDiffReference, revealFileReference, type FileReferenceOpenMode } from '../files/reference-navigation'
import { waitForReferenceView, type FileReferenceLocation } from '../files/reference-views'

type OfficeReference = WorkspaceReference & { source: Extract<WorkspaceReference['source'], { kind: 'office' }> }
interface ReferenceView {
  verify: (reference: OfficeReference) => void
  reveal: (reference: OfficeReference) => Promise<'exact' | 'page'>
  retryPicture: (reference: OfficeReference, kind?: OfficePictureKind) => Promise<void>
}
const views = new Map<string, { instanceId: string; view: ReferenceView }>()
export type ReferenceLocation = FileReferenceLocation | 'candidates'
type RevealWeb = (source: WebReferenceSource, signal: AbortSignal) => Promise<ReferenceLocation>
const webViews = new Map<string, { viewId: string; reveal: RevealWeb }>()

export function bindWebReferenceView(tabId: string, viewId: string, reveal: RevealWeb): () => void {
  const binding = { viewId, reveal }
  webViews.set(tabId, binding)
  return () => { if (webViews.get(tabId) === binding) webViews.delete(tabId) }
}

export function bindReferenceView(tabId: string, instanceId: string, view: ReferenceView): () => void {
  const binding = { instanceId, view }
  views.set(tabId, binding)
  return () => { if (views.get(tabId) === binding) views.delete(tabId) }
}

function resolveView(scopeId: string, source: OfficeReference['source']) {
  const { scopes, activeScopeId } = useWorkspaceStore.getState()
  if (activeScopeId !== scopeId) throw new Error('请返回此引用所在的对话')
  const tab = Object.hasOwn(scopes, scopeId) ? scopes[scopeId].tabs.find(tab => tab.id === source.tabId) : undefined
  if (tab?.kind !== 'mcp-app' || tab.instanceId !== source.viewId) throw new Error('原视图已关闭或不可用')
  const binding = views.get(tab.id)
  if (binding?.instanceId !== source.viewId) throw new Error('原视图不可用')
  return binding
}

async function selectTab(tabId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  useWorkspaceStore.getState().activate(tabId)
  let frames = 0
  await waitForReferenceView(() => ++frames > 2 ? true : undefined, signal)
}

async function revealWeb(scopeId: string, source: WebReferenceSource, signal: AbortSignal): Promise<ReferenceLocation> {
  const binding = webViews.get(source.tabId)
  const check = () => {
    const { scopes, activeScopeId } = useWorkspaceStore.getState()
    if (scopeId !== activeScopeId) throw new Error('请返回此引用所在的对话')
    const tab = Object.hasOwn(scopes, scopeId) ? scopes[scopeId].tabs.find(tab => tab.id === source.tabId) : undefined
    if (tab?.kind !== 'browser' || tab.privateGroupId !== undefined || binding?.viewId !== source.viewId || webViews.get(source.tabId) !== binding)
      throw new Error('原网页实例已关闭或休眠，可以查看当时的引用')
  }
  check()
  if (!binding) throw new Error('原网页不可用')
  await selectTab(source.tabId, signal)
  signal.throwIfAborted()
  check()
  if (useWorkspaceStore.getState().scopes[scopeId].activeId !== source.tabId) throw new Error('原标签已切到后台')
  return binding.reveal(source, signal)
}

let navigation: AbortController | undefined
export async function revealReference(scopeId: string, reference: WorkspaceReference, mode?: FileReferenceOpenMode): Promise<ReferenceLocation> {
  navigation?.abort(new Error('已开始另一次引用定位'))
  const controller = new AbortController()
  navigation = controller
  const stop = useWorkspaceStore.subscribe((state, prev) => {
    if (state.activeScopeId !== prev.activeScopeId) controller.abort(new Error('当前对话已切换'))
  })
  const signal = typeof mode === 'object' && 'lifetime' in mode
    ? AbortSignal.any([controller.signal, mode.lifetime]) : controller.signal
  try { return await revealSource(scopeId, reference, signal, mode) }
  finally { stop(); if (navigation === controller) navigation = undefined }
}

async function revealSource(scopeId: string, reference: WorkspaceReference, signal: AbortSignal, mode?: FileReferenceOpenMode): Promise<ReferenceLocation> {
  const source = reference.source
  if (source.kind === 'web') return revealWeb(scopeId, source, signal)
  if (source.kind === 'file') return revealFileReference(scopeId, { ...reference, source }, signal, mode)
  if (source.kind === 'diff') return revealDiffReference(scopeId, source, reference.excerpt, signal)
  if (source.kind !== 'office') throw new Error('此来源只保留引用快照')
  const binding = resolveView(scopeId, source)
  const office = { ...reference, source }
  binding.view.verify(office)
  await selectTab(source.tabId, signal)
  signal.throwIfAborted()
  if (resolveView(scopeId, source) !== binding || useWorkspaceStore.getState().scopes[scopeId].activeId !== source.tabId)
    throw new Error('原视图已变化')
  const result = await binding.view.reveal(office)
  signal.throwIfAborted()
  if (resolveView(scopeId, source) !== binding || useWorkspaceStore.getState().scopes[scopeId].activeId !== source.tabId)
    throw new Error('原视图已变化')
  return result
}

export async function retryReferencePicture(scopeId: string, reference: WorkspaceReference, kind?: OfficePictureKind): Promise<void> {
  const source = reference.source
  if (source.kind !== 'office') throw new Error('此来源不支持配图')
  await resolveView(scopeId, source).view.retryPicture({ ...reference, source }, kind)
}
