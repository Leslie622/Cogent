/** 可恢复的输入区内容。哨兵对应有序实体，不保存编辑器对象。 */
import { isReferenceImageId, parseWorkspaceReference, type WorkspaceReference } from './references'
import { isWorkspaceId, workspaceJsonBytes } from './status'

export const ENTITY_SENTINEL = '\uFFFC'
export type InsertedCommandName = 'compact' | 'continue' | 'init'

export type ComposerEntity =
  | { id: string; kind: 'skill'; name: string; scope: 'user' | 'project' | 'bundled'; eco?: boolean; pluginId?: string; ref?: string }
  | { id: string; kind: 'command'; name: InsertedCommandName; mode: 'standalone' | 'prompt' }
  | { id: string; kind: 'mcp-resource'; name: string; server: string; uri: string }
  | { id: string; kind: 'mcp-prompt'; name: string; server: string; arguments?: Record<string, string> }
  | { id: string; kind: 'context-ref'; label: string; server: string; resourceUri: string; anchor?: string; content: string }
  | { id: string; kind: 'workspace-reference'; reference: WorkspaceReference; pictureKey?: string }

export type DraftPictureKind = NonNullable<WorkspaceReference['image']>['kind']
export interface DraftPicture { key: string; kind: DraftPictureKind; attachmentId?: string }
export interface DraftSendReceipt { sessionId: string; inputId: string; edit: number; attachmentIds: string[] }
export interface ComposerDraft {
  version: 1
  revision: number
  entities: ComposerEntity[]
  pictures?: DraftPicture[]
  receipt?: DraftSendReceipt
}

export function isComposerEntity(value: unknown): value is ComposerEntity {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<ComposerEntity>
  if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 100) return false
  switch (item.kind) {
    case 'skill':
      return typeof item.name === 'string' && item.name.length > 0 &&
        (item.scope === 'user' || item.scope === 'project' || item.scope === 'bundled') &&
        (item.eco === undefined || typeof item.eco === 'boolean') &&
        (item.pluginId === undefined || typeof item.pluginId === 'string') &&
        (item.ref === undefined || typeof item.ref === 'string')
    case 'command':
      return (item.name === 'compact' || item.name === 'continue' || item.name === 'init') &&
        (item.mode === 'standalone' || item.mode === 'prompt')
    case 'mcp-resource':
      return typeof item.name === 'string' && item.name !== '' && typeof item.server === 'string' && item.server !== '' &&
        typeof item.uri === 'string' && item.uri !== ''
    case 'context-ref':
      return typeof item.label === 'string' && typeof item.server === 'string' && typeof item.resourceUri === 'string' &&
        typeof item.content === 'string' && (item.anchor === undefined || typeof item.anchor === 'string')
    case 'workspace-reference':
      return item.id === parseWorkspaceReference(item.reference)?.refId &&
        (item.pictureKey === undefined || isReferenceImageId(item.pictureKey))
    case 'mcp-prompt': {
      const args: unknown = item.arguments
      return typeof item.name === 'string' && item.name !== '' && typeof item.server === 'string' && item.server !== '' &&
        (args === undefined || (typeof args === 'object' && args !== null &&
          !Array.isArray(args) && Object.values(args).every(value => typeof value === 'string')))
    }
    default: return false
  }
}

export function isDraftSendReceipt(value: unknown): value is DraftSendReceipt {
  if (typeof value !== 'object' || value === null) return false
  const receipt = value as Partial<DraftSendReceipt>
  return isWorkspaceId(receipt.sessionId) && isWorkspaceId(receipt.inputId) && typeof receipt.edit === 'number' &&
    Number.isSafeInteger(receipt.edit) && receipt.edit >= 0 && Array.isArray(receipt.attachmentIds) &&
    receipt.attachmentIds.every(isReferenceImageId)
}

export function parseComposerDraft(value: unknown, text: string, attachmentIds: readonly string[]): ComposerDraft | undefined {
  if (typeof value !== 'object' || value === null) return
  const data = value as Partial<ComposerDraft>
  if (data.version !== 1 || typeof data.revision !== 'number' || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
      !Array.isArray(data.entities) || !data.entities.every(isComposerEntity) ||
      text.split(ENTITY_SENTINEL).length - 1 !== data.entities.length ||
      (data.receipt !== undefined && !isDraftSendReceipt(data.receipt))) return
  const pictures: DraftPicture[] = []
  if (data.pictures !== undefined) {
    if (!Array.isArray(data.pictures)) return
    for (const raw of data.pictures as unknown[]) {
      if (typeof raw !== 'object' || raw === null) return
      const picture = raw as Partial<Record<keyof DraftPicture, unknown>>
      if (!isReferenceImageId(picture.key) || (picture.kind !== 'selection' && picture.kind !== 'panel') ||
          pictures.some(other => other.key === picture.key ||
            (picture.attachmentId !== undefined && other.attachmentId === picture.attachmentId)) ||
          (picture.attachmentId !== undefined &&
            (!isReferenceImageId(picture.attachmentId) || !attachmentIds.includes(picture.attachmentId)))) return
      pictures.push({ key: picture.key, kind: picture.kind, attachmentId: picture.attachmentId })
    }
  }
  const result: ComposerDraft = {
    version: 1, revision: data.revision, entities: data.entities,
    ...(pictures.length > 0 && { pictures }), ...(data.receipt !== undefined && { receipt: data.receipt })
  }
  if (workspaceJsonBytes(result) <= 1024 * 1024) return result
}
