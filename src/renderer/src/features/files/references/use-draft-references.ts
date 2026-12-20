/** 读取当前活动会话草稿的 workspace-reference 列表，供源码/差异查看器回显与删除行内评论。 */
import { useMemo } from 'react'
import type { WorkspaceReference } from '@shared/workspace-context'
import { referenceOf } from '@/lib/composer/references'
import { chatDraftId, useAttachmentStore } from '@/stores/attachments'
import { useHomeStore } from '@/stores/home'

const EMPTY_REFERENCES: WorkspaceReference[] = []

export function useDraftReferences(): { draftId: string; references: WorkspaceReference[] } {
  const session = useHomeStore(state => state.session)
  const draftId = session.kind === 'chat' ? chatDraftId(session.chatId) : 'new-' + (session.draftId ?? 'default')
  const entities = useAttachmentStore(state => state.drafts[draftId]?.entities)
  const references = useMemo(() => {
    if (entities === undefined || entities.length === 0) return EMPTY_REFERENCES
    const list: WorkspaceReference[] = []
    for (const entity of entities) {
      const ref = referenceOf(entity)
      if (ref !== undefined) list.push(ref)
    }
    return list
  }, [entities])
  return { draftId, references }
}
