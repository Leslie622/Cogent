/**
 * 办公转换/渲染/重算引擎（docs/计划/办公套件重构方案后续-v2.md）—— 在 OfficeRuntimeOwner 监管的独立 worker 内运行。
 *
 * 统一架构：
 * - `libreoffice-uno`：唯一的原生办公后端（随包裁剪版无头 LibreOffice + 常驻 PyUNO 守护），承担 DOCX/PPTX/XLSX 转 PDF/ODF、域更新与 Calc 公式重算；
 * - `pdfjs-dist` + `@napi-rs/canvas`：唯一的 PDF → PNG 光栅化引擎（绑定页 relPath 身份、禁止重复页、随包 TrueType 字体映射）；
 * - `typst`：随包离线 Typst PDF 排版；
 * - `javascript`：随包纯 JS 结构转换（XLSX ↔ CSV/JSON/重存、DOCX/PPTX → 文本/HTML、PDF → 文本与页面光栅）。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, posix, win32 } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { OfficeEngineError, OFFICE_LIMITS, readInput, type OfficeInput } from './input'
export { OfficeEngineError, OFFICE_LIMITS, readInput, type OfficeInput } from './input'
import { readOfficeXml, validateOfficePackage } from './archive'
import ExcelJS from 'exceljs'
import { parseDocumentModel } from './document-model'
import { compileTypst, typstAvailable } from './engines/typst'
import { fullOfficeConvert, fullOfficeProgram, ResidentUnoSession } from './engines/full-office'
import { nodePdfjsAssets } from '../files/pdfjs-assets'

export type OfficeFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx'
export const OFFICE_FORMATS: readonly OfficeFormat[] = ['pdf', 'docx', 'pptx', 'xlsx']

export type OfficeBackend = 'javascript' | 'libreoffice-uno' | 'typst' | 'electron-chromium-static'

export interface OfficeJobResult {
  outputDir: string
  files: Array<{ path: string; relPath: string; mime: string; bytes: number }>
  backend: OfficeBackend
  warnings: string[]
  details?: Record<string, unknown>
  /** Owner 核验的实际执行版本摘要；仅绑定随包可信身份的后端可签入缓存。 */
  executionIdentity?: { engineId: string; engineVersion: string; fontIdentity?: string; cacheable: boolean }
}

export function detectFormat(name: string): OfficeFormat | undefined {
  const ext = extname(name).toLowerCase()
  if (ext === '.pdf') return 'pdf'
  if (ext === '.docx') return 'docx'
  if (ext === '.pptx') return 'pptx'
  if (ext === '.xlsx' || ext === '.xlsm') return 'xlsx'
  return undefined
}

const decodeXml = (data: Uint8Array): string => new TextDecoder('utf-8', { fatal: false }).decode(data)
/** 原生引擎会嗅探内容；改名为 PDF 的 ZIP 也须先过门禁，不能只信扩展名。 */
export function validateNativeInput(bytes: Buffer, source: OfficeFormat): void {
  if (source !== 'pdf' || (bytes[0] === 0x50 && bytes[1] === 0x4b)) validateOfficePackage(bytes)
}
const stripTags = (xml: string): string => xml.replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n').replace(/<[^>]+>/g, '')
const decodeEntities = (text: string): string => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

/** DOCX 正文：段落 → 行；保留页眉页脚/批注/修订存在性统计 */
function docxToText(entries: Record<string, Uint8Array>): { text: string; details: Record<string, unknown> } {
  const document = decodeXml(entries['word/document.xml'] ?? new Uint8Array())
  const paragraphs = document.split(/<w:p[ >]/).slice(1).map((chunk) => decodeEntities(stripTags(chunk.split('</w:p>')[0])))
  const text = paragraphs.join('\n').replace(/\n{3,}/g, '\n\n')
  return {
    text,
    details: {
      paragraphs: paragraphs.length,
      hasComments: Object.hasOwn(entries, 'word/comments.xml'),
      hasRevisions: /<w:(ins|del)[ >]/.test(document),
      headers: Object.keys(entries).filter((k) => /^word\/header\d*\.xml$/.test(k)).length,
      footers: Object.keys(entries).filter((k) => /^word\/footer\d*\.xml$/.test(k)).length
    }
  }
}

/** DOCX → 简化 HTML（段落 / 标题层级 / 表格），供面板与转换链路复用；不承诺样式保真 */
function docxToHtml(entries: Record<string, Uint8Array>): string {
  const document = decodeXml(entries['word/document.xml'] ?? new Uint8Array())
  const tables = document.split(/<w:tbl>/).length - 1
  const body = document
    .replace(/<w:tbl>/g, '\n<table>\n').replace(/<\/w:tbl>/g, '\n</table>\n')
    .replace(/<w:tr[ >]/g, '<tr ').replace(/<\/w:tr>/g, '</tr>')
    .replace(/<w:tc>/g, '<td>').replace(/<\/w:tc>/g, '</td>')
    .replace(/<w:p([ >])([^>]*)>/g, (_m, sep: string, attrs: string) => {
      const style = /w:pStyle w:val="Heading(\d)"/.exec(attrs) || /w:pStyle w:val="([^"]*)"/.exec(attrs)
      const heading = /Heading(\d)/.exec(attrs)
      const tag = heading !== null ? `h${heading[1]}` : style !== null && /^(Title|Subtitle)/.test(style[0]) ? 'h1' : 'p'
      return `<${tag}${sep === ' ' ? '' : ''}>`
    })
    .replace(/<\/w:p>/g, (full) => full)
  const paragraphs = body.split(/<\/w:p>/).map((chunk) => {
    const open = /<(h\d|p)>/.exec(chunk)
    if (open === null) return decodeEntities(stripTags(chunk))
    return chunk.replace(/^.*<(h\d|p)>/s, `<$1>`) + `</${open[1]}>`
  })
  return `<!doctype html><html><head><meta charset="utf-8"><title>document</title></head><body>${paragraphs.join('\n').replace(/<[^>]+>/g, (tag) => /^<\/?(h\d|p|table|tr|td)>$/.test(tag) ? tag : '')}${tables > 0 ? '' : ''}</body></html>`
}

/** PPTX：按幻灯片序号提取形状文本与备注 */
function pptxToText(entries: Record<string, Uint8Array>): { text: string; details: Record<string, unknown> } {
  const slideNumbers = Object.keys(entries).flatMap((k) => { const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(k); return m === null ? [] : [Number(m[1])] }).sort((a, b) => a - b)
  const sections = slideNumbers.map((n) => {
    const xml = decodeXml(entries[`ppt/slides/slide${n}.xml`])
    const texts = xml.split(/<a:p>/).slice(1).map((p) => decodeEntities(stripTags(p.split('</a:p>')[0]))).filter((t) => t.trim().length > 0)
    const notes = entries[`ppt/notesSlides/notesSlide${n}.xml`]
    return [`## Slide ${n}`, ...texts, ...(Object.hasOwn(entries, `ppt/notesSlides/notesSlide${n}.xml`) ? ['（备注）', decodeEntities(stripTags(decodeXml(notes))).trim()] : [])].join('\n')
  })
  return { text: sections.join('\n\n'), details: { slides: slideNumbers.length, charts: Object.keys(entries).filter((k) => /^ppt\/charts\/chart\d+\.xml$/.test(k)).length } }
}

/** 合并随包字体目录与平台系统默认字体目录，供排版与渲染按统一优先级解析。 */
export function resolveOfficeFontDirectories(
  bundledDir: string | undefined = process.env.COGENT_OFFICE_FONTS_DIR,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string[] {
  const dirs: string[] = []
  const push = (dir: string | undefined): void => {
    const trimmed = dir?.trim()
    if (trimmed && !dirs.includes(trimmed)) dirs.push(trimmed)
  }
  push(bundledDir)
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? 'C:\\Windows'
    const localAppData = env.LOCALAPPDATA ?? (home ? win32.join(home, 'AppData', 'Local') : undefined)
    push(win32.join(systemRoot, 'Fonts'))
    if (localAppData) push(win32.join(localAppData, 'Microsoft', 'Windows', 'Fonts'))
  } else if (platform === 'darwin') {
    if (home) push(posix.join(home, 'Library', 'Fonts'))
    push('/Library/Fonts')
    push('/System/Library/Fonts')
  } else {
    const xdgHome = env.XDG_DATA_HOME ?? (home ? posix.join(home, '.local', 'share') : undefined)
    if (xdgHome) push(posix.join(xdgHome, 'fonts'))
    for (const entry of (env.XDG_DATA_DIRS ?? '/usr/local/share:/usr/share').split(':')) {
      if (entry.trim()) push(posix.join(entry.trim(), 'fonts'))
    }
    if (home) push(posix.join(home, '.fonts'))
  }
  return dirs
}

let registeredFontsDir: string | undefined
function registerBundledCanvasFonts(GlobalFonts: { registerFromPath: (path: string) => unknown }): void {
  const fontsDir = process.env.COGENT_OFFICE_FONTS_DIR?.trim()
  if (!fontsDir || fontsDir === registeredFontsDir || !existsSync(fontsDir)) return
  try {
    for (const file of readdirSync(fontsDir)) {
      if (/\.(?:ttf|otf)$/i.test(file)) GlobalFonts.registerFromPath(join(fontsDir, file))
    }
    registeredFontsDir = fontsDir
  } catch {
    /* 字体注册失败仍继续依赖 PDF 内嵌字形或系统回退 */
  }
}

async function pdfToText(bytes: Buffer): Promise<{ text: string; details: Record<string, unknown> }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const document = await pdfjs.getDocument({ data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), ...nodePdfjsAssets(), useSystemFonts: true, isEvalSupported: false }).promise
  const pages: string[] = []
  let chars = 0
  for (let n = 1; n <= document.numPages; n++) {
    const page = await document.getPage(n)
    const content = await page.getTextContent()
    const lineItems = content.items.map((item) => ('str' in item ? item.str : '')).join(' ')
    pages.push(`## Page ${n}\n${lineItems}`)
    chars += lineItems.length
    if (chars > OFFICE_LIMITS.textChars) { pages.push('[truncated]'); break }
  }
  const info = { pages: document.numPages, info: await document.getMetadata().catch(() => null) }
  await document.destroy()
  return { text: pages.join('\n\n'), details: { pages: info.pages, producer: (info.info as { info?: { Producer?: string } } | null)?.info?.Producer } }
}

const MIME: Record<string, string> = { '.csv': 'text/csv', '.json': 'application/json', '.txt': 'text/plain', '.html': 'text/html', '.png': 'image/png', '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }

function collect(outputDir: string): OfficeJobResult['files'] {
  const files: OfficeJobResult['files'] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) { walk(full); continue }
      files.push({ path: full, relPath: full.slice(outputDir.length + 1).split('\\').join('/'), mime: MIME[extname(name)] ?? 'application/octet-stream', bytes: st.size })
    }
  }
  walk(outputDir)
  return files.sort((a, b) => a.relPath.localeCompare(b.relPath))
}

/** 单元格值 → 文本：公式取缓存 result，富文本取拼接，超链接取 text，错误取 error 码，Date 用 ISO */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  if ('result' in record) return cellText(record.result)
  if ('error' in record) return String(record.error)
  if ('richText' in record && Array.isArray(record.richText)) return record.richText.map((item) => cellText((item as { text?: unknown }).text)).join('')
  if ('text' in record) return cellText(record.text)
  if (value instanceof Date) return value.toISOString()
  return ''
}

function writeText(outputDir: string, name: string, text: string): void {
  mkdirSync(outputDir, { recursive: true })
  writeFileSync(join(outputDir, name), text)
}

export interface OfficeEngine {
  readonly backend: OfficeBackend
  capabilities(): { convert: Array<[OfficeFormat, string]>; render: OfficeFormat[]; recalculate: OfficeFormat[]; compile?: string[]; fullOffice?: boolean }
  convert(input: OfficeInput, targetFormat: string, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult>
  render(input: OfficeInput, outputDir: string, options: { pages?: number[]; scale?: number }, signal?: AbortSignal): Promise<OfficeJobResult>
  recalculate(input: OfficeInput, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult>
  updateFields(input: OfficeInput, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult>
  dispose(): Promise<void>
}

export function createEngine(unoSession?: ResidentUnoSession): OfficeEngine {
  const nativeReady = (): boolean => fullOfficeProgram() !== undefined
  const runUno = (bytes: Buffer, source: OfficeFormat, target: string, outputDir: string, signal: AbortSignal | undefined, op: 'convert' | 'recalculate' | 'update_fields'): Promise<OfficeJobResult> =>
    unoSession !== undefined ? unoSession.convert(bytes, source, target, outputDir, signal, op) : fullOfficeConvert(bytes, source, target, outputDir, signal)
  const rasterizePdf = async (bytes: Buffer, source: OfficeFormat, outputDir: string, options: { pages?: number[]; scale?: number }, backend: OfficeBackend, signal?: AbortSignal): Promise<OfficeJobResult> => {
    const pages = (options.pages ?? []).filter((n) => Number.isInteger(n) && n >= 1).slice(0, OFFICE_LIMITS.renderPages)
    // 严格拒绝重复页请求，避免同名 PNG 被覆盖后错认页面身份。
    if (new Set(pages).size !== pages.length) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '页码列表不能包含重复页')
    const scale = Math.min(Math.max(options.scale ?? OFFICE_LIMITS.defaultRenderScale, 0.25), OFFICE_LIMITS.renderScale)
    const cssScale = scale * (96 / 72)
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const canvas = await import('@napi-rs/canvas')
    registerBundledCanvasFonts(canvas.GlobalFonts)
    const document = await pdfjs.getDocument({ data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), ...nodePdfjsAssets(), useSystemFonts: true, isEvalSupported: false }).promise
    mkdirSync(outputDir, { recursive: true })
    const targets = pages.length > 0 ? pages : Array.from({ length: Math.min(document.numPages, OFFICE_LIMITS.renderPages) }, (_v, i) => i + 1)
    const padWidth = Math.max(3, String(document.numPages).length)
    const rendered: Array<{ relPath: string; page: number; width: number; height: number }> = []
    const warnings: string[] = []
    try {
      for (const n of targets) {
        signal?.throwIfAborted()
        if (n > document.numPages) { warnings.push(`第 ${n} 页超出范围（共 ${document.numPages} 页）`); continue }
        const page = await document.getPage(n)
        const viewport = page.getViewport({ scale: cssScale })
        if (viewport.width * viewport.height > OFFICE_LIMITS.renderMaxPixels) throw new OfficeEngineError('OFFICE_LIMIT', `第 ${n} 页渲染像素超过上限`)
        const surface = canvas.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
        await page.render({ canvasContext: surface.getContext('2d'), viewport } as unknown as Parameters<typeof page.render>[0]).promise
        const relPath = `page-${String(n).padStart(padWidth, '0')}.png`
        writeFileSync(join(outputDir, relPath), surface.toBuffer('image/png'))
        rendered.push({ relPath, page: n, width: surface.width, height: surface.height })
      }
    } finally { await document.destroy() }
    if (rendered.length === 0) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '没有可渲染的页面')
    return { outputDir, files: collect(outputDir), backend, warnings, details: { pages: rendered, scale, totalPages: document.numPages, sourceFormat: source, pageLayout: 'pdf', rasterEngine: 'pdfjs-canvas' } }
  }

  return {
    get backend(): OfficeBackend { return nativeReady() ? 'libreoffice-uno' : 'javascript' },
    capabilities() {
      const hasUno = nativeReady()
      const convert: Array<[OfficeFormat, string]> = hasUno
        ? [['docx', 'pdf'], ['docx', 'odt'], ['pptx', 'pdf'], ['pptx', 'odp'], ['xlsx', 'pdf'], ['xlsx', 'csv'], ['xlsx', 'ods'], ['xlsx', 'xlsx'], ['xlsx', 'json'], ['docx', 'txt'], ['docx', 'html'], ['pptx', 'txt'], ['pdf', 'txt']]
        : [['xlsx', 'csv'], ['xlsx', 'xlsx'], ['xlsx', 'json'], ['docx', 'txt'], ['docx', 'html'], ['pptx', 'txt'], ['pdf', 'txt']]
      return { convert, render: hasUno ? [...OFFICE_FORMATS] : ['pdf'], recalculate: hasUno ? ['xlsx'] : [], compile: typstAvailable() ? ['typst-pdf'] : [], fullOffice: hasUno }
    },
    async convert(input, targetFormat, outputDir, signal) {
      signal?.throwIfAborted()
      const target = targetFormat.toLowerCase().replace(/^\./, '')
      const { bytes, name } = await readInput(input, signal)
      if (extname(name).toLowerCase() === '.typ') {
        if (target !== 'pdf') throw new OfficeEngineError('OFFICE_UNSUPPORTED', 'Typst 源稿当前仅支持 PDF 定稿')
        return compileTypst(bytes, outputDir, signal)
      }
      const source = detectFormat(name) ?? (bytes.subarray(0, 5).toString() === '%PDF-' ? 'pdf' : undefined)
      if (source === undefined) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '无法识别输入格式（需要 .pdf/.docx/.pptx/.xlsx）')
      if (target === 'model') {
        const model = await parseDocumentModel(bytes, source)
        writeText(outputDir, 'document.json', JSON.stringify(model))
        return { outputDir, files: collect(outputDir), backend: 'javascript', warnings: model.warnings }
      }
      const jsEdge = (source === 'xlsx' && ['csv', 'json', 'xlsx'].includes(target)) ||
        (source === 'docx' && ['txt', 'html'].includes(target)) ||
        (source === 'pptx' && target === 'txt') ||
        (source === 'pdf' && target === 'txt')
      if (!jsEdge) {
        validateNativeInput(bytes, source)
        if (!nativeReady()) throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', `${source} → ${target} 需要随包无头 LibreOffice 引擎`)
        return runUno(bytes, source, target, outputDir, signal, 'convert')
      }
      const warnings: string[] = []
      let details: Record<string, unknown> = { source, target }
      if (source === 'xlsx' && ['csv', 'json', 'xlsx'].includes(target)) {
        validateOfficePackage(bytes)
        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0])
        const sheets = workbook.worksheets.map((s) => s.name)
        details = { ...details, sheets, sheetCount: sheets.length }
        if (target === 'xlsx') {
          await workbook.xlsx.writeFile(join(outputDir, `${basename(name, extname(name))}.xlsx`))
          warnings.push('exceljs 重存不重算公式，缓存值保持原样')
        } else if (target === 'csv') {
          const sheet = workbook.worksheets.at(0)
          if (sheet === undefined) throw new OfficeEngineError('OFFICE_CORRUPT', '工作簿没有工作表')
          const rows = sheet.getSheetValues() as unknown as Array<Array<unknown> | null | undefined>
          writeText(outputDir, `${basename(name, extname(name))}.csv`, rows.slice(1).map((row) => (row ?? []).slice(1).map((cell) => { const s = cellText(cell); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }).join(',')).join('\n'))
          if (sheets.length > 1) warnings.push(`只导出首个工作表「${sheet.name}」（共 ${sheets.length} 个）`)
        } else {
          const json: Record<string, unknown[]> = {}
          for (const sheet of workbook.worksheets) json[sheet.name] = (sheet.getSheetValues() as unknown as Array<Array<unknown> | null | undefined>).slice(1).map((row) => (row ?? []).slice(1).map((cell) => cellText(cell)))
          writeText(outputDir, `${basename(name, extname(name))}.json`, JSON.stringify(json))
        }
      } else if (source === 'docx' && target === 'txt') {
        const { text, details: d } = docxToText(readOfficeXml(bytes))
        writeText(outputDir, `${basename(name, extname(name))}.txt`, text)
        details = { ...details, ...d }
      } else if (source === 'docx' && target === 'html') {
        writeText(outputDir, `${basename(name, extname(name))}.html`, docxToHtml(readOfficeXml(bytes)))
        warnings.push('DOCX→HTML 为结构保真（段落/标题/表格），不保留字体与版式')
      } else if (source === 'pptx' && target === 'txt') {
        const { text, details: d } = pptxToText(readOfficeXml(bytes))
        writeText(outputDir, `${basename(name, extname(name))}.txt`, text)
        details = { ...details, ...d }
      } else {
        const { text, details: d } = await pdfToText(bytes)
        writeText(outputDir, `${basename(name, extname(name))}.txt`, text)
        details = { ...details, ...d }
        warnings.push('PDF 文本按页提取，不还原阅读顺序与表格结构')
      }
      signal?.throwIfAborted()
      return { outputDir, files: collect(outputDir), backend: 'javascript', warnings, details }
    },
    async render(input, outputDir, options, signal) {
      signal?.throwIfAborted()
      const { bytes, name } = await readInput(input, signal)
      const source = detectFormat(name) ?? 'pdf'
      validateNativeInput(bytes, source)
      if (source === 'pdf') return rasterizePdf(bytes, 'pdf', outputDir, options, 'javascript', signal)
      if (!nativeReady()) throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', `${source} 页面渲染需要随包无头 LibreOffice 引擎`)
      const temporary = mkdtempSync(join(tmpdir(), 'cogent-uno-render-'))
      try {
        const pdfResult = await runUno(bytes, source, 'pdf', temporary, signal, 'convert')
        const pdfBytes = await readInput({ path: pdfResult.files[0].path }, signal)
        const rendered = await rasterizePdf(pdfBytes.bytes, source, outputDir, options, 'libreoffice-uno', signal)
        return { ...rendered, warnings: [...pdfResult.warnings, ...rendered.warnings], details: { ...pdfResult.details, ...rendered.details, sourceFormat: source, pageLayout: 'pdf' } }
      } finally { rmSync(temporary, { recursive: true, force: true }) }
    },
    async recalculate(input, outputDir, signal) {
      signal?.throwIfAborted()
      const { bytes, name } = await readInput(input, signal)
      const source = detectFormat(name) ?? 'xlsx'
      if (source !== 'xlsx') throw new OfficeEngineError('OFFICE_UNSUPPORTED', `只有 XLSX 支持公式重算（输入为 ${source}）`)
      validateOfficePackage(bytes)
      if (nativeReady()) return runUno(bytes, 'xlsx', 'xlsx', outputDir, signal, 'recalculate')
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0])
      const formulas: Array<{ sheet: string; cell: string; formula: string; cached: unknown }> = []
      const errors: Array<{ sheet: string; cell: string; error: string }> = []
      for (const sheet of workbook.worksheets) {
        sheet.eachRow((row) => { row.eachCell((cell) => { if (cell.type === ExcelJS.ValueType.Formula) formulas.push({ sheet: sheet.name, cell: cell.address, formula: String(cell.formula), cached: cell.result }); else if (cell.type === ExcelJS.ValueType.Error) errors.push({ sheet: sheet.name, cell: cell.address, error: cellText(cell.value) || 'ERROR' }) }) })
      }
      throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', `跨表公式重算需要随包无头 LibreOffice 引擎；已识别 ${formulas.length} 个公式、${errors.length} 个错误单元格`)
    },
    async updateFields(input, outputDir, signal) {
      signal?.throwIfAborted()
      const { bytes, name } = await readInput(input, signal)
      const source = detectFormat(name)
      if (source === undefined || source === 'pdf') throw new OfficeEngineError('OFFICE_UNSUPPORTED', '域刷新仅支持 DOCX/XLSX/PPTX')
      validateNativeInput(bytes, source)
      if (!nativeReady()) throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', '域刷新需要随包无头 LibreOffice 引擎')
      return runUno(bytes, source, source, outputDir, signal, 'update_fields')
    },
    async dispose() {
      await unoSession?.dispose()
    }
  }
}
