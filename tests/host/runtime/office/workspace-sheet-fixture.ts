/** 工作表核对测试的同版、重排、重复键和缺缓存工作簿。 */
import ExcelJS from 'exceljs'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

export const sharedSheetFormula = 'IF(A8="A8",SUM($G$8:$G$9),ROUND(G8,3))'
export const arraySheetFormula = 'G8:G9*2'

export async function workspaceSheet(version: 'original' | 'moved' | 'duplicate' | 'uncached', macroEnabled = false) {
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('差旅')
  sheet.getRow(1).values = ['单号', '金额', '共享公式', '数组公式', '私有列', '未选字段', '计算输入']
  sheet.getColumn(5).hidden = true
  const first = version === 'original' ? 8 : 11
  const second = version === 'original' ? 9 : 8
  sheet.getRow(first).values = ['BX-104', 1280.004, , , 'HIDDEN_REVIEW_MARKER', 'UNSELECTED_REVIEW_MARKER', 2]
  sheet.getRow(second).values = ['BX-105', version === 'original' ? 14 : 14.125, , , 'HIDDEN_REVIEW_MARKER', , 1]
  sheet.fillFormula('C8:C9', sharedSheetFormula, [1, 2])
  const arrayOrigin = { formula: arraySheetFormula, result: 4, shareType: 'array', ref: 'D8:D9' }
  sheet.getCell('D8').value = arrayOrigin
  sheet.getCell('D9').value = 0
  if (version !== 'original') {
    sheet.getCell('C11').value = { formula: 'IF(A11="A8",SUM($G$8:$G$9),ROUND(G11,3))', result: 2 }
    sheet.getCell('D11').value = { formula: 'G11*2', result: 4 }
  }
  if (version === 'duplicate' || version === 'uncached') {
    sheet.getCell('A21').value = version === 'duplicate'
      ? { formula: 'IF(B11>0,A11,"")', result: 'BX-104' } : { formula: 'A11' }
    sheet.getRow(21).hidden = true
  }
  const source = new Uint8Array(await book.xlsx.writeBuffer())
  if (!macroEnabled) return source
  const entries = unzipSync(source)
  // 宏启用工作簿的主部件声明来自 OOXML，样本不嵌入可执行代码。
  const types = strFromU8(entries['[Content_Types].xml'])
  const workbook = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'
  if (!types.includes(workbook)) throw new Error('测试工作簿缺少主部件')
  entries['[Content_Types].xml'] = strToU8(types.replace(workbook, 'application/vnd.ms-excel.sheet.macroEnabled.main+xml'))
  return zipSync(entries)
}
