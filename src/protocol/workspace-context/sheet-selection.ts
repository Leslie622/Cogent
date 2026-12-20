/** 工作表选区读取与核对的桌面合同。坐标从 1 起算。 */
export const SHEET_SELECTION_LIMIT = 256
export interface SheetRowEvidence {
  column: number
  headers?: Array<string | null>
  rows: Array<{ key: string; fields: Array<string | null> }>
}

export interface SheetReferenceTarget {
  kind: 'cells'
  sheet: string
  row: number
  column: number
  endRow: number
  endColumn: number
  omitted?: number[]
  displayLength?: number
  evidence?: SheetRowEvidence
}

export type SheetCellValue = {
  row: number
  column: number
  type: 'empty' | 'text' | 'number' | 'date' | 'boolean' | 'error' | 'unverified'
  value: string
  formula?: string
  formulaOrigin?: { kind: 'shared' | 'array'; address: string }
  cached?: boolean
  format?: string
}

export type SheetInspection =
  | { status: 'read'; cells: SheetCellValue[]; evidence?: SheetRowEvidence }
  | { status: 'matched'; content?: string; rows: number[]; changed: Array<{ row: number; column: number; current: SheetCellValue }> }
  | { status: 'ambiguous'; candidates: number[]; truncated: boolean }
  | { status: 'missing' | 'incomplete' }

export interface InspectSheetSelection {
  target: SheetReferenceTarget
  content: string
  keyColumn?: number
}

export function spreadsheetColumnName(column: number): string {
  let result = ''
  for (let value = column; value > 0; value = Math.floor((value - 1) / 26)) result = String.fromCharCode(65 + (value - 1) % 26) + result
  return result
}
