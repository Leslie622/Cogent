/** 引用在草稿实体和提交正文之间双向转换，旧面板实体保留原摘录。 */
import { parseReferenceInput, referenceTextSegments, type ReferenceInput, type WorkspaceReference } from '@shared/workspace-context'
import { composerEntityText, ENTITY_SENTINEL, type ComposerEntity } from './types'

export function referenceOf(entity: ComposerEntity): WorkspaceReference | undefined {
  if (entity.kind === 'workspace-reference') return entity.reference
  if (entity.kind === 'context-ref') return {
    refId: entity.id, label: entity.label || entity.server, capturedAt: 0, excerpt: entity.content,
    source: { kind: 'mcp-app', server: entity.server, resourceLabel: entity.label || entity.server, anchor: entity.anchor }
  }
}

export const referencePlainText = (reference: WorkspaceReference): string =>
  [`〔${reference.label}${reference.source.anchor ? ' · ' + reference.source.anchor : ''}〕`, reference.note, reference.excerpt]
    .filter(value => value).join('\n')

export function referenceTabIds(entities: readonly ComposerEntity[]): string[] {
  return entities.flatMap(entity => referenceOf(entity)?.source.tabId ?? [])
}

export function referenceImageIds(entities: readonly ComposerEntity[]): Set<string> {
  return new Set(entities.flatMap(entity => referenceOf(entity)?.image?.attachmentId ?? []))
}

export function referencePictureKeys(entities: readonly ComposerEntity[]): Set<string> {
  return new Set(entities.flatMap(entity => entity.kind === 'workspace-reference' && entity.pictureKey !== undefined ? [entity.pictureKey] : []))
}

export function plainComposerText(raw: string, entities: readonly ComposerEntity[]): string {
  let index = 0
  return raw.replaceAll(ENTITY_SENTINEL, () => {
    const entity = entities.at(index++)
    if (entity === undefined) return ''
    const reference = referenceOf(entity)
    return reference === undefined ? composerEntityText(entity) : referencePlainText(reference)
  })
}

export function serializeReferences(raw: string, entities: readonly ComposerEntity[]) {
  let index = 0
  let text = ''
  const items: ReferenceInput['items'] = []
  for (const part of raw.split(ENTITY_SENTINEL)) {
    if (index > 0) {
      const entity = entities.at(index - 1)
      if (entity !== undefined) {
        const reference = referenceOf(entity)
        if (reference !== undefined) items.push({ ...reference, at: text.length })
        else if (entity.kind === 'mcp-resource' || entity.kind === 'mcp-prompt') text += composerEntityText(entity)
      }
    }
    text += part
    index++
  }
  if (index - 1 !== entities.length) throw new Error('输入区实体与正文不一致，请重新打开草稿')
  if (items.length === 0) return { text: text.trim() }
  const references = parseReferenceInput({ version: 1, items }, text)
  if (references === undefined) throw new Error('引用格式错误或超过每条消息的 16 条 / 64 KiB 上限')
  return { text, references }
}

export function restoreReferences(text: string, references: ReferenceInput | undefined, fresh = false) {
  const entities: ComposerEntity[] = []
  const raw = referenceTextSegments(text, references).map(part => {
    if (typeof part === 'string') return part
    const { at: _at, ...reference } = part
    const refId = fresh ? crypto.randomUUID() : reference.refId
    entities.push({ kind: 'workspace-reference', id: refId, reference: { ...reference, refId } })
    return ENTITY_SENTINEL
  }).join('')
  return { text: raw, entities }
}

export function removeReferenceFromDraft(raw: string, entities: readonly ComposerEntity[], id: string) {
  let index = 0
  const text = raw.replaceAll(ENTITY_SENTINEL, () => entities[index++]?.id === id ? '' : ENTITY_SENTINEL)
  return { text, entities: entities.filter(entity => entity.id !== id) }
}
