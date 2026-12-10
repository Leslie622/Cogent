/**
 * 输入区外部聚焦总线：回退回填后把焦点交回当前挂载的编辑器。
 * 与 insert-bus 同形（挂载期绑定、卸载解绑）；草稿身份不同则不抢焦点 ——
 * 用户已经切到别的会话时，回填仍写进原会话草稿，但焦点留在当前输入区。
 */
let mounted: { draftId: string; focus: () => void } | undefined

/** 由 ComposerLexicalEditor 的控制器在挂载期绑定；返回解绑函数 */
export function bindComposerFocus(draftId: string, focus: () => void): () => void {
  mounted = { draftId, focus }
  return () => { if (mounted?.focus === focus) mounted = undefined }
}

/** 聚焦指定草稿的输入区；未挂载或当前是别的草稿返回 false */
export function focusComposer(draftId: string): boolean {
  if (mounted?.draftId !== draftId) return false
  mounted.focus()
  return true
}
