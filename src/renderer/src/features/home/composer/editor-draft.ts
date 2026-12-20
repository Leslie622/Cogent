/** 聊天编辑器 editor-draft 职责模块；公开组件负责节点与插件装配。 */
import type { SendShortcut } from '@/stores/engine'
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isLineBreakNode,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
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
  return editorState.read(() => $readDraft())
}

/** 投影普通外部插入，使用与 readDraft 相同的 UTF-16 偏移和实体顺序。 */
export function $readDraft(insertion?: readonly ComposerEntity[]): { text: string; entities: ComposerEntity[] } {
  let text = ''
  const entities: ComposerEntity[] = []
  const root = $getRoot()
  const blocks = root.getChildren()
  const selection = insertion === undefined ? null : $getSelection()
  const focus = $isRangeSelection(selection) ? selection.focus : null
  const projection = { inserted: false }
  const insert = () => {
    if (insertion === undefined) return
    text += (ENTITY_SENTINEL + ' ').repeat(insertion.length)
    entities.push(...insertion)
    projection.inserted = true
  }
  blocks.forEach((block, blockIndex) => {
    if (blockIndex > 0) text += '\n'
    if (!$isParagraphNode(block)) {
      text += block.getTextContent().replaceAll(ENTITY_SENTINEL, '')
      return
    }
    block.getChildren().forEach((child, index) => {
      if (focus?.key === block.getKey() && focus.offset === index) insert()
      if ($isComposerEntityNode(child)) {
        entities.push(child.getEntity())
        text += ENTITY_SENTINEL
      } else if ($isLineBreakNode(child)) text += '\n'
      else {
        const value = child.getTextContent()
        if (focus?.key === child.getKey() && $isTextNode(child)) {
          text += value.slice(0, focus.offset).replaceAll(ENTITY_SENTINEL, '')
          insert()
          text += value.slice(focus.offset).replaceAll(ENTITY_SENTINEL, '')
        } else text += value.replaceAll(ENTITY_SENTINEL, '')
      }
    })
    if (focus?.key === block.getKey() && focus.offset === block.getChildrenSize()) insert()
  })
  if (!projection.inserted && insertion !== undefined) {
    if (blocks.length > 0 && !$isParagraphNode(blocks.at(-1))) text += '\n'
    insert()
  }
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
