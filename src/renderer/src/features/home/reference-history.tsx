/** 历史材料按真实正文偏移呈现，再次引用只复用当前会话的原件。 */
import { useState } from 'react'
import type { WorkspaceReference } from '@shared/workspace-context'
import { Button } from '@/components/ui/button'
import { ReferencePreview } from '@/components/agent/reference-preview'
import { insertComposerEntity } from '@/lib/composer/insert-bus'
import { unwrapIpcError } from '@/lib/ipc'
import { chatDraftId, useAttachmentStore } from '@/stores/attachments'
import { useHomeStore } from '@/stores/home'
import { useSearchStore } from '@/stores/search'

export function HistoryReference({ reference, sessionId, entryId }: { reference: WorkspaceReference; sessionId?: string; entryId?: string }) {
  const [error, setError] = useState<string>()
  const openRequest = useSearchStore(({ target }) => target?.sessionId === sessionId && target !== null &&
    target.hit.anchor.sourceId === entryId && target.hit.anchor.referenceId === reference.refId ? target.serial : undefined)
  const reuse = async () => {
    const session = useHomeStore.getState().session
    if (sessionId === undefined || session.kind !== 'chat' || session.chatId !== sessionId) return
    const draftId = chatDraftId(sessionId), refId = crypto.randomUUID()
    const image = reference.image
    const pictureKey = image === undefined ? undefined : crypto.randomUUID()
    try {
      if (useAttachmentStore.getState().drafts[draftId]?.composerUnavailable) throw new Error('请先恢复当前草稿')
      if (!insertComposerEntity(draftId, { id: refId, kind: 'workspace-reference', pictureKey, reference: { ...reference, refId, image: undefined } }))
        throw new Error('输入区尚未就绪')
      if (image !== undefined && pictureKey !== undefined) {
        const store = useAttachmentStore.getState()
        if (store.reservePicture(draftId, pictureKey, image.kind)) await store.copyPicture(draftId, pictureKey, image.attachmentId, sessionId)
      }
      setError(undefined)
    } catch (cause) { setError(unwrapIpcError(cause)) }
  }
  return <ReferencePreview reference={reference} scopeId={sessionId} image={reference.image?.attachmentId} openRequest={openRequest}>
    {reference.note && <p className="whitespace-pre-wrap">{reference.note}</p>}
    {sessionId !== undefined && <div><Button size="xs" variant="outline" onClick={() => void reuse()}>再次引用</Button></div>}
    {error !== undefined && <p role="alert" className="text-destructive">{error}</p>}
  </ReferencePreview>
}
