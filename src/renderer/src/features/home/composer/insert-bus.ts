/**
 * 输入区外部插入总线：MCP Apps 面板的 ui/update-model-context 等外部来源需要往**当前挂载的**输入区追加实体
 *（可见、可删的引用胶囊）。挂载的 ComposerLexicalEditor 绑定插入器；未挂载（空会话 / 切走）时返回 false，
 * 调用方据此提示用户而不伪造成功。
 */
import type { ComposerEntity } from './types'

let inserter: ((entity: ComposerEntity) => boolean) | undefined

/** 由 ComposerLexicalEditor 在挂载期绑定；返回解绑函数 */
export function bindComposerInserter(fn: (entity: ComposerEntity) => boolean): () => void {
  inserter = fn
  return () => { if (inserter === fn) inserter = undefined }
}

/** 追加到输入区末尾；没有挂载的输入区时返回 false */
export function insertComposerEntity(entity: ComposerEntity): boolean {
  return inserter?.(entity) ?? false
}
