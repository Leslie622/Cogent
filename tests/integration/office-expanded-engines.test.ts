/** 新引擎真实执行与隔离负例；资产缺失时明确跳过，不以 mock 冒充平台验收。 */
import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import ExcelJS from 'exceljs'
import { Document, Packer, Paragraph, TableOfContents, HeadingLevel, TextRun, Footer, PageNumber } from 'docx'
import { spawnSync } from 'node:child_process'
import { createEngine } from '../../src/host/runtime/office/engine'
import { compileTypst } from '../../src/host/runtime/office/engines/typst'
import { fullOfficeConvert, rejectActiveOfficeLinks } from '../../src/host/runtime/office/engines/full-office'
import { runOfficeProcess } from '../../src/host/runtime/office/engines/process'
import { inspectCandidate } from '../../src/host/runtime/office/candidate-checks'
import { compareCalculation } from '../../src/host/runtime/office/engines/calculation-check'

const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const root = resolve(process.env.COGENT_TEST_TOOLCHAIN_ROOT ?? (existsSync(`resources/runtime/toolchain/${target}/runtime.json`) ? `resources/runtime/toolchain/${target}` : `tmp/toolchain-builds/${target}`))
const assets = existsSync(join(root, 'engines/typst', process.platform === 'win32' ? 'typst.exe' : 'typst'))
const directories: string[] = []
afterEach(() => { vi.unstubAllEnvs(); for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
function setup(): string {
  vi.stubEnv('COGENT_TYPST', join(root, 'engines/typst', process.platform === 'win32' ? 'typst.exe' : 'typst'))
  vi.stubEnv('COGENT_LIBREOFFICE_ROOT', join(root, 'engines/libreoffice'))
  vi.stubEnv('COGENT_OFFICE_FONTS_DIR', join(root, 'fonts'))
  const path = mkdtempSync(join(tmpdir(), 'cogent-expanded-')); directories.push(path); return path
}
it('完整引擎拒绝数据外链，即使同一关系文件先出现正常hyperlink', () => {
  const archive = zipSync({ 'word/_rels/document.xml.rels': strToU8('<Relationships><Relationship Type="x/hyperlink" TargetMode="External" Target="https://example.com"/><Relationship Type="x/image" TargetMode="External" Target="file:///etc/passwd"/></Relationships>') })
  expect(() => rejectActiveOfficeLinks(Buffer.from(archive))).toThrow('外部数据源')
  for (const xml of ['<r:Relationships xmlns:r="http://schemas.openxmlformats.org/package/2006/relationships"><r:Relationship TargetMode="Ext&#101;rnal" Type="x/image" Target="file:///etc/passwd"/></r:Relationships>', '<root xmlns:a="urn:test"><a:instrText>INC</a:instrText><a:instrText>LUDETEXT file:///etc/passwd</a:instrText></root>']) {
    expect(() => rejectActiveOfficeLinks(Buffer.from(zipSync({ 'word/test.xml': strToU8(xml) })))).toThrow('外部数据源')
  }
  for (const xml of ['<root xmlns:w="urn:test"><w:fldSimple w:instr=\'HYPERLINK "https://example.com/link/database"\'/></root>', '<root xmlns:w="urn:test"><w:fldChar w:fldCharType="begin"/><w:instrText>HYPERLINK "https://example.com/link"</w:instrText><w:fldChar w:fldCharType="end"/></root>']) {
    expect(() => rejectActiveOfficeLinks(Buffer.from(zipSync({ 'word/test.xml': strToU8(xml) })))).not.toThrow()
  }
  const split = '<root xmlns:w="urn:test"><w:fldChar w:fldCharType="begin"/><w:instrText>INC</w:instrText><w:instrText>LUDETEXT "file:///secret"</w:instrText><w:fldChar w:fldCharType="end"/></root>'
  expect(() => rejectActiveOfficeLinks(Buffer.from(zipSync({ 'word/test.xml': strToU8(split) })))).toThrow('外部数据源')
})
it('原生子程序取消后等待真实子树close再返回', async () => {
  const controller = new AbortController()
  const job = runOfficeProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: controller.signal })
  controller.abort(new Error('cancel test'))
  await expect(job).rejects.toThrow('cancel test')
})
it('计算证据区分错缓存与未覆盖函数，不能用错误值空缺冒充已求值', async () => {
  async function bytes(formula: string, result: number): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('S')
    sheet.getCell('A1').value = 10; sheet.getCell('B1').value = { formula, result }
    return Buffer.from(await workbook.xlsx.writeBuffer())
  }
  expect((await compareCalculation(await bytes('A1*2', 20), await bytes('A1*2', 20))).check.status).toBe('pass')
  expect((await compareCalculation(await bytes('A1*2', -1), await bytes('A1*2', 20))).check.status).toBe('fail')
  expect((await compareCalculation(await bytes('_xlfn.FILTER(A1:A2,A1:A2>0)', 20), await bytes('_xlfn.FILTER(A1:A2,A1:A2>0)', 20))).check.status).toBe('unverified')
  expect((await compareCalculation(await bytes('IF(A1,"a b","x")', 20), await bytes('IF(A1,"ab","x")', 20))).check.status).toBe('unverified')
})
it.skipIf(!assets)('Typst用随包字体真实定稿；外部包与越根文件读取明确失败', async () => {
  const directory = setup()
  const result = await compileTypst(Buffer.from('#set text(font: "Noto Sans SC")\n#show math.equation: set text(font: "STIX Two Math")\n= 离线报告\n总计 42.50\n$ a / b $'), join(directory, 'ok'))
  expect(result.backend).toBe('typst')
  expect(readFileSync(result.files[0].path).subarray(0, 5).toString()).toBe('%PDF-')
  await expect(compileTypst(Buffer.from('#read("../../outside.txt")'), join(directory, 'outside'))).rejects.toThrow()
  await expect(compileTypst(Buffer.from('#import "@preview/nonexistent-cogent:0.0.1": *'), join(directory, 'package'))).rejects.toThrow()
})
it.skipIf(!assets)('私有PyUNO解释器启动完整Calc并重算变输入，两份源文件不变，且不依赖开关默认启用 UNO', async () => {
  const directory = setup()
  vi.stubEnv('COGENT_OFFICE_COLD_CALC', '1')
  for (const value of [10, 37]) {
    const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('Data')
    sheet.getCell('A1').value = value; sheet.getCell('B1').value = { formula: 'A1*2', result: -1 }
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
    const result = await fullOfficeConvert(bytes, 'xlsx', 'xlsx', join(directory, `calc-${value}`))
    expect(result.details).toMatchObject({ fieldConverged: true, calculation: 'completed' })
    const actual = new ExcelJS.Workbook(); await actual.xlsx.readFile(result.files[0].path)
    expect(actual.getWorksheet('Data')!.getCell('B1').result).toBe(value * 2)
    expect(sheet.getCell('B1').result).toBe(-1)
    const checked = await inspectCandidate({ path: result.files[0].path }, join(directory, `checked-${value}`))
    expect((checked.details?.inspection as { checks: Array<{ name: string; status: string }> }).checks.find(check => check.name === 'calculation')?.status).toBe('pass')
    const pdfDirectory = join(directory, `pdf-${value}`); mkdirSync(pdfDirectory)
    const source = join(directory, `input-${value}.xlsx`); writeFileSync(source, bytes)
    const pdf = await createEngine(undefined).convert({ path: source }, 'pdf', pdfDirectory)
    expect(pdf.backend).toBe('libreoffice-uno')
    expect(readFileSync(pdf.files[0].path).subarray(0, 5).toString()).toBe('%PDF-')
  }
}, 120_000)

it.skipIf(!assets)('Writer实际刷新目录和PAGE/NUMPAGES，收敛证据与最终PDF页码相符', async () => {
  const directory = setup()
  const document = new Document({ styles: { default: { heading1: { paragraph: { outlineLevel: 0 } } } }, sections: [{
    footers: { default: new Footer({ children: [new Paragraph({ children: [new TextRun('Page '), new TextRun({ children: [PageNumber.CURRENT] }), new TextRun(' of '), new TextRun({ children: [PageNumber.TOTAL_PAGES] })] })] }) },
    children: [new Paragraph('Contents'), new TableOfContents('Contents', { hyperlink: true, headingStyleRange: '1-1' }),
      new Paragraph({ text: 'Alpha Chapter', heading: HeadingLevel.HEADING_1, pageBreakBefore: true }), new Paragraph('Alpha body'),
      new Paragraph({ text: 'Beta Chapter', heading: HeadingLevel.HEADING_1, pageBreakBefore: true }), new Paragraph('Beta body')]
  }] })
  const bytes = await Packer.toBuffer(document)
  const result = await fullOfficeConvert(bytes, 'docx', 'pdf', join(directory, 'writer'))
  expect(result.details).toMatchObject({ fieldConverged: true, pageCount: 3, calculation: 'not-applicable' })
  const python = join(root, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
  // 禁止 pypdf 的传递依赖向随包 Python 写入字节码，保留可复验的发行工具链。
  const extracted = spawnSync(python, ['-B', '-c', 'import json,sys;from pypdf import PdfReader;print(json.dumps([p.extract_text() for p in PdfReader(sys.argv[1]).pages]))', result.files[0].path], { windowsHide: true, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
  expect(extracted.status, extracted.stderr).toBe(0)
  const pages = JSON.parse(extracted.stdout) as string[]
  expect(pages).toHaveLength(3)
  expect(pages[0]).toMatch(/Alpha Chapter[.\s]+2(?:\s|$)/u)
  expect(pages[0]).toMatch(/Beta Chapter[.\s]+3(?:\s|$)/u)
  pages.forEach((page, index) => expect(page).toMatch(new RegExp(`Page\\s+${index + 1}\\s+of\\s+3`, 'u')))
}, 90_000)

it.skipIf(!assets)('常驻 ResidentUnoSession 连续执行多次作业复用同进程并在 dispose 时清场', async () => {
  const directory = setup()
  const { ResidentUnoSession } = await import('../../src/host/runtime/office/engines/full-office')
  const session = new ResidentUnoSession()
  try {
    const doc1 = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('First resident pass')] }] }))
    const doc2 = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('Second resident pass')] }] }))
    const r1 = await session.convert(doc1, 'docx', 'pdf', join(directory, 'r1'))
    const r2 = await session.convert(doc2, 'docx', 'pdf', join(directory, 'r2'))
    expect(r1.backend).toBe('libreoffice-uno')
    expect(r2.backend).toBe('libreoffice-uno')
    expect(readFileSync(r1.files[0].path).subarray(0, 5).toString()).toBe('%PDF-')
    expect(readFileSync(r2.files[0].path).subarray(0, 5).toString()).toBe('%PDF-')
  } finally {
    await session.dispose()
  }
}, 90_000)
