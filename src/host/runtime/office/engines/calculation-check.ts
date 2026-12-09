/** 最终 XLSX 冷重算证据：只认可已覆盖函数子集与相同公式的缓存对比，不把无错误串当业务正确。 */
import { createHash } from 'node:crypto'
import type { CandidateCheck } from '../candidate-checks'

const FUNCTIONS = new Set('SUM AVERAGE MIN MAX COUNT COUNTA COUNTBLANK IF IFERROR AND OR NOT ROUND ROUNDUP ROUNDDOWN ABS INT MOD POWER SQRT SUMIF SUMIFS COUNTIF COUNTIFS AVERAGEIF AVERAGEIFS VLOOKUP HLOOKUP INDEX MATCH LEFT RIGHT MID LEN TRIM UPPER LOWER CONCATENATE TEXT VALUE DATE YEAR MONTH DAY SUBTOTAL SUMPRODUCT'.split(' '))
interface FormulaCell { sheet: string; cell: string; formula: string; value: unknown }
async function formulas(bytes: Buffer): Promise<FormulaCell[]> {
  const { default: ExcelJS } = await import('exceljs')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0])
  const cells: FormulaCell[] = []
  for (const sheet of workbook.worksheets) sheet.eachRow(row => row.eachCell(cell => {
    if (cell.type === ExcelJS.ValueType.Formula) cells.push({ sheet: sheet.name, cell: cell.address, formula: cell.formula, value: cell.result })
  }))
  return cells
}
function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (typeof a === 'number' && typeof b === 'number') return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1, Math.abs(a), Math.abs(b)) * 1e-10
  return a === b && a !== undefined && a !== null
}
export async function compareCalculation(source: Buffer, recalculated: Buffer): Promise<{ check: CandidateCheck; evidence: Record<string, unknown> }> {
  const original = await formulas(source), cold = await formulas(recalculated)
  const lookup = new Map(cold.map(cell => [`${cell.sheet}\0${cell.cell}`, cell]))
  const issues: Array<{ sheet: string; cell: string; reason: string }> = []
  let mismatch = false
  for (const cell of original.slice(0, 20_000)) {
    const actual = lookup.get(`${cell.sheet}\0${cell.cell}`)
    const functions = [...cell.formula.replace(/"(?:[^"]|"")*"/g, '""').matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)].map(match => match[1].toUpperCase())
    let reason: string | undefined
    if (functions.some(name => !FUNCTIONS.has(name)) || /(?:\[|\]|#|_xlfn\.|_xlws\.)/i.test(cell.formula)) reason = '函数/外链/动态数组未在已验子集'
    else if (actual === undefined || actual.formula !== cell.formula) reason = '冷重算未保留同一公式'
    else if (actual.value === undefined || actual.value === null || (typeof actual.value === 'object' && !(actual.value instanceof Date))) reason = '冷重算没有可用值或包含错误'
    else if (!same(cell.value, actual.value)) { reason = '冻结稿缓存与冷重算结果不符'; mismatch = true }
    if (reason !== undefined) issues.push({ sheet: cell.sheet, cell: cell.cell, reason })
  }
  if (original.length > 20_000) issues.push({ sheet: '*', cell: '*', reason: '公式数超出确定性比较预算' })
  const status = mismatch ? 'fail' : issues.length > 0 ? 'unverified' : 'pass'
  return { check: { name: 'calculation', status, required: true, reason: status === 'pass' ? `已用真实原生引擎独立冷重算并比对 ${original.length} 个公式缓存；业务内容仍需单独核对` : `冷重算比较发现 ${issues.length} 项问题，见计算证据` }, evidence: { sourceSha256: createHash('sha256').update(source).digest('hex'), coldSha256: createHash('sha256').update(recalculated).digest('hex'), formulas: original.length, status, issues, businessLogic: 'model-content-review-required' } }
}
