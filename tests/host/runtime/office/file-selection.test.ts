import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { expect, it } from 'vitest'
import { inspectSheetSelection } from '../../../../src/host/runtime/office/file-selection'
import type { SheetReferenceTarget } from '../../../../src/protocol'
import { arraySheetFormula, sharedSheetFormula, workspaceSheet } from './_support/workspace-sheet-fixture'

it('按同版源值记录识别列，核对插行及精度变化，隐藏同号触发歧义', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cogent-sheet-selection-'))
  const path = join(root, '费用.xlsx')
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('差旅')
  sheet.getRow(8).values = ['000104', 1280.004, '隐藏字段', { formula: 'B8+1', result: 1281.004 }]
  sheet.getCell('B8').numFmt = '#,##0.00'
  sheet.getColumn(3).hidden = true
  try {
    await book.xlsx.writeFile(path)
    const content = createHash('sha256').update(await readFile(path)).digest('hex')
    const target: SheetReferenceTarget = { kind: 'cells', sheet: '差旅', row: 8, endRow: 8, column: 1, endColumn: 4 }
    const request = { kind: 'sheet-selection' as const, path, content, target }
    const read = await inspectSheetSelection({ ...request, keyColumn: 1 })
    expect(read.status).toBe('read')
    if (read.status !== 'read' || read.evidence === undefined) throw new Error('缺少原选择结果')
    expect(read.cells).toEqual([
      { row: 8, column: 1, type: 'text', value: '000104' },
      { row: 8, column: 2, type: 'number', value: '1280.004', format: '#,##0.00' },
      { row: 8, column: 4, type: 'number', value: '1281.004', formula: 'B8+1', cached: true }
    ])
    const visible = await inspectSheetSelection({ ...request, target: { ...target, omitted: [2, 3] }, keyColumn: 1 })
    expect(visible).toMatchObject({ status: 'read', cells: read.cells.slice(0, 2), evidence: {
      rows: [{ fields: [expect.any(String), expect.any(String), null, null] }]
    } })
    await expect(inspectSheetSelection({ ...request, target: { ...target, omitted: [0] }, keyColumn: 1 }))
      .rejects.toThrow('识别列有空值')
    sheet.getCell('A21').value = '000104'
    sheet.getRow(21).hidden = true
    await book.xlsx.writeFile(path)
    const duplicateContent = createHash('sha256').update(await readFile(path)).digest('hex')
    await expect(inspectSheetSelection({ ...request, content: duplicateContent, keyColumn: 1 })).rejects.toThrow('原工作表存在重复识别值')
    sheet.getCell('A21').value = null
    sheet.insertRow(8, ['000105', 3])
    sheet.getCell('B9').value = 1280.005
    sheet.getCell('D9').value = { formula: 'B9+1', result: 1281.005 }
    await book.xlsx.writeFile(path)
    await expect(inspectSheetSelection(request)).rejects.toThrow('文件版本已变化')
    const newer = { ...request, target: { ...target, evidence: read.evidence } }
    expect(await inspectSheetSelection(newer)).toMatchObject({
      status: 'matched', rows: [9], changed: [{ row: 9, column: 2, current: { value: '1280.005' } },
        { row: 9, column: 4, current: { formula: 'B9+1' } }]
    })
    if (visible.status !== 'read' || visible.evidence === undefined) throw new Error('缺少可见格核对结果')
    expect(await inspectSheetSelection({ ...request, target: { ...target, omitted: [2, 3], evidence: visible.evidence } }))
      .toMatchObject({ status: 'matched', rows: [9], changed: [{ row: 9, column: 2, current: { value: '1280.005' } }] })
    sheet.getCell('A21').value = '000104'; sheet.getRow(21).hidden = true
    await book.xlsx.writeFile(path)
    expect(await inspectSheetSelection(newer)).toEqual({ status: 'ambiguous', candidates: [9, 21], truncated: false })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it.each(['xlsx', 'xlsm'])('读取 %s 存盘公式，逐行核对重排，公式重复和缺缓存阻止唯一判定', async extension => {
  const root = await mkdtemp(join(tmpdir(), 'cogent-sheet-formulas-'))
  const path = join(root, '差旅.' + extension)
  const target: SheetReferenceTarget = { kind: 'cells', sheet: '差旅', row: 8, endRow: 9, column: 1, endColumn: 5, omitted: [4, 9] }
  const write = async (version: Parameters<typeof workspaceSheet>[0]) => {
    const bytes = await workspaceSheet(version, extension === 'xlsm')
    await writeFile(path, bytes)
    return createHash('sha256').update(bytes).digest('hex')
  }
  try {
    const content = await write('original')
    const request = { kind: 'sheet-selection' as const, path, content, target }
    const read = await inspectSheetSelection({ ...request, keyColumn: 1 })
    if (read.status !== 'read' || read.evidence === undefined) throw new Error('原表未完成核对')
    expect(read.cells).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 9, column: 3, formula: sharedSheetFormula, value: '2',
        formulaOrigin: { kind: 'shared', address: 'C8' }, cached: true }),
      expect.objectContaining({ row: 9, column: 4, formula: arraySheetFormula, value: '0',
        formulaOrigin: { kind: 'array', address: 'D8' }, cached: true })
    ]))
    expect(read.cells.map(cell => cell.column)).not.toContain(5)
    const newer = { ...request, target: { ...target, evidence: read.evidence } }
    await write('moved')
    const moved = await inspectSheetSelection(newer)
    if (moved.status !== 'matched') throw new Error('未核对重排后的记录')
    expect(moved.rows).toEqual([11, 8])
    expect(moved.changed).toContainEqual({ row: 8, column: 2, current: { row: 8, column: 2, type: 'number', value: '14.125' } })
    const duplicate = await write('duplicate')
    expect(await inspectSheetSelection(newer)).toEqual({ status: 'ambiguous', candidates: [11, 21], truncated: false })
    await expect(inspectSheetSelection({ ...request, content: duplicate, target: { ...target, row: 11, endRow: 11, omitted: [4] }, keyColumn: 1 }))
      .rejects.toThrow('原工作表存在重复识别值')
    const uncached = await write('uncached')
    expect(await inspectSheetSelection(newer)).toEqual({ status: 'incomplete' })
    await expect(inspectSheetSelection({ ...request, content: uncached, target: { ...target, row: 11, endRow: 11, omitted: [4] }, keyColumn: 1 }))
      .rejects.toThrow('识别列存在无法核实的值或公式缓存')
  } finally {
    await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
    await rmdir(root)
  }
})

it('表头含义或来源变化时停止定位，工作表改名时不能用同位置替代', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cogent-sheet-headers-'))
  const path = join(root, '费用.xlsx')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('差旅')
  sheet.getRow(1).values = ['单号', '实报金额']
  sheet.getRow(8).values = ['BX-104', 12]
  try {
    await workbook.xlsx.writeFile(path)
    const content = createHash('sha256').update(await readFile(path)).digest('hex')
    const target: SheetReferenceTarget = { kind: 'cells', sheet: '差旅', row: 8, endRow: 8, column: 1, endColumn: 2 }
    const request = { kind: 'sheet-selection' as const, path, content, target }
    const original = await inspectSheetSelection({ ...request, keyColumn: 1 })
    if (original.status !== 'read' || original.evidence === undefined) throw new Error('原表未完成核对')
    expect(original.evidence.headers).toEqual([expect.any(String), expect.any(String)])
    const compare = { ...request, target: { ...target, evidence: original.evidence } }

    sheet.getCell('B1').value = '申请金额'
    await workbook.xlsx.writeFile(path)
    await expect(inspectSheetSelection(compare)).resolves.toEqual({ status: 'incomplete' })

    sheet.getCell('B1').value = { formula: '"实报金额"', result: '实报金额' }
    await workbook.xlsx.writeFile(path)
    await expect(inspectSheetSelection(compare)).resolves.toEqual({ status: 'incomplete' })

    sheet.name = '新版差旅'
    await workbook.xlsx.writeFile(path)
    await expect(inspectSheetSelection(compare)).resolves.toEqual({ status: 'missing' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
