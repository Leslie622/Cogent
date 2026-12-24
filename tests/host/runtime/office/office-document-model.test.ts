/** 四格式真实字节解析与锚点行为；公式缓存/备注/表格不能靠渲染文字猜测。 */
import { expect, it } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { Document, Paragraph, Packer, Table, TableRow, TableCell } from 'docx'
import PptxGenJS from 'pptxgenjs'
import ExcelJS from 'exceljs'
import { unzipSync, zipSync } from 'fflate'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseDocumentModel } from '../../../../src/host/runtime/office/document-model'
import { normalizeDocumentText, selectDocumentBlocks } from '../../../../src/shared/office-documents'
it('PDF 结构解析也加载离线 CMap，未嵌入宋体的文字与坐标完整', async () => {
  const model = await parseDocumentModel(readFileSync(resolve('tests/fixtures/附件兼容/中文离线映射.pdf')), 'pdf')
  const blocks = selectDocumentBlocks(model, 'page:1')
  const text = blocks.map(block => block.text).join('')
  expect(text).toContain('中文排版测试')
  expect(text).toContain('宋体离线映射')
  expect(blocks.every(block => (block.box?.width ?? 0) > 0)).toBe(true)
})
it('DOCX 顶层段落和表格单元格稳定映射，并拒绝错拼锚点', async () => {
  const bytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph({ text: '标题', heading: 'Heading1' }), new Paragraph('Hello 文档'), new Table({ rows: [new TableRow({ children: [new TableCell({ children: [new Paragraph('Cell 42')] })] })] })] }] }))
  const model = await parseDocumentModel(bytes, 'docx')
  expect(selectDocumentBlocks(model, 'p:1-2').map(block => block.text)).toEqual(['标题', 'Hello 文档'])
  expect(selectDocumentBlocks(model, 't:1/r1c1')[0].text).toBe('Cell 42')
  expect(() => selectDocumentBlocks(model, 'paragraph:1')).toThrow('非法')
})
it('XLSX 公式与缓存独立，含引号表名和多单元格范围可精确定位', async () => {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet("Q1's data")
  workbook.addWorksheet('Sales!Q2').getCell('A1').value = 'entire sheet'
  sheet.getCell('A1').value = 40; sheet.getCell('B1').value = { formula: 'A1+2', result: 42 }
  const model = await parseDocumentModel(Buffer.from(await workbook.xlsx.writeBuffer()), 'xlsx')
  expect(selectDocumentBlocks(model, "'Q1''s data'!A1:B1")).toHaveLength(2)
  expect(selectDocumentBlocks(model, "'Q1''s data'!B1")[0]).toMatchObject({ text: '42', formula: 'A1+2', cached: '42' })
  expect(selectDocumentBlocks(model, "'Sales!Q2'")[0].text).toBe('entire sheet')
})
it('PDF 页坐标与文字层，PPTX 形状和备注来自真实文档', async () => {
  const pdf = await PDFDocument.create(); pdf.addPage().drawText('Search exact quote')
  const model = await parseDocumentModel(Buffer.from(await pdf.save()), 'pdf')
  const page = selectDocumentBlocks(model, 'page:1')[0]
  expect(page.text).toContain('Search exact quote'); expect(page.box?.width).toBeGreaterThan(0); expect(page.box?.height).toBeGreaterThan(0)
  const pptx = new PptxGenJS(), slide = pptx.addSlide(); slide.addText('Slide exact quote', { x: 1, y: 1, w: 5, h: 1 }); slide.addNotes('Speaker notes')
  const deck = await parseDocumentModel(Buffer.from(await pptx.write({ outputType: 'nodebuffer' }) as Buffer), 'pptx')
  expect(selectDocumentBlocks(deck, 'slide:1')[0].anchor).toMatch(/^slide:1\/shape:/)
  expect(deck.pages[0].notes).toContain('Speaker notes')
  pptx.addSlide().addText('Reordered first', { x: 1, y: 1, w: 5, h: 1 })
  const archive = unzipSync(Buffer.from(await pptx.write({ outputType: 'nodebuffer' }) as Buffer))
  const xml = new TextDecoder().decode(archive['ppt/presentation.xml'])
  archive['ppt/presentation.xml'] = new TextEncoder().encode(xml.replace(/(<p:sldId\s[^>]+\/>)(<p:sldId\s[^>]+\/>)/, '$2$1'))
  const reordered = await parseDocumentModel(Buffer.from(zipSync(archive)), 'pptx')
  expect(selectDocumentBlocks(reordered, 'slide:1')[0].text).toContain('Reordered first')
  expect(reordered.pages[1].notes).toContain('Speaker notes')
  expect(normalizeDocumentText('⽇本 ABC')).toBe(normalizeDocumentText('日本 abc'))
}, 15000)
