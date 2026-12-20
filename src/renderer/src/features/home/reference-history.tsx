/** 历史材料按真实正文偏移呈现，再次引用只复用当前会话的原件。 */
import { useEffect, useRef, useState } from 'react'
import type { WorkspaceReference } from '@shared/workspace-context'
import { Button } from '@/components/ui/button'
import { ReferencePreview } from '@/components/agent/reference-preview'
import { insertComposerEntity } from '@/lib/composer/insert-bus'
import { unwrapIpcError } from '@/lib/ipc'
import { chatDraftId, useAttachmentStore } from '@/stores/attachments'
import { useHomeStore } from '@/stores/home'
import { useSearchStore } from '@/stores/search'
import { sameQuotedFile } from '@/lib/files/reference-navigation'
import { revealReference } from '@/lib/workspace-context/reference-source'

export function HistoryReference({ reference, allReferences, sessionId, entryId }: {
  reference: WorkspaceReference; allReferences?: WorkspaceReference[]; sessionId?: string; entryId?: string
}) {
  const [error, setError] = useState<string>()
  const openRequest = useSearchStore(({ target }) => target?.sessionId === sessionId && target !== null &&
    target.hit.anchor.sourceId === entryId && target.hit.anchor.referenceId === reference.refId ? target.serial : undefined)
  const { source } = reference
  const group = source.kind === 'file' ? allReferences?.filter(item => sameQuotedFile(source, item.source)) : undefined
  const groupView = useFileReferenceGroup(group ?? [], reference.refId, sessionId)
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
  const showGroup = sessionId !== undefined && group !== undefined && group.length > 1
  const actions = sessionId === undefined ? undefined : <>
    {showGroup && (groupView.selected === undefined ? (
      <Button size="xs" variant="outline" disabled={groupView.busy}
        onClick={() => void groupView.visit(group.findIndex(item => item.refId === reference.refId))}>一起查看</Button>
    ) : <>
      <Button size="xs" variant="outline" disabled={groupView.busy || groupView.selected === 0} onClick={() => void groupView.visit(groupView.selected! - 1)}>上一处</Button>
      <Button size="xs" variant="outline" disabled={groupView.busy || groupView.selected === group.length - 1} onClick={() => void groupView.visit(groupView.selected! + 1)}>下一处</Button>
      <Button size="xs" variant="ghost" onClick={groupView.leave}>退出一起查看</Button>
    </>)}
    <Button size="xs" variant="outline" onClick={() => void reuse()}>再次引用</Button>
  </>
  return <ReferencePreview reference={reference} scopeId={sessionId} image={reference.image?.attachmentId} openRequest={openRequest} actions={actions}>
    {reference.note && <p className="text-sm whitespace-pre-wrap">{reference.note}</p>}
    {showGroup && groupView.selected !== undefined &&
      <p role="status" className="text-xs text-muted-foreground">第 {groupView.selected + 1} / {group.length} 处 · {group.at(groupView.selected)?.source.anchor}</p>}
    {groupView.error !== undefined && <p role="alert" className="text-xs text-destructive">{groupView.error}</p>}
    {error !== undefined && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </ReferencePreview>
}

function useFileReferenceGroup(entries: WorkspaceReference[], initialId: string, scopeId: string | undefined) {
  const [selected, setSelected] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const current = useRef<AbortController | null>(null)
  useEffect(() => () => current.current?.abort(), [])
  useEffect(() => { setSelected(undefined); setError(undefined) }, [initialId])
  const leave = () => {
    current.current?.abort()
    current.current = null
    setSelected(undefined)
    setBusy(false)
    setError(undefined)
  }
  const visit = async (index: number) => {
    if (scopeId === undefined) return
    const item = entries.at(index)
    if (item === undefined || index < 0) return
    current.current?.abort()
    const operation = new AbortController()
    current.current = operation
    setBusy(true)
    setError(undefined)
    try {
      await revealReference(scopeId, item, { together: entries, lifetime: operation.signal })
      if (!operation.signal.aborted) setSelected(index)
    } catch (cause) {
      if (!operation.signal.aborted) setError(unwrapIpcError(cause))
    } finally {
      if (current.current === operation) setBusy(false)
    }
  }
  return { selected, busy, error, visit, leave }
}
