/**
 * 输入区外部插入入口。来源核对当前工作区，再凭草稿身份插入正在挂载的编辑器。
 */
import type { ComposerEntity } from './types'

export type VerifyInsertion = (text: string, entities: readonly ComposerEntity[]) => void
type Inserter = (entities: readonly ComposerEntity[], verify?: VerifyInsertion) => boolean
const inserters = new Map<string, Inserter>()

/** 由 ComposerLexicalEditor 在挂载期绑定；返回解绑函数 */
export function bindComposerInserter(draftId: string, insert: Inserter): () => void {
  inserters.set(draftId, insert)
  return () => { if (inserters.get(draftId) === insert) inserters.delete(draftId) }
}

/** 插入当前光标，失焦时使用编辑器中的选区或末尾。 */
export function insertComposerEntity(draftId: string, entity: ComposerEntity): boolean {
  return insertComposerEntities(draftId, [entity])
}

export function insertComposerEntities(draftId: string, entities: readonly ComposerEntity[], verify?: VerifyInsertion): boolean {
  return entities.length > 0 && (inserters.get(draftId)?.(entities, verify) ?? false)
}
