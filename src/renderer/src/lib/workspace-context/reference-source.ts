/** 回跳和重试只由当前会话中仍持有原实例的来源处理。 */
import type { WorkspaceReference } from '@shared/workspace-context'
import type { OfficePictureKind } from '@shared/office-documents'
import { useWorkspaceStore } from '@/stores/workspace'

type OfficeReference = WorkspaceReference & { source: Extract<WorkspaceReference['source'], { kind: 'office' }> }
interface ReferenceView {
  verify: (reference: OfficeReference) => void
  reveal: (reference: OfficeReference) => Promise<'exact' | 'page'>
  retryPicture: (reference: OfficeReference, kind?: OfficePictureKind) => Promise<void>
}
const views = new Map<string, { instanceId: string; view: ReferenceView }>()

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

export async function revealReference(scopeId: string, reference: WorkspaceReference): Promise<'exact' | 'page'> {
  const source = reference.source
  if (source.kind !== 'office') throw new Error('此来源只保留引用快照')
  const binding = resolveView(scopeId, source)
  const office = { ...reference, source }
  binding.view.verify(office)
  useWorkspaceStore.getState().activate(source.tabId)
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  if (resolveView(scopeId, source) !== binding || useWorkspaceStore.getState().scopes[scopeId].activeId !== source.tabId)
    throw new Error('原视图已变化')
  const result = await binding.view.reveal(office)
  if (resolveView(scopeId, source) !== binding) throw new Error('原视图已变化')
  return result
}

export async function retryReferencePicture(scopeId: string, reference: WorkspaceReference, kind?: OfficePictureKind): Promise<void> {
  const source = reference.source
  if (source.kind !== 'office') throw new Error('此来源不支持配图')
  await resolveView(scopeId, source).view.retryPicture({ ...reference, source }, kind)
}
