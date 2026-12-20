/** 主壳和界面共用的工作区展示与提交契约。 */
export {
  WORKSPACE_SUMMARY_LIMIT, WORKSPACE_PAGE_LIMIT, workspaceJsonBytes,
  type DesktopSubmitInput, type WorkspaceStatus, type WorkspaceStatusPage, type WorkspaceStatusTab
} from '../protocol'
export { ENTITY_SENTINEL, isComposerEntity, isDraftSendReceipt, type ComposerEntity, type InsertedCommandName, type ComposerDraft,
  type DraftPictureKind, type DraftSendReceipt } from '../protocol'
export {
  isWorkspaceId, parseReferenceInput, parseReferenceRegion, parseWorkspaceReference, referenceTextSegments, REFERENCE_LIMIT,
  diffReferenceAnchor, fileReferenceAnchor, parseFileReferenceTarget, referenceNeedsPicture, supportedReferenceSources,
  type WorkspaceReference, type ReferenceInput, type ReferenceSource, type ReferenceRegion, type WorkspaceReferenceKind,
  type FileReferenceSource, type DiffReferenceSource, type TextReferenceTarget, type RegionReferenceTarget, type SheetReferenceTarget,
  type SheetCellValue, type SheetInspection
} from '../protocol'

export function isWorkspacePanelOpen(visible: boolean, collapsed: boolean, autoCollapsed: boolean): boolean {
  return visible && !collapsed && !autoCollapsed
}
