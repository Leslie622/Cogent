/** 聊天编辑器 editor-draft 职责模块；公开组件负责节点与插件装配。 */
import type { SendShortcut } from '@/stores/engine'
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isLineBreakNode,
  $isParagraphNode,
  type EditorState,
  type LexicalEditor
} from 'lexical'
import {
  ENTITY_SENTINEL,
  type ComposerEntity
} from '../../../lib/composer/types'
import {
  $createComposerEntityNode,
  $isComposerEntityNode
} from './ComposerEntityNode'
export function isSendKeyEvent(event: KeyboardEvent, shortcut: SendShortcut): boolean {
  if (event.isComposing || event.keyCode === 229) return false
  if (event.key !== 'Enter') return false
  if (shortcut === 'enter') return !event.shiftKey
  if (shortcut === 'shift+enter') return event.shiftKey && !event.ctrlKey
  return event.ctrlKey && !event.shiftKey
}
export function readDraftFromEditorState(editorState: EditorState): { text: string; entities: ComposerEntity[] } {
  let text = ''
  const entities: ComposerEntity[] = []
  editorState.read(() => {
    const root = $getRoot()
    const blocks = root.getChildren()
    blocks.forEach((block, blockIndex) => {
      if (blockIndex > 0) text += '\n'
      if (!$isParagraphNode(block)) {
        text += block.getTextContent().replaceAll(ENTITY_SENTINEL, '')
        return
      }
      for (const child of block.getChildren()) {
        if ($isComposerEntityNode(child)) {
          entities.push(child.getEntity())
          text += ENTITY_SENTINEL
        } else if ($isLineBreakNode(child)) {
          text += '\n'
        } else {
          text += child.getTextContent().replaceAll(ENTITY_SENTINEL, '')
        }
      }
    })
  })
  return { text, entities }
}
export function writeDraftToEditor(editor: LexicalEditor, text: string, entities: readonly ComposerEntity[]): void {
  editor.update(
    () => {
      const root = $getRoot()
      root.clear()
      const paragraph = $createParagraphNode()
      let entityIndex = 0
      let buffer = ''
      const flushBuffer = (): void => {
        if (buffer.length > 0) {
          paragraph.append($createTextNode(buffer))
          buffer = ''
        }
      }
      for (let i = 0;i < text.length;i++) {
        const ch = text[i]
        if (ch === ENTITY_SENTINEL) {
          flushBuffer()
          const entity = entities.at(entityIndex++)
          if (entity !== undefined) paragraph.append($createComposerEntityNode(entity))
        } else if (ch === '\n') {
          flushBuffer()
          paragraph.append($createLineBreakNode())
        } else {
          buffer += ch
        }
      }
      flushBuffer()
      root.append(paragraph)
      paragraph.selectEnd()
    },
    { tag: 'cogent-hydrate' }
  )
}
export function entitiesEqual(a: readonly ComposerEntity[], b: readonly ComposerEntity[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0;i < a.length;i++) {
    const left = a[i]
    const right = b[i]
    if (JSON.stringify(left) !== JSON.stringify(right)) return false
  }
  return true
}