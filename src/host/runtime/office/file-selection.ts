/** 在受限文档 Worker 内读取单元格，完整查重后才能核对新版。 */
import { createHash } from 'node:crypto'
import ExcelJS from 'exceljs'
import type { InspectSheetSelection, SheetCellValue, SheetInspection, SheetRowEvidence, SheetReferenceTarget } from '../../../protocol'
import { cellPosition, SHEET_INSPECTION_MAX_BYTES } from '../../../shared/office-documents'
import { validateOfficePackage } from './archive'
import { readInput } from './input'
import { sheetCellValues } from './sheet-cell-values'

export interface SheetParseRequest extends InspectSheetSelection {
  kind: 'sheet-selection'
  path: string
}

const MAX_SCAN_ROWS = 100_000
const MAX_RESULT_BYTES = 128 * 1024
const MAX_CANDIDATES = 12
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function visible(sheet: ExcelJS.Worksheet, row: number, column: number): boolean {
  return sheet.state === 'visible' && !sheet.findRow(row)?.hidden && !sheet.getColumn(column).hidden
}

function lookupKey({ type, value }: SheetCellValue): string | undefined {
  if ((type === 'text' && value.trim() !== '') || type === 'number')
    return digest(JSON.stringify([type, value]))
}

function fieldFingerprint({ row, column, type, value, formula, formulaOrigin, cached, format }: SheetCellValue): string | null {
  if (type === 'unverified' || cached === false) return null
  const fields: unknown[] = [type, value, formula, cached, format]
  if (formulaOrigin !== undefined) {
    const origin = cellPosition(formulaOrigin.address)
    if (origin === undefined) return null
    fields.push(formulaOrigin.kind, row - origin.row, column - origin.column)
  }
  return digest(JSON.stringify(fields))
}

function columns(target: SheetReferenceTarget): number[] {
  return Array.from({ length: target.endColumn - target.column + 1 }, (_, index) => index + target.column)
}

type SheetValues = ReturnType<typeof sheetCellValues>

function headerKey(values: SheetValues, column: number) {
  const cell = values.read(1, column)
  return cell.type === 'text' && cell.formula === undefined ? lookupKey(cell) : undefined
}

function headerEvidence(values: SheetValues, target: SheetReferenceTarget, keyColumn: number) {
  if (target.row === 1 || headerKey(values, keyColumn) === undefined) return
  return columns(target).map(column => headerKey(values, column) ?? null)
}

function matchingRows(values: SheetValues, column: number, evidence: SheetRowEvidence['rows']) {
  const rowCount = values.lastRow(column)
  if (rowCount > MAX_SCAN_ROWS) return
  const matches = new Map(evidence.map(item => [item.key, { rows: [] as number[], computed: false, truncated: false }]))
  let incomplete = false
  // 包含隐藏行，显示状态只决定能否分享或定位。
  for (let row = 1; row <= rowCount; row++) {
    const cell = values.read(row, column)
    if (cell.type === 'unverified' || cell.cached === false || (cell.cached === true && cell.type === 'error')) incomplete = true
    const key = lookupKey(cell)
    if (key === undefined) continue
    const match = matches.get(key)
    if (match === undefined) continue
    if (cell.formula !== undefined) match.computed = true
    if (match.rows.length < MAX_CANDIDATES) match.rows.push(row)
    else match.truncated = true
  }
  return { matches: evidence.map(item => matches.get(item.key)!), incomplete }
}

function originalSelection(sheet: ExcelJS.Worksheet, values: SheetValues, target: SheetReferenceTarget, keyColumn?: number): SheetInspection {
  const cells: SheetCellValue[] = [], rows: SheetRowEvidence['rows'] = []
  const included = columns(target)
  const omitted = new Set(target.omitted ?? [])
  for (let row = target.row; row <= target.endRow; row++) {
    const offset = (row - target.row) * included.length
    const fields = included.map((column, index) => {
      if (omitted.has(offset + index) || !visible(sheet, row, column)) return null
      const cell = sheet.findRow(row)?.findCell(column)
      if (cell?.isMerged && cell.master !== cell) return null
      const value = values.read(row, column)
      cells.push(value)
      const fingerprint = fieldFingerprint(value)
      if (keyColumn !== undefined && fingerprint === null)
        throw new Error('所选数据存在无法核实的值或公式缓存，请先缩小选区')
      return fingerprint
    })
    if (keyColumn !== undefined) {
      const cell = values.read(row, keyColumn)
      const key = fields[keyColumn - target.column] != null && cell.formula === undefined ? lookupKey(cell) : undefined
      if (key === undefined || rows.some(item => item.key === key)) throw new Error('识别列有空值、重复值或无法核实的值')
      rows.push({ key, fields })
    }
  }
  if (keyColumn === undefined) return { status: 'read', cells }
  const lookup = matchingRows(values, keyColumn, rows)
  if (lookup === undefined) throw new Error('无法在原工作表的核对预算内确认识别值唯一')
  if (lookup.matches.some(match => match.rows.length > 1)) throw new Error('原工作表存在重复识别值，请换一列')
  if (lookup.incomplete) throw new Error('原工作表识别列存在无法核实的值或公式缓存，请换一列')
  return { status: 'read', cells, evidence: { column: keyColumn, headers: headerEvidence(values, target, keyColumn), rows } }
}

function changedSelection(sheet: ExcelJS.Worksheet, values: SheetValues, target: SheetReferenceTarget): SheetInspection {
  const evidence = target.evidence
  if (evidence === undefined) return { status: 'incomplete' }
  const headers = evidence.headers
  if (headers !== undefined && headers.some((hash, offset) =>
    hash !== null && headerKey(values, target.column + offset) !== hash)) return { status: 'incomplete' }
  const lookup = matchingRows(values, evidence.column, evidence.rows)
  if (lookup === undefined) return { status: 'incomplete' }
  const { matches, incomplete } = lookup
  const duplicates = matches.filter(match => match.rows.length > 1)
  if (duplicates.length > 0) {
    const candidates = duplicates.flatMap(match => match.rows)
    return { status: 'ambiguous', candidates: candidates.slice(0, MAX_CANDIDATES),
      truncated: candidates.length > MAX_CANDIDATES || duplicates.some(match => match.truncated) }
  }
  if (incomplete || matches.some(match => match.computed)) return { status: 'incomplete' }
  if (matches.some(match => match.rows.length === 0)) return { status: 'missing' }
  const rows = matches.map(match => match.rows[0])
  const changed: Extract<SheetInspection, { status: 'matched' }>['changed'] = []
  const included = columns(target)
  for (const [index, row] of rows.entries()) {
    if (!visible(sheet, row, evidence.column)) return { status: 'incomplete' }
    for (const [offset, column] of included.entries()) {
      const expected = evidence.rows[index].fields[offset]
      if (expected === null) continue
      if (!visible(sheet, row, column)) return { status: 'incomplete' }
      const cell = sheet.findRow(row)?.findCell(column)
      if (cell?.isMerged && cell.master !== cell) return { status: 'incomplete' }
      const current = values.read(row, column)
      const fingerprint = fieldFingerprint(current)
      if (fingerprint === null) return { status: 'incomplete' }
      if (fingerprint !== expected) changed.push({ row, column, current })
    }
  }
  return { status: 'matched', rows, changed }
}

export async function inspectSheetSelection(request: SheetParseRequest): Promise<SheetInspection> {
  const { bytes } = await readInput({ path: request.path }, undefined, SHEET_INSPECTION_MAX_BYTES)
  const content = digest(bytes)
  const sameContent = content === request.content
  if (!sameContent && request.target.evidence === undefined) throw new Error('文件版本已变化，请重新选取或使用识别列核对')
  validateOfficePackage(bytes)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0])
  const sheet = workbook.getWorksheet(request.target.sheet)
  if (sheet === undefined || sheet.state !== 'visible') return { status: 'missing' }
  const values = sheetCellValues(sheet)
  const comparison = request.target.evidence !== undefined
  const result = comparison ? changedSelection(sheet, values, request.target) : originalSelection(sheet, values, request.target, request.keyColumn)
  if (result.status === 'matched') result.content = content
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) throw new Error('选区核对结果过大，请缩小范围')
  return result
}
