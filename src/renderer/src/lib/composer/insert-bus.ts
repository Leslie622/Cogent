/**
 * 输入区外部插入入口。来源核对当前工作区，再凭草稿身份插入正在挂载的编辑器。
 */
import type { ComposerEntity } from './types'

type Inserter = (entities: readonly ComposerEntity[]) => boolean
const inserters = new Map<string, Inserter>()

/** 由 ComposerLexicalEditor 在挂载期绑定；返回解绑函数 */
export function bindComposerInserter(draftId: string, insert: Inserter): () => void {
  inserters.set(draftId, insert)
  return () => { if (inserters.get(draftId) === insert) inserters.delete(draftId) }
}

/** 追加到输入区末尾；没有挂载的输入区时返回 false */
export function insertComposerEntity(draftId: string, entity: ComposerEntity): boolean {
  return insertComposerEntities(draftId, [entity])
}

export function insertComposerEntities(draftId: string, entities: readonly ComposerEntity[]): boolean {
  return entities.length > 0 && (inserters.get(draftId)?.(entities) ?? false)
}
