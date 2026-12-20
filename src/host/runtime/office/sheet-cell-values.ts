/** 读取 Excel 文件保存的单元格类型、公式定义和缓存，不调用计算引擎。 */
import ExcelJS from 'exceljs'
import type { SheetCellValue } from '../../../protocol'
import { cellPosition } from '../../../shared/office-documents'

const MAX_VALUE = 8192
type Scalar = Pick<SheetCellValue, 'type' | 'value'>
type Position = NonNullable<ReturnType<typeof cellPosition>>
type ArrayFormula = { start: Position; end: Position; origin: string; formula: string }

function scalar(value: ExcelJS.CellValue): Scalar {
  if (value === null || value === undefined) return { type: 'empty', value: '' }
  const unsupported = { type: 'unverified', value: '单元格类型或精度无法核实' } as const
  if (typeof value === 'string') return value.length <= MAX_VALUE ? { type: 'text', value } : unsupported
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) < 1e15
    ? { type: 'number', value: String(value) } : unsupported
  if (typeof value === 'boolean') return { type: 'boolean', value: String(value) }
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? { type: 'date', value: value.toISOString() } : unsupported
  if ('error' in value) return { type: 'error', value: value.error }
  if ('richText' in value) return scalar(value.richText.map(run => run.text).join(''))
  if ('hyperlink' in value) return scalar(value.text)
  return unsupported
}

function arrayFormulas(sheet: ExcelJS.Worksheet): ArrayFormula[] {
  const arrays: ArrayFormula[] = []
  sheet.eachRow(row => row.eachCell(cell => {
    if (cell.type !== ExcelJS.ValueType.Formula) return
    const value = cell.value
    if (value === null || typeof value !== 'object' || !('shareType' in value) || value.shareType !== 'array' ||
      !('formula' in value) || typeof value.formula !== 'string' || !('ref' in value) || typeof value.ref !== 'string') return
    const addresses = value.ref.split(':', 3)
    const [first, last = first] = addresses
    const start = cellPosition(first), end = cellPosition(last), origin = cellPosition(cell.address)
    if (addresses.length > 2 || start === undefined || end === undefined || origin === undefined || origin.row !== start.row || origin.column !== start.column ||
      end.row < start.row || end.column < start.column) throw new Error('数组公式范围无法核实')
    arrays.push({ start, end, origin: cell.address, formula: value.formula })
  }))
  return arrays
}

export function sheetCellValues(sheet: ExcelJS.Worksheet) {
  const arrays = arrayFormulas(sheet)
  const byColumn = new Map<number, ArrayFormula[]>()
  function columnArrays(column: number): ArrayFormula[] {
    if (arrays.length === 0) return arrays
    const existing = byColumn.get(column)
    if (existing !== undefined) return existing
    const ranges = arrays.filter(range => column >= range.start.column && column <= range.end.column)
    // eachRow 按行遍历，重叠的定义没有唯一缓存归属。
    if (ranges.some((range, index) => index > 0 && ranges[index - 1].end.row >= range.start.row))
      throw new Error('数组公式范围重叠，无法核实缓存')
    byColumn.set(column, ranges)
    return ranges
  }

  function arrayAt(row: number, column: number) {
    const ranges = columnArrays(column)
    let left = 0, right = ranges.length
    while (left < right) {
      const middle = Math.floor((left + right) / 2)
      if (ranges[middle].end.row < row) left = middle + 1
      else right = middle
    }
    const range = ranges.at(left)
    return range !== undefined && range.start.row <= row ? range : undefined
  }

  function read(row: number, column: number): SheetCellValue {
    const cell = sheet.findRow(row)?.findCell(column)
    const address = { row, column }
    if (cell?.isMerged && cell.master !== cell) return { ...address, type: 'empty', value: '' }
    const value = cell?.value
    const array = arrayAt(row, column)
    const isFormula = cell?.type === ExcelJS.ValueType.Formula || array !== undefined
    let formula = array?.formula
    let formulaOrigin: SheetCellValue['formulaOrigin'] = array === undefined ? undefined : { kind: 'array', address: array.origin }
    if (array === undefined && isFormula && value !== null && typeof value === 'object') {
      if ('formula' in value && typeof value.formula === 'string') formula = value.formula
      else if ('sharedFormula' in value) {
        // ExcelJS 的展开会替换字符串常量中的单元格字样。保留文件里的定义和起始格。
        const master = cellPosition(value.sharedFormula)
        const definition = master === undefined ? undefined : sheet.findRow(master.row)?.findCell(master.column)?.value
        if (definition !== null && typeof definition === 'object' && 'formula' in definition && typeof definition.formula === 'string') {
          formula = definition.formula
          formulaOrigin = { kind: 'shared', address: value.sharedFormula }
        }
      }
    }
    if (isFormula && (formula === undefined || formula.length > MAX_VALUE))
      return { ...address, type: 'unverified', value: '公式定义无法核实' }
    const raw = cell?.type === ExcelJS.ValueType.Formula ? cell.result : value
    const stored = scalar(raw)
    if (stored.type === 'date' && sheet.workbook.properties.date1904) stored.value += '（1904 日期系统）'
    const format = cell?.numFmt
    if (typeof format === 'string' && format.length > 500) return { ...address, type: 'unverified', value: '数字格式超出核对范围' }
    const cached = formula === undefined ? undefined : raw !== undefined && raw !== null
    return { ...address, ...stored, ...(formula !== undefined && { formula, cached }),
      ...(formulaOrigin !== undefined && { formulaOrigin }), ...(format && { format }) }
  }
  return {
    read,
    lastRow: (column: number) => Math.max(sheet.rowCount, columnArrays(column).at(-1)?.end.row ?? 0)
  }
}
