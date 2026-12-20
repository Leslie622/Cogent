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
    {sessionId !== undefined && group !== undefined && group.length > 1 &&
      <FileReferenceGroup entries={group} initialId={reference.refId} scopeId={sessionId} />}
    {sessionId !== undefined && <div><Button size="xs" variant="outline" onClick={() => void reuse()}>再次引用</Button></div>}
    {error !== undefined && <p role="alert" className="text-destructive">{error}</p>}
  </ReferencePreview>
}

function FileReferenceGroup({ entries, initialId, scopeId }: {
  entries: WorkspaceReference[]; initialId: string; scopeId: string
}) {
  const [selected, setSelected] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const current = useRef<AbortController | null>(null)
  useEffect(() => () => current.current?.abort(), [])
  const leave = () => {
    current.current?.abort()
    current.current = null
    setSelected(undefined)
    setBusy(false)
    setError(undefined)
  }
  const visit = async (index: number) => {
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
  return <div className="flex flex-col gap-1">
    {selected === undefined ? <div>
      <Button size="xs" variant="outline" disabled={busy}
        onClick={() => void visit(entries.findIndex(item => item.refId === initialId))}>一起查看</Button>
    </div> : <>
      <p role="status" className="text-xs">第 {selected + 1} / {entries.length} 处 · {entries.at(selected)?.source.anchor}</p>
      <div className="flex flex-wrap gap-1">
        <Button size="xs" variant="outline" disabled={busy || selected === 0} onClick={() => void visit(selected - 1)}>上一处</Button>
        <Button size="xs" variant="outline" disabled={busy || selected === entries.length - 1} onClick={() => void visit(selected + 1)}>下一处</Button>
        <Button size="xs" variant="ghost" onClick={leave}>退出一起查看</Button>
      </div>
    </>}
    {error !== undefined && <p role="alert" className="text-destructive">{error}</p>}
  </div>
}
