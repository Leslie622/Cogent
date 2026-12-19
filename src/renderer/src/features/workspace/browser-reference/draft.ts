/** 已确认的网页材料与其原始裁图一次插入 P1 草稿。 */
import type { WebSelectionPreview } from '@shared/browser-reference'
import { parseReferenceInput, REFERENCE_LIMIT, type WorkspaceReference } from '@shared/workspace-context'
import { attachmentAdmissionIssue } from '@shared/attachments'
import { insertComposerEntities } from '@/lib/composer/insert-bus'
import { referenceImageIds, referenceOf, referencePictureKeys } from '@/lib/composer/references'
import { chatDraftId, useAttachmentStore } from '@/stores/attachments'
import { useHomeStore } from '@/stores/home'
import { useWorkspaceStore } from '@/stores/workspace'

export interface SelectedWebReference {
  id: string
  preview: WebSelectionPreview
  note: string
  picture: boolean
  styles: boolean
  nearby: boolean
}

const hasPicture = (item: SelectedWebReference) => item.picture && item.preview.png !== undefined

export function webDraft(scopeId: string, tabId: string) {
  const workspace = useWorkspaceStore.getState()
  const session = useHomeStore.getState().session
  const id = session.kind === 'chat' ? session.chatId : 'draft:' + (session.draftId ?? 'default')
  if (workspace.activeScopeId !== scopeId || !Object.hasOwn(workspace.scopes, scopeId) || workspace.scopes[scopeId].activeId !== tabId || id !== scopeId)
    throw new Error('原标签或会话已变化')
  const draftId = session.kind === 'chat' ? chatDraftId(session.chatId) : 'new-' + (session.draftId ?? 'default')
  const draft = useAttachmentStore.getState().drafts[draftId]
  if (draft?.loaded !== true || draft.composerUnavailable || draft.receipt) throw new Error('输入区尚未就绪')
  return { draftId, draft }
}

export function addWebReferences(scopeId: string, tabId: string, selected: SelectedWebReference[]): string {
  const { draftId, draft } = webDraft(scopeId, tabId)
  const pictureKeys = referencePictureKeys(draft.entities)
  const imageIds = referenceImageIds(draft.entities)
  const attachments = draft.items.filter(item => item.picture === undefined || pictureKeys.has(item.key) || item.ref && imageIds.has(item.ref.id))
    .map(item => ({ name: item.name, size: item.size, mime: item.mime ?? '' }))
  const pending = selected.map(item => {
    const { preview } = item
    const reference: WorkspaceReference = {
      refId: item.id, label: preview.label, source: preview.source, capturedAt: preview.capturedAt,
      excerpt: [preview.excerpt, item.styles && preview.styles, item.nearby && preview.nearby].filter(Boolean).join('\n\n'),
      note: item.note.trim() || undefined
    }
    if (preview.source.tabId !== tabId) throw new Error('引用原标签已变化')
    if (!hasPicture(item)) return { reference }
    const pictureKey = crypto.randomUUID()
    const bytes = Uint8Array.from(atob(preview.png!), value => value.charCodeAt(0))
    const picture = new File([bytes], '网页引用.png', { type: 'image/png' })
    const info = { name: picture.name, size: picture.size, mime: picture.type }
    const issue = attachmentAdmissionIssue(info, attachments)
    if (issue !== undefined) throw new Error(issue)
    attachments.push(info)
    return { reference, pictureKey, picture }
  })
  const existing = draft.entities.flatMap(entity => {
    const reference = referenceOf(entity)
    if (!reference) return []
    if (entity.kind !== 'workspace-reference' || !entity.pictureKey || reference.image) return [reference]
    return [{ ...reference, image: { attachmentId: entity.pictureKey, kind: 'selection' as const } }]
  })
  const refs = [...existing, ...pending.map(({ reference, pictureKey }) =>
    pictureKey ? { ...reference, image: { attachmentId: pictureKey, kind: 'selection' as const } } : reference)]
  if (!parseReferenceInput({ version: 1, items: refs.map(item => ({ ...item, at: 0 })) }, ''))
    throw new Error('请核对配图与内容，或将引用拆分为每次最多 ' + REFERENCE_LIMIT.count + ' 条')
  if (!insertComposerEntities(draftId, pending.map(({ reference, pictureKey }) =>
    ({ kind: 'workspace-reference', id: reference.refId, reference, pictureKey }))))
    throw new Error('输入区尚未就绪')
  const store = useAttachmentStore.getState()
  for (const { pictureKey, picture } of pending) {
    if (pictureKey === undefined) continue
    const reservation = store.reservePicture(draftId, pictureKey, 'selection')
    if (reservation) store.importPicture(draftId, reservation, picture)
  }
  return draftId
}
