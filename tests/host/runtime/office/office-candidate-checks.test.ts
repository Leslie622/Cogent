/** 候选检查使用真实Office字节，验证范围只覆盖结构/错误值，不用XML成功替代公式或XSD校验。 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { PDFDocument } from 'pdf-lib'
import { inspectCandidate } from '../../../../src/host/runtime/office/candidate-checks'
import type { CandidateInspection } from '../../../../src/host/runtime/office/candidate-checks'
const roots: string[] = []
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })) })
function fixture(name: string, data: Uint8Array) {
  const root = mkdtempSync(join(tmpdir(), 'cogent-candidate-inspection-')); roots.push(root)
  const path = join(root, name); writeFileSync(path, data)
  return { input: { path }, output: join(root, 'output') }
}
function workbook(cell: string) {
  return zipSync(Object.fromEntries(Object.entries({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1">${cell}</row></sheetData></worksheet>` }).map(([name, value]) => [name, strToU8(value)])))
}
describe('冻结候选的有限结构检查', () => {
  it('PDF真实解析与OOXML损坏拒绝；不接受XLSM冒充XLSX', async () => {
    const pdf = await PDFDocument.create(); pdf.addPage([300, 300])
    const f = fixture('source.pdf', await pdf.save())
    expect((await inspectCandidate(f.input, f.output)).details?.inspection).toMatchObject({ format: 'pdf', checks: [{ name: 'readable-structure', status: 'pass' }] })
    const invalid = fixture('bad.docx', strToU8('not-a-zip'))
    await expect(inspectCandidate(invalid.input, invalid.output)).rejects.toThrow()
    const macro = fixture('macro.xlsm', workbook('<c r="A1"><v>1</v></c>'))
    await expect(inspectCandidate(macro.input, macro.output)).rejects.toThrow('XLSM')
  })
  it('即使已有公式缓存也标未验证；错误值为失败，数字表不冒认有重算', async () => {
    for (const [cell, status] of [['<c r="A1"><f>1+1</f><v>2</v></c>', 'unverified'], ['<c r="A1" t="e"><v>#REF!</v></c>', 'fail'], ['<c r="A1"><v>2</v></c>', 'not-applicable']]) {
      const f = fixture('table.xlsx', workbook(cell)), result = await inspectCandidate(f.input, f.output)
      expect((result.details?.inspection as CandidateInspection).checks.find(check => check.name === 'calculation')?.status).toBe(status)
    }
  })
})
