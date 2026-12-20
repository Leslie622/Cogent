/** 各查看器提交已确认材料，由当前编辑器和附件域完成整批加入。 */
import { attachmentAdmissionIssue } from '@shared/attachments'
import { supportedReferenceSources, type WorkspaceReference } from '@shared/workspace-context'
import { chatDraftId, useAttachmentStore } from '@/stores/attachments'
import { useHomeStore } from '@/stores/home'
import { useWorkspaceStore } from '@/stores/workspace'
import { insertComposerEntities } from '../lib/composer/insert-bus'
import { referenceImageIds, referencePictureKeys, serializeReferences } from '../lib/composer/references'
import type { ComposerEntity } from '../lib/composer/types'
import { indexed } from '@shared/indexed'

export function activeReferenceDraft(scopeId: string, tabId?: string) {
  const workspace = useWorkspaceStore.getState()
  const session = useHomeStore.getState().session
  const id = session.kind === 'chat' ? session.chatId : 'draft:' + (session.draftId ?? 'default')
  if (workspace.activeScopeId !== scopeId || id !== scopeId ||
    (tabId !== undefined && indexed(workspace.scopes, scopeId)?.activeId !== tabId)) throw new Error('原标签或对话已变化')
  const draftId = session.kind === 'chat' ? chatDraftId(session.chatId) : 'new-' + (session.draftId ?? 'default')
  const draft = useAttachmentStore.getState().drafts[draftId]
  if (draft?.loaded !== true || draft.composerUnavailable || draft.receipt !== undefined) throw new Error('输入区尚未就绪')
  return { draftId, draft }
}

export interface ConfirmedReference {
  reference: WorkspaceReference
  picture?: File | { attachmentId: string; kind: 'selection' | 'panel'; size: number; mime: string }
}

export async function insertConfirmedReferences(scopeId: string, tabId: string | undefined,
  items: readonly ConfirmedReference[], checkCurrent?: () => void): Promise<string> {
  const before = activeReferenceDraft(scopeId, tabId)
  const status = await window.cogent.getStatus()
  const { draftId, draft } = activeReferenceDraft(scopeId, tabId)
  if (before.draftId !== draftId || before.draft.edit !== draft.edit) throw new Error('输入区已变化，请重新确认引用')
  checkCurrent?.()
  const supported = supportedReferenceSources(status)
  const pictureKeys = referencePictureKeys(draft.entities)
  const imageIds = referenceImageIds(draft.entities)
  const attachments = draft.items.filter(item => item.picture === undefined || pictureKeys.has(item.key) ||
    (item.ref !== undefined && imageIds.has(item.ref.id)))
    .map(item => ({ name: item.name, size: item.size, mime: item.ref?.mime ?? item.mime ?? '' }))
  const pending = items.map(({ reference, picture }) => {
    if (!supported.includes(reference.source.kind)) throw new Error('当前引擎不支持所选引用，请更新引擎')
    if (tabId !== undefined && reference.source.tabId !== tabId) throw new Error('引用原标签已变化')
    if (picture === undefined) return { reference }
    const info = { name: '引用配图.png', size: picture.size, mime: picture instanceof File ? picture.type : picture.mime }
    const issue = attachmentAdmissionIssue(info, attachments)
    if (issue !== undefined) throw new Error(issue)
    attachments.push(info)
    return { reference, picture, pictureKey: crypto.randomUUID() }
  })
  const entities: ComposerEntity[] = pending.map(({ reference, pictureKey }) =>
    ({ kind: 'workspace-reference', id: reference.refId, reference, pictureKey }))
  const verify = (text: string, proposed: readonly ComposerEntity[]) => {
    serializeReferences(text, proposed.map(entity => {
      if (entity.kind !== 'workspace-reference' || entity.pictureKey === undefined || entity.reference.image !== undefined) return entity
      return { ...entity, reference: { ...entity.reference, image: { attachmentId: entity.pictureKey, kind: 'selection' } } }
    }))
  }
  if (!insertComposerEntities(draftId, entities, verify)) throw new Error('请在输入区就绪或输入法组字结束后重试')
  const store = useAttachmentStore.getState()
  for (const { picture, pictureKey } of pending) {
    if (picture === undefined) continue
    const reservation = store.reservePicture(draftId, pictureKey, picture instanceof File ? 'selection' : picture.kind)
    if (reservation === undefined) continue
    if (picture instanceof File) store.importPicture(draftId, reservation, picture)
    else void store.copyPicture(draftId, pictureKey, picture.attachmentId, scopeId)
  }
  return draftId
}
