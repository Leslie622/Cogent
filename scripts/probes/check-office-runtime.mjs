/** M0 可重跑实测：10 份自生成中英文样本，真实随包 Node + 构建后 worker，无模型或 mock。 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell } from 'docx'
import PptxGenJS from 'pptxgenjs'
import ExcelJS from 'exceljs'

const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const toolchainRoot = resolve('resources/runtime/toolchain', target)
const loCandidate = join(toolchainRoot, 'engines/libreoffice')
const fontsCandidate = join(toolchainRoot, 'fonts')
const typstCandidate = join(toolchainRoot, 'engines/typst', process.platform === 'win32' ? 'typst.exe' : 'typst')
if (!process.env.COGENT_LIBREOFFICE_ROOT && existsSync(join(loCandidate, 'program'))) process.env.COGENT_LIBREOFFICE_ROOT = loCandidate
if (!process.env.COGENT_OFFICE_FONTS_DIR && existsSync(fontsCandidate)) process.env.COGENT_OFFICE_FONTS_DIR = fontsCandidate
if (!process.env.COGENT_TYPST && existsSync(typstCandidate)) process.env.COGENT_TYPST = typstCandidate

const root = resolve('tmp/office-m0', `run-${Date.now()}`)
await mkdir(root, { recursive: true })
const node = process.env.COGENT_M0_NODE || resolve('resources/runtime', process.platform === 'win32' ? 'win-x64/bin/node.exe' : `linux-${process.arch}/bin/node`)
const worker = resolve(process.env.COGENT_M0_WORKER ?? 'out/main/office-worker.js')
let sequence = 0
const rows = []
async function job(op, input, extra = {}) {
  const outputDir = join(root, `job-${sequence++}`)
  await mkdir(outputDir, { recursive: true })
  const start = performance.now()
  const result = await new Promise((done, reject) => {
    const child = spawn(node, [worker], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('M0 作业超时')) }, 180_000)
    child.stdout.on('data', data => { stdout += data })
    child.stderr.on('data', data => { stderr += data })
    child.on('error', reject)
    child.on('close', code => {
      clearTimeout(timer)
      try { const frame = JSON.parse(stdout.trim()); if (!frame.ok || code !== 0) throw new Error(`${JSON.stringify(frame.error)} ${stderr}`); done(frame.result) } catch (error) { reject(new Error(`${error.message}\n${stderr}\n${stdout.slice(0, 1000)}`)) }
    })
    child.stdin.end(JSON.stringify({ id: String(sequence), op, params: { input: { path: input }, outputDir, ...extra } }) + '\n')
  })
  rows.push({ input, op, milliseconds: Math.round(performance.now() - start), backend: result.backend, files: result.files.map(file => ({ path: file.relPath, bytes: file.bytes })), warnings: result.warnings })
  return result
}
const samples = []
for (let index = 0; index < 3; index++) {
  const file = join(root, `document-${index}.docx`)
  const document = new Document({ sections: [{ children: [new Paragraph({ text: '中文 English 文档 / 财务审阅', heading: 'Heading1' }), ...Array.from({ length: index === 2 ? 45 : 3 }, (_, n) => new Paragraph({ children: [new TextRun(`第 ${n + 1} 段：营业收入 Revenue ¥1,234.56；同比增长 12%。`)] })), new Table({ width: { size: 100, type: 'pct' }, columnWidths: [4500, 4500], rows: [new TableRow({ children: ['项目 Item', '金额 Amount'].map(text => new TableCell({ width: { size: 4500, type: 'dxa' }, children: [new Paragraph(text)] })) }), new TableRow({ children: ['合计 Total', '42'].map(text => new TableCell({ width: { size: 4500, type: 'dxa' }, children: [new Paragraph(text)] })) })] })] }] })
  await writeFile(file, await Packer.toBuffer(document)); samples.push(file)
}
for (let index = 0; index < 2; index++) {
  const file = join(root, `slides-${index}.pptx`)
  const deck = new PptxGenJS(); deck.layout = 'LAYOUT_WIDE'
  for (let n = 0; n < index + 1; n++) { const slide = deck.addSlide(); slide.addText('中文 English 季度汇报', { x: 0.5, y: 0.5, w: 11, h: 0.8, fontSize: 28 }); slide.addChart(deck.ChartType.bar, [{ name: '收入 Revenue', labels: ['一月', '二月', '三月'], values: [20, 30, 42] }], { x: 1, y: 1.5, w: 10, h: 4 }) }
  await deck.writeFile({ fileName: file }); samples.push(file)
}
for (let index = 0; index < 3; index++) {
  const file = join(root, `workbook-${index}.xlsx`)
  const workbook = new ExcelJS.Workbook(); const input = workbook.addWorksheet('数据'); input.addRows([['项目', '金额'], ['收入 Revenue', 40], ['调整', 2]])
  const summary = workbook.addWorksheet('汇总'); summary.getCell('A1').value = '跨表总计'; summary.getCell('B1').value = { formula: "'数据'!B2+'数据'!B3", result: 0 }; summary.getColumn(1).width = 24
  if (index === 2) for (let n = 2; n < 200; n++) summary.getCell(`B${n}`).value = n
  await workbook.xlsx.writeFile(file); samples.push(file)
  const recalculated = await job('recalculate', file)
  const checked = new ExcelJS.Workbook(); await checked.xlsx.readFile(recalculated.files.find(item => item.path.endsWith('.xlsx')).path)
  if (checked.getWorksheet('汇总').getCell('B1').result !== 42) throw new Error('跨表公式重算失败')
}
for (const input of samples.slice(0, 2)) { const converted = await job('convert', input, { targetFormat: 'pdf' }); samples.push(converted.files.find(file => file.path.endsWith('.pdf')).path) }
for (const input of samples) await job('render', input, { options: { scale: 0.75 } })
const renderTimes = rows.filter(row => row.op === 'render').map(row => row.milliseconds).sort((a, b) => a - b)
const report = { generatedAt: new Date().toISOString(), platform: process.platform, arch: process.arch, node, nodeVersion: await new Promise(done => { const child = spawn(node, ['--version']); let value = ''; child.stdout.on('data', data => { value += data }); child.on('close', () => done(value.trim())) }), sampleCount: samples.length, formulaExpected: 42, formulaPassed: true, renderP95ms: renderTimes[Math.ceil(renderTimes.length * 0.95) - 1], rows, unverified: ['Linux x64/arm64 ABI ≤ GLIBC_2.28', '人工版面核对', 'Windows Defender 首次扫描与干净离线目标机', '许可法律审阅'] }
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n')
await writeFile(resolve(`tmp/office-m0/${process.env.COGENT_M0_WORKER ? 'packaged-report' : 'report'}.json`), JSON.stringify({ ...report, worker, root }, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
