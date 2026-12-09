/** 生产技能库写出真实OOXML并核负例，避免只有接口桩通过而技能无法调用。 */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { unzipSync, strFromU8 } from 'fflate'
import type { Document as DocxDocument, Paragraph, Table } from 'docx'

interface DocxKit {
  docx: typeof import('docx')
  DOCX_PRESETS: Record<'modern' | 'formal' | 'compact', { font: string; headingFont: string; monoFont: string }>
  ChartRun: typeof import('docx/charts')['ChartRun']
  sectionGeometry(this: void, opts?: { width?: number; height?: number }): { contentWidth: number; contentHeight: number; page: unknown }
  headerBlock(this: void, opts: { title: string; subtitle?: string; width?: number; preset?: string; accent?: string; font?: string; border?: boolean }): Paragraph[]
  autoColumnWidths(this: void, rows: Array<Array<unknown>>, width: number, opts?: { minColumnWidth?: number }): number[]
  callout(this: void, content: string, opts?: { title?: string; width?: number }): Table
  coverSection(this: void, opts: { title: string; subtitle?: string; metadata?: Array<[string, string]> }): Record<string, unknown>
  tocSection(this: void, opts?: { heading?: string }): Record<string, unknown>
  nativeTable(this: void, rows: Array<Array<unknown>>, options: { width: number; columnWidths?: number[]; zebra?: boolean; keepTogether?: boolean; estimatedHeight?: number; contentHeight?: number }): Table
  newDocument(this: void, children: Array<Paragraph | Table>, options: { geometry: ReturnType<DocxKit['sectionGeometry']>; preset?: string }): DocxDocument
  multiSectionDocument(this: void, sections: Array<Record<string, unknown>>, options?: { preset?: string }): DocxDocument
  saveDocument(this: void, document: DocxDocument, destination: string): Promise<string>
}
interface PptxKit {
  writeSlideSpec(this: void, spec: unknown, destination: string): Promise<{ pages: Array<{ boxes: Array<{ x: number }> }> }>
  loadFont(this: void, input: { path: string; family: string }): Promise<unknown>
  measureText(this: void, text: string, options: { font: unknown; fontSize?: number; bold?: boolean; italic?: boolean; width: number }): { text: string; lines: number; height: number; fontSha256: string }
}

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const kit = (format: string) => pathToFileURL(resolve(`src/plugins/office/kit/${format}/index.mjs`)).href
const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const runtime = resolve(process.env.COGENT_TEST_TOOLCHAIN_ROOT ?? (existsSync(`resources/runtime/toolchain/${target}/runtime.json`) ? `resources/runtime/toolchain/${target}` : `tmp/toolchain-builds/${target}`))
const font = { path: join(runtime, 'fonts/NotoSansSC-Regular.ttf'), family: 'Noto Sans SC' }
const python = join(runtime, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
const nativeNode = resolve('resources/runtime', target, 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
const office = join(runtime, 'bin', process.platform === 'win32' ? 'cogent-office.exe' : 'cogent-office')

it('DOCX薄原语实际写出等比列宽/grid/cell与页脚，支持预设/callout/自动列宽，超版芯约束在写出前拒绝', async () => {
  const { docx, DOCX_PRESETS, ChartRun, sectionGeometry, headerBlock, autoColumnWidths, callout, coverSection, tocSection, nativeTable, newDocument, multiSectionDocument, saveDocument } = await import(/* @vite-ignore */ kit('docx')) as DocxKit
  expect(DOCX_PRESETS.modern.font).toBe('Noto Sans SC')
  const root = mkdtempSync(join(tmpdir(), 'cogent-docx-kit-')); roots.push(root)
  const geometry = sectionGeometry(), columns = [2000, geometry.contentWidth - 2000]
  const autoCols = autoColumnWidths([['编号', '详细项目描述说明', '金额'], ['01', '差旅住宿及交通报销清单说明文字', '¥1,280.00']], geometry.contentWidth)
  expect(autoCols.reduce((a, b) => a + b, 0)).toBe(geometry.contentWidth)
  expect(autoCols[1]).toBeGreaterThan(autoCols[0])
  const table = nativeTable([['项目', '说明'], ['交付', '原生表格']], { width: geometry.contentWidth, columnWidths: columns })
  const numericTable = nativeTable([['品名', '合计'], [{ text: '服务费', bold: true }, { text: '¥880.00', bold: true }], [new docx.TextRun('差旅'), null]], { width: geometry.contentWidth, zebra: true })
  const header = headerBlock({ title: '测试标题', subtitle: '票据范围说明', width: geometry.contentWidth })
  const notice = callout('单节直出摘要盒', { title: '结论', width: geometry.contentWidth })
  const output = join(root, 'report.docx')
  const chart = new ChartRun({ type: 'column', categories: ['一月', '二月'], series: [{ name: '交付', values: [32, 40] }], transformation: { width: 500, height: 250 } })
  await saveDocument(newDocument([...header, notice, new docx.Paragraph('正文'), table, numericTable, new docx.Paragraph({ children: [chart, new docx.Math({ children: [new docx.MathFraction({ numerator: [new docx.MathRun('a')], denominator: [new docx.MathRun('b')] })] })] })], { geometry }), output)
  const archive = unzipSync(readFileSync(output)), xml = strFromU8(archive['word/document.xml'])
  expect(xml).toContain(`w:w="${geometry.contentWidth}"`)
  for (const column of columns) { expect(xml).toContain(`<w:gridCol w:w="${column}"/>`); expect(xml).toContain(`<w:tcW w:type="dxa" w:w="${column}"/>`) }
  expect(xml).toContain('w:val="clear"')
  expect(xml).not.toContain('w:val="solid"')
  expect(xml).not.toContain('[object Object]')
  expect(xml).toContain('w:space="6"')
  expect(xml).toContain('w:after="220"')
  expect(xml).toContain('<w:jc w:val="right"/>')
  expect(strFromU8(archive['word/footer1.xml'])).toContain('PAGE')
  expect(strFromU8(archive['word/styles.xml'])).toContain('<w:outlineLvl w:val="0"/>')
  expect(xml).toContain('oMath')
  expect(Object.keys(archive).some(name => /^word\/charts\/chart.*\.xml$/.test(name))).toBe(true)
  expect(Object.keys(archive).some(name => /embeddings\/.*\.xlsx$/.test(name))).toBe(true)
  const multi = join(root, 'multi.docx')
  await saveDocument(multiSectionDocument([coverSection({ title: '年度汇总', metadata: [['部门', '研发']] }), tocSection(), { properties: { page: geometry.page }, children: [new docx.Paragraph('正文')] }]), multi)
  expect(strFromU8(unzipSync(readFileSync(multi))['word/document.xml'])).toContain('TOC')
  expect(() => nativeTable([['A', 'B']], { width: 1000 })).toThrow('TABLE_COLUMN_CONSTRAINT')
  expect(() => autoColumnWidths([Array<string>(14).fill('X')], geometry.contentWidth)).toThrow('TABLE_WIDTH_OVERFLOW')
  expect(() => nativeTable([['A']], { width: 5000, keepTogether: true, estimatedHeight: 2000, contentHeight: 1000 })).toThrow('HEIGHT_BUDGET')
}, 90_000)

it.skipIf(!existsSync(font.path))('SlideSpec用真实字体和Yoga生成原生图表/数据/表格/备注/主题，字体与文本溢出分别拒绝', async () => {
  const { writeSlideSpec, loadFont, measureText } = await import(/* @vite-ignore */ kit('pptx')) as PptxKit
  const root = mkdtempSync(join(tmpdir(), 'cogent-pptx-kit-')); roots.push(root)
  const spec = { version: 1, font, theme: { accent1: '123456' }, slides: [{ notes: '演讲者备注 42', padding: 0.4, gap: 0.2, elements: [
    { id: 'title', type: 'text', text: '季度回顾 Native report', fontSize: 28, bold: true, layout: { w: 12, h: 0.8 } },
    { id: 'data', type: 'chart', chartType: 'bar', layout: { w: 12, h: 3 }, series: [{ name: '交付', labels: ['一月', '二月'], values: [32, 40] }] },
    { id: 'table', type: 'table', rows: [['项目', '数量'], ['交付', 72]], layout: { w: 12, h: 1.2 } }
  ] }] }
  const destination = join(root, 'report.pptx'), report = await writeSlideSpec(spec, destination)
  expect(report).toMatchObject({ geometry: 'pass', textMeasurement: 'pass', visual: 'unverified' })
  expect(report.pages[0].boxes[0].x).toBeCloseTo(0.4)
  const archive = unzipSync(readFileSync(destination))
  expect(Object.keys(archive).some(name => /^ppt\/embeddings\/.*\.xlsx$/.test(name))).toBe(true)
  expect(strFromU8(archive['ppt/charts/chart1.xml'])).toContain('<c:v>32</c:v>')
  expect(strFromU8(archive['ppt/slides/slide1.xml'])).toContain('季度回顾')
  expect(strFromU8(archive['ppt/slides/slide1.xml'])).toContain('<a:tbl>')
  expect(strFromU8(archive['ppt/notesSlides/notesSlide1.xml'])).toContain('演讲者备注 42')
  expect(strFromU8(archive['ppt/theme/theme1.xml'])).toContain('<a:accent1><a:srgbClr val="123456"/></a:accent1>')
  const overflowing = structuredClone(spec); overflowing.slides[0].elements = [{ type: 'text', text: '正文'.repeat(100), fontSize: 24, layout: { w: 1, h: 0.1 } }] as never
  await expect(writeSlideSpec(overflowing, join(root, 'bad.pptx'))).rejects.toThrow('TEXT_OVERFLOW')
  expect(existsSync(join(root, 'bad.pptx'))).toBe(false)
  const face = await loadFont(font)
  // CJK + 英文词边界断行：英文单词保持完整换行，不被腰斩
  const wrapped = measureText('项目 Quarterly Performance Review Summary', { font: face, fontSize: 20, width: 2.2 })
  expect(wrapped.text.split('\n').every(line => !line.endsWith('Qu') && !line.endsWith('Per'))).toBe(true)
  expect(() => measureText('\u{10FFFF}', { font: face, width: 3 })).toThrow('FONT_MISSING_GLYPHS')
})

it.skipIf(!existsSync(join(runtime, 'fonts/Carlito-Regular.ttf')))('共用字体角色使用实际family/字节并由canvas命中，别名不是系统字体猜测', async () => {
  type Identity = { family: string; sha256: string; path: string }
  const fonts = await import(/* @vite-ignore */ pathToFileURL(resolve('src/plugins/office/kit/shared/font-roles.mjs')).href) as { resolveFontRole(this: void, role: string, options: { fontsDir: string; text: string }): Promise<Identity>; typstFontRoles(this: void): string; htmlFontFaces(this: void, roles: string[], options: { fontsDir: string; text: string; weight?: string }): Promise<{ css: string; fonts: Identity[] }> }
  const resolved = await fonts.resolveFontRole('Calibri', { fontsDir: join(runtime, 'fonts'), text: 'Office 123' })
  expect(resolved.family).toBe('Carlito')
  expect(resolved.sha256).toHaveLength(64)
  expect(fonts.typstFontRoles()).toContain('math: "STIX Two Math"')
  const html = await fonts.htmlFontFaces(['Calibri', 'Calibri'], { fontsDir: join(runtime, 'fonts'), text: 'Office 123' })
  expect(html.fonts).toEqual([resolved])
  expect(html.css).toContain('font-family:"Calibri"')
  expect(Buffer.from(html.css.match(/base64,([^)]*)/u)![1], 'base64')).toEqual(readFileSync(resolved.path))
  const bold = await fonts.htmlFontFaces(['Calibri'], { fontsDir: join(runtime, 'fonts'), text: 'Bold', weight: 'bold' })
  expect(bold.css).toContain('font-weight:700')
  expect(bold.fonts[0].sha256).not.toBe(resolved.sha256)
  const { loadFont, measureText } = await import(/* @vite-ignore */ kit('pptx')) as PptxKit
  const face = await loadFont({ path: resolved.path, family: resolved.family })
  expect(measureText('Office 123', { font: face, width: 3 })).toMatchObject({ fontSha256: resolved.sha256 })
  await expect(fonts.resolveFontRole('Calibri', { fontsDir: join(runtime, 'fonts'), text: '中文' })).rejects.toThrow('MISSING_GLYPHS')
}, 90_000)

it('Python生产库：跨run窄补丁/模板沙箱/公式三态/复杂部件保真正反例', () => {
  if (!existsSync(python)) return
  const result = spawnSync(python, [resolve('tests/fixtures/office-kit-regressions.py')], { windowsHide: true, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...(existsSync(office) && { COGENT_OFFICE: office }), COGENT_NODE: nativeNode, COGENT_OFFICE_WORKER: resolve('out/main/office-worker.js'), COGENT_OFFICE_FONTS_DIR: join(runtime, 'fonts') } })
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  expect(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!)).toMatchObject({ status: 'pass' })
}, 90_000)

it.skipIf(!existsSync(join(runtime, 'engines/typst', process.platform === 'win32' ? 'typst.exe' : 'typst')) || !existsSync(python))('随包PDF API经真实CLI编译内联宏、固定字体/数学与禁外包负例', () => {
  const result = spawnSync(python, [resolve('tests/fixtures/office-pdf-kit-regressions.py')], { windowsHide: true, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', COGENT_OFFICE: office, COGENT_NODE: nativeNode, COGENT_OFFICE_WORKER: resolve('out/main/office-worker.js'), COGENT_OFFICE_FONTS_DIR: join(runtime, 'fonts') } })
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  expect(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!)).toMatchObject({ status: 'pass' })
}, 90_000)
