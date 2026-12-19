/** 拖动身份只存在于同一编辑器挂载期。跨编辑器仅接收纯文字。 */
import type { LexicalEditor, NodeKey } from 'lexical'

const dragState = new WeakMap<LexicalEditor, { token: string; key: NodeKey }>()
export const REFERENCE_DRAG_FORMAT = 'application/x-cogent-composer-reference'

export function startReferenceDrag(editor: LexicalEditor, key: NodeKey, event: DragEvent, text: string): void {
  const data = event.dataTransfer
  if (data === null) return
  const token = crypto.randomUUID()
  dragState.set(editor, { token, key })
  data.effectAllowed = 'copyMove'
  data.setData(REFERENCE_DRAG_FORMAT, token)
  data.setData('text/plain', text)
}

export function takeReferenceDrag(editor: LexicalEditor, event: DragEvent): NodeKey | undefined {
  const drag = dragState.get(editor)
  if (drag === undefined || event.dataTransfer?.getData(REFERENCE_DRAG_FORMAT) !== drag.token) return
  dragState.delete(editor)
  return drag.key
}
