/**
 * 输入区外部插入/移除入口。来源核对当前工作区，再凭草稿身份操作正在挂载的编辑器。
 */
import type { ComposerEntity } from './types'

export type VerifyInsertion = (text: string, entities: readonly ComposerEntity[]) => void
type Inserter = (entities: readonly ComposerEntity[], verify?: VerifyInsertion) => boolean
type Remover = (refId: string) => boolean
const inserters = new Map<string, Inserter>()
const removers = new Map<string, Remover>()

/** 由 ComposerLexicalEditor 在挂载期绑定；返回解绑函数 */
export function bindComposerInserter(draftId: string, insert: Inserter): () => void {
  inserters.set(draftId, insert)
  return () => { if (inserters.get(draftId) === insert) inserters.delete(draftId) }
}

/** 由 ComposerController 在挂载期绑定，支持查看器内删除已提交评论时同步移除芯片 */
export function bindComposerRemover(draftId: string, remove: Remover): () => void {
  removers.set(draftId, remove)
  return () => { if (removers.get(draftId) === remove) removers.delete(draftId) }
}

/** 插入当前光标，失焦时使用编辑器中的选区或末尾。 */
export function insertComposerEntity(draftId: string, entity: ComposerEntity): boolean {
  return insertComposerEntities(draftId, [entity])
}

export function insertComposerEntities(draftId: string, entities: readonly ComposerEntity[], verify?: VerifyInsertion): boolean {
  return entities.length > 0 && (inserters.get(draftId)?.(entities, verify) ?? false)
}

export function removeComposerReference(draftId: string, refId: string): boolean {
  return removers.get(draftId)?.(refId) ?? false
}
