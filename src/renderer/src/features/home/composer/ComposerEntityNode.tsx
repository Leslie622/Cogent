/**
 * Lexical 行内原子实体节点（技能 / 命令）及复用的实体芯片呈现件。
 * 输入区（ComposerLexicalEditor）与历史消息气泡（MessageRow）共用 EntityChip，视觉同源。
 */
import { createContext, useContext, useState, type ReactElement } from 'react'
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import {
  $applyNodeReplacement,
  $getNodeByKey,
  $isParagraphNode,
  $isTextNode,
  HISTORY_PUSH_TAG,
  SKIP_DOM_SELECTION_TAG,
  DecoratorNode,
  type DOMExportOutput,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread
} from 'lexical'
import { IconDatabase, IconPlug, IconQuote, IconTerminal2, IconWand } from '@tabler/icons-react'
import { cn } from 'cn'
import { composerEntityText, ENTITY_SENTINEL, type ComposerEntity } from '../../../lib/composer/types'
import { referenceOf, referencePlainText } from '@/lib/composer/references'
import { startReferenceDrag } from '@/lib/composer/reference-drag'
import { retryReferencePicture } from '@/lib/workspace-context/reference-source'
import { unwrapIpcError } from '@/lib/ipc'
import { useAttachmentStore } from '@/stores/attachments'
import { ReferencePreview } from '@/components/agent/reference-preview'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { referenceNeedsPicture, REFERENCE_LIMIT, type WorkspaceReference } from '@shared/workspace-context'

export const ComposerDraftContext = createContext<{ draftId: string; scopeId?: string }>({ draftId: '' })

function ComposerReference({ nodeKey, entity, reference }: { nodeKey: NodeKey; entity: ComposerEntity; reference: WorkspaceReference }) {
  const [editor] = useLexicalComposerContext()
  const { draftId, scopeId } = useContext(ComposerDraftContext)
  const [error, setError] = useState<string>()
  const pictureKey = entity.kind === 'workspace-reference' ? entity.pictureKey : undefined
  const item = useAttachmentStore(state => state.drafts[draftId]?.items.find(item => item.key === pictureKey ||
    (reference.image !== undefined && item.ref?.id === reference.image.attachmentId)))
  const image = item?.ref?.id ?? reference.image?.attachmentId
  const region = referenceNeedsPicture(reference.source)
  const pictureStatus = pictureKey === undefined ? undefined : item?.status === 'ready' ? undefined :
    item?.status === 'error' ? item.error ?? '配图不可用' : item === undefined ? '配图未完成' : '正在准备配图…'
  const update = (edit: (node: ComposerEntityNode) => void, push = true): void => {
    if (!editor.isEditable()) return
    editor.update(() => {
      const node = $getNodeByKey(nodeKey)
      if ($isComposerEntityNode(node) && node.isAttached()) edit(node)
    }, { tag: push ? [HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG] : SKIP_DOM_SELECTION_TAG, discrete: true })
  }
  const move = (direction: -1 | 1): void => update(node => {
    let sibling = direction < 0 ? node.getPreviousSibling() : node.getNextSibling()
    // 插入引用时带一个空格，移动一步需要跨过它，才能交换相邻的引用。
    while ($isTextNode(sibling) && sibling.getTextContent().trim() === '') {
      sibling = direction < 0 ? sibling.getPreviousSibling() : sibling.getNextSibling()
    }
    if (sibling !== null) {
      if (direction < 0) sibling.insertBefore(node)
      else sibling.insertAfter(node)
      return
    }
    const parent = node.getParent()
    const adjacent = direction < 0 ? parent?.getPreviousSibling() : parent?.getNextSibling()
    if (!$isParagraphNode(adjacent)) return
    const first = adjacent.getFirstChild()
    if (direction > 0 && first !== null) first.insertBefore(node)
    else adjacent.append(node)
  })
  const changeNote = (note: string) => update(node => {
    const current = node.getEntity()
    const value = referenceOf(current)
    if (value === undefined) return
    node.setEntity({ kind: 'workspace-reference', id: value.refId, pictureKey, reference: { ...value, note: note || undefined } })
  }, false)
  const retry = (fallback = false) => {
    if (scopeId !== undefined) void retryReferencePicture(scopeId, reference, fallback ? 'panel' : item?.picture)
      .then(() => setError(undefined), cause => setError(unwrapIpcError(cause)))
  }
  return <ReferencePreview reference={reference} image={image} scopeId={scopeId} pictureStatus={pictureStatus}
    onDragStart={event => {
      if (!editor.isEditable()) { event.preventDefault(); return }
      startReferenceDrag(editor, nodeKey, event.nativeEvent, referencePlainText(reference))
      event.stopPropagation()
    }}
    actions={<>
      <Button size="xs" variant="outline" onClick={() => move(-1)}>前移</Button>
      <Button size="xs" variant="outline" onClick={() => move(1)}>后移</Button>
      {!region && (pictureKey !== undefined || image !== undefined) && <Button size="xs" variant="outline" onClick={() => update(node => {
        const current = referenceOf(node.getEntity())
        if (current !== undefined) node.setEntity({ kind: 'workspace-reference', id: current.refId, reference: { ...current, image: undefined } })
      })}>{image === undefined ? '只保留引用' : '移除配图'}</Button>}
      {reference.source.kind === 'office' && pictureKey !== undefined && (item?.status === 'error' || item === undefined) && <>
        <Button size="xs" variant="outline" onClick={() => retry()}>重试配图</Button>
        <Button size="xs" variant="outline" onClick={() => retry(true)}>附当前面板画面</Button>
      </>}
      {(reference.source.kind === 'web' || reference.source.kind === 'file') && pictureKey !== undefined && item?.status === 'error' &&
        <Button size="xs" variant="outline" onClick={() => useAttachmentStore.getState().retry(draftId, pictureKey)}>重试导入配图</Button>}
      <Button size="xs" variant="ghost" className="ml-auto text-muted-foreground hover:text-destructive" onClick={() => update(node => node.remove())}>移除引用</Button>
    </>}>
    <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
      说明
      <div className="rounded-lg border border-input bg-background">
        <Textarea
          data-slot="input-group-control"
          className="min-h-16 resize-y border-0 bg-transparent px-2.5 py-2 text-sm font-normal text-foreground shadow-none focus-visible:ring-0"
          placeholder="补充说明（可选）…"
          value={reference.note ?? ''} maxLength={REFERENCE_LIMIT.note} onChange={event => changeNote(event.target.value)} />
      </div>
    </label>
    {error !== undefined && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </ReferencePreview>
}

export function EntityChip({
  kind,
  name,
  className
}: {
  kind: ComposerEntity['kind']
  name: string
  className?: string
}) {
  const isSkill = kind === 'skill'
  return (
    <span
      data-entity-chip={kind}
      data-entity-name={name}
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 align-baseline text-sm leading-snug font-medium select-none',
        isSkill
          ? 'bg-violet-500/12 text-violet-600 dark:bg-violet-400/16 dark:text-violet-300'
          : 'bg-primary/10 font-mono text-primary dark:bg-primary/18',
        className
      )}
    >
      {kind === 'context-ref' ? <IconQuote className="size-3.5 shrink-0" /> : kind === 'mcp-resource' ? <IconDatabase className="size-3.5 shrink-0" /> : kind === 'mcp-prompt' ? <IconPlug className="size-3.5 shrink-0" /> : isSkill ? (
        <IconWand className="size-3.5 shrink-0 stroke-[2]" />
      ) : (
        <IconTerminal2 className="size-3.5 shrink-0 stroke-[2]" />
      )}
      <span>{isSkill || kind === 'context-ref' ? name : kind === 'mcp-resource' ? `@${name}` : kind === 'mcp-prompt' ? `/mcp:${name}` : `/${name}`}</span>
    </span>
  )
}

export type SerializedComposerEntityNode = Spread<
  {
    entity: ComposerEntity
  },
  SerializedLexicalNode
>

export class ComposerEntityNode extends DecoratorNode<ReactElement> {
  __entity: ComposerEntity

  static getType(): string {
    return 'composer-entity'
  }

  static clone(node: ComposerEntityNode): ComposerEntityNode {
    return new ComposerEntityNode(node.__entity, node.__key)
  }

  static importJSON(serializedNode: SerializedComposerEntityNode): ComposerEntityNode {
    return $createComposerEntityNode(serializedNode.entity)
  }

  constructor(entity: ComposerEntity, key?: NodeKey) {
    super(key)
    this.__entity = entity
  }

  exportJSON(): SerializedComposerEntityNode {
    return {
      type: 'composer-entity',
      version: 1,
      entity: this.__entity
    }
  }

  createDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'inline-block mx-0.5 max-w-full align-baseline'
    span.setAttribute('data-lexical-entity', this.__entity.kind)
    const entity = this.__entity
    span.setAttribute('data-lexical-entity-name', entity.kind === 'workspace-reference' ? entity.reference.label :
      entity.kind === 'context-ref' ? entity.label : entity.name)
    return span
  }

  updateDOM(): false {
    return false
  }

  exportDOM(): DOMExportOutput {
    const span = document.createElement('span')
    span.textContent = composerEntityText(this.__entity)
    return { element: span }
  }

  isInline(): true {
    return true
  }

  isIsolated(): true {
    return true
  }

  isKeyboardSelectable(): true {
    return true
  }

  getTextContent(): string {
    return ENTITY_SENTINEL
  }

  getEntity(): ComposerEntity {
    return this.getLatest().__entity
  }

  setEntity(entity: ComposerEntity): void {
    this.getWritable().__entity = entity
  }

  decorate(): ReactElement {
    const entity = this.__entity
    if (entity.kind === 'workspace-reference') return <ComposerReference nodeKey={this.getKey()} entity={entity} reference={entity.reference} />
    if (entity.kind === 'context-ref') {
      const reference = referenceOf(entity)!
      return <ComposerReference nodeKey={this.getKey()} entity={entity} reference={reference} />
    }
    return <EntityChip kind={entity.kind} name={entity.kind === 'mcp-resource' || entity.kind === 'mcp-prompt' ? entity.server + ':' + entity.name : entity.name} />
  }
}

export function $createComposerEntityNode(entity: ComposerEntity): ComposerEntityNode {
  return $applyNodeReplacement(new ComposerEntityNode(entity))
}

export function $isComposerEntityNode(node: LexicalNode | null | undefined): node is ComposerEntityNode {
  return node instanceof ComposerEntityNode
}
