/** 办公文档的只读结构投影；Host worker 解析，MCP 与离线面板共用 1-based 锚点。 */
import type { ReferenceRegion } from '../protocol'
export { spreadsheetColumnName as columnName } from '../protocol'

export const OFFICE_REFERENCE_TOOL = 'cogent_office_reference'
export const OFFICE_VIEW_REPORT_TOOL = 'report_view'
export const SHEET_INSPECTION_MAX_BYTES = 25 * 1024 * 1024
export const supportsSheetInspection = (name: string, size: number): boolean =>
  /\.(xlsx|xlsm)$/i.test(name) && size <= SHEET_INSPECTION_MAX_BYTES
export type OfficePictureKind = 'selection' | 'panel'
export interface OfficeCaptureRect { x: number; y: number; width: number; height: number }
export interface OfficeReferenceSelection {
  viewId: string
  version: string
  anchor: string
  excerpt: string
  region?: ReferenceRegion
  picture?: OfficePictureKind
  layout?: {
    revision: number
    viewportWidth: number
    viewportHeight: number
    rect: OfficeCaptureRect
  }
}

export interface DocumentBlock {
  anchor: string
  text: string
  kind: 'page' | 'paragraph' | 'cell' | 'shape'
  page?: number
  heading?: number
  table?: number
  row?: number
  column?: number
  sheet?: string
  formula?: string
  cached?: string
  /** 页面坐标左上角原点，PDF 为 point，PPTX 为 EMU。 */
  box?: { x: number; y: number; width: number; height: number }
  textBox?: { x: number; y: number; width: number; height: number }
  fontSize?: number
  fontFamily?: string
}
export interface DocumentModel {
  format: 'pdf' | 'docx' | 'pptx' | 'xlsx'
  blocks: DocumentBlock[]
  pages: Array<{ number: number; width: number; height: number; notes?: string }>
  sheets: Array<{ name: string; rows: number; columns: number; merges: string[] }>
  warnings: string[]
}
export interface OfficeDocumentState {
  viewId: string; name: string; version: string; readOnly: true
  anchor?: string; quote?: string; revealSeq: number; reveal?: boolean
  pages: Array<{ uri: string; label: string }>; textUri: string; structureUri: string
  warnings: string[]; report?: { seq: number; anchor?: string; text?: string; active?: boolean; updatedAt: number }
}
export const normalizeDocumentText = (text: string): string => text.normalize('NFKC').toLowerCase()
export function cellPosition(address: string): { row: number; column: number } | undefined {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(address)
  if (match === null) return undefined
  const row = Number(match[2]), column = [...match[1].toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
  return row <= 1048576 && column <= 16384 ? { row, column } : undefined
}
export const sheetAnchor = (sheet: string): string => /[!'\s]/.test(sheet) ? `'${sheet.replaceAll("'", "''")}'` : sheet
/** 解析范围时返回明确错误；未命中合法范围可返回空集合，不把错拼锚点当整篇读取。 */
export function selectDocumentBlocks(model: DocumentModel, anchor?: string): DocumentBlock[] {
  if (anchor === undefined || anchor === '') return model.blocks
  if (model.format === 'xlsx') {
    const wholeSheet = model.sheets.find(sheet => sheet.name === anchor || sheetAnchor(sheet.name) === anchor)
    if (wholeSheet !== undefined) return model.blocks.filter(block => block.sheet === wholeSheet.name)
    const bang = anchor.lastIndexOf('!')
    const name = (bang < 0 ? anchor : anchor.slice(0, bang)).replace(/^'(.*)'$/, '$1').replaceAll("''", "'")
    if (!model.sheets.some(sheet => sheet.name === name)) throw new Error(`工作表不存在：${name}`)
    const blocks = model.blocks.filter(block => block.sheet === name)
    if (bang < 0) return blocks
    const ends = anchor.slice(bang + 1).split(':')
    const start = cellPosition(ends[0]), end = cellPosition(ends.at(1) ?? ends[0])
    if (ends.length > 2 || start === undefined || end === undefined) throw new Error('单元格锚点应为 Sheet!A1[:D20]')
    return blocks.filter(block => block.row! >= Math.min(start.row, end.row) && block.row! <= Math.max(start.row, end.row) && block.column! >= Math.min(start.column, end.column) && block.column! <= Math.max(start.column, end.column))
  }
  const prefix = model.format === 'pdf' ? 'page' : model.format === 'pptx' ? 'slide' : 'p'
  const match = new RegExp(`^${prefix}:([1-9]\\d*)(?:-([1-9]\\d*))?$`).exec(anchor)
  if (match !== null) {
    const start = Number(match[1]), end = Number(match.at(2) ?? match[1])
    if (end < start) throw new Error('锚点范围终点不能小于起点')
    return model.blocks.filter(block => {
      const number = model.format === 'docx' ? Number(block.anchor.split(':')[1]) : block.page
      return (model.format !== 'docx' || block.kind === 'paragraph') && number !== undefined && number >= start && number <= end
    })
  }
  if (model.format === 'docx' && /^t:[1-9]\d*(?:\/r[1-9]\d*c[1-9]\d*)?$/.test(anchor)) return model.blocks.filter(block => block.anchor === anchor || block.anchor.startsWith(anchor + '/'))
  if (model.format === 'pptx' && /^slide:[1-9]\d*\/shape:[\w-]+$/.test(anchor)) return model.blocks.filter(block => block.anchor === anchor)
  throw new Error(`非法 ${model.format} 锚点：${anchor}`)
}
