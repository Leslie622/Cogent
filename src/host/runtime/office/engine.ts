/**
 * 办公转换/渲染/重算引擎（docs/计划/插件座实现.md §6.2）—— 在 OfficeRuntimeOwner 监管的独立子进程内运行。
 *
 * 后端分层（诚实保真）：
 * - `javascript`（随包可用，无原生依赖）：XLSX↔CSV/JSON（exceljs）、DOCX/PPTX→文本/HTML（OOXML 解包）、
 *   PDF→文本与 PDF→PNG（pdfjs legacy + @napi-rs/canvas）；
 * - `libreoffice-kit`：固定 0.2.4 原生转换/渲染/重算；未安装报 `OFFICE_BACKEND_REQUIRED`，不隐式回退 WASM。
 * 每次返回所用后端、缺失字体列表与已知限制；不承诺无损。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, posix, relative, win32 } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Converter } from '@deepseek-ai/libreoffice-kit'
import { OfficeEngineError, OFFICE_LIMITS, readInput, type OfficeInput } from './input'
export { OfficeEngineError, OFFICE_LIMITS, readInput, type OfficeInput } from './input'
import { readOfficeXml, validateOfficePackage } from './archive'
import ExcelJS from 'exceljs'
import { parseDocumentModel } from './document-model'

export type OfficeFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx'
export const OFFICE_FORMATS: readonly OfficeFormat[] = ['pdf', 'docx', 'pptx', 'xlsx']

export type OfficeBackend = 'javascript' | 'libreoffice-kit'

export interface OfficeJobResult {
  outputDir: string
  files: Array<{ path: string; relPath: string; mime: string; bytes: number }>
  backend: OfficeBackend
  warnings: string[]
  details?: Record<string, unknown>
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
/** 原生库会嗅探内容；改名为 PDF 的 ZIP 也须先过门禁，不能只信扩展名。 */
function validateNativeInput(bytes: Buffer, source: OfficeFormat): void {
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

async function pdfToText(bytes: Buffer): Promise<{ text: string; details: Record<string, unknown> }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const document = await pdfjs.getDocument({ data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), useSystemFonts: true, isEvalSupported: false }).promise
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

/** 原生后端合同；具体包仅在独立 worker 中定位和装载。 */
export interface OfficeNativeBackend {
  readonly name: 'libreoffice-kit'
  convert(input: Buffer, source: OfficeFormat, target: string, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult>
  render(input: Buffer, source: OfficeFormat, outputDir: string, options: { pages?: number[]; scale?: number }, signal?: AbortSignal): Promise<OfficeJobResult>
  recalculate(input: Buffer, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult>
}

/**
 * 合并平台默认系统/用户字体目录与随包字体目录。
 * @deepseek-ai/libreoffice-kit 显式传入 fontDirectories 时会替换默认 systemFontDirectories()，
 * 因此必须显式并入系统目录，既确保断网 Linux 加载随包中文字体，又不丢失系统已有字体。
 */
export function resolveOfficeFontDirectories(
  bundledFontsDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string[] {
  const dirs: string[] = []
  if (bundledFontsDir !== undefined && bundledFontsDir.trim() !== '') {
    dirs.push(bundledFontsDir.trim())
  }
  if (platform === 'win32') {
    dirs.push(
      win32.join(env.SystemRoot ?? 'C:\\Windows', 'Fonts'),
      win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts')
    )
  } else if (platform === 'darwin') {
    dirs.push('/System/Library/Fonts', '/Library/Fonts', posix.join(home, 'Library/Fonts'))
  } else {
    const shared = (env.XDG_DATA_DIRS ?? '/usr/local/share:/usr/share').split(':').filter(Boolean)
    for (const root of shared) dirs.push(posix.join(root, 'fonts'))
    dirs.push(posix.join(home, '.fonts'), posix.join(env.XDG_DATA_HOME ?? posix.join(home, '.local/share'), 'fonts'))
  }
  return [...new Set(dirs)]
}

/** 视觉验收以最终 PDF 分页为准，避免编辑视图的节页码、域底纹和 Calc 数据区裁切。 */
export async function renderNativePdfPages(
  converter: Pick<Converter, 'convert' | 'renderImages'>,
  inputPath: string,
  source: OfficeFormat,
  outputDir: string,
  options: { pages?: number[]; scale?: number },
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  let pdfPath = inputPath
  let exportFonts: string[] = []
  if (source !== 'pdf') {
    // 中间 PDF 只属于本次私有输入目录，不混入对外产物清单。
    pdfPath = join(dirname(inputPath), 'rendered.pdf')
    const converted = await converter.convert({ inputPath, outputPath: pdfPath }, signal)
    exportFonts = converted.missingFonts
  }
  signal?.throwIfAborted()
  const result = await converter.renderImages({
    inputPath: pdfPath,
    outputDir: join(outputDir, 'pages'),
    ...(options.pages !== undefined && options.pages.length > 0 && { pages: options.pages }),
    dpi: 96 * Math.min(Math.max(options.scale ?? 1.5, 0.25), 2),
    maxPages: OFFICE_LIMITS.renderPages,
    maxPixels: 16_777_216
  }, signal)
  return {
    missingFonts: [...new Set([...exportFonts, ...result.missingFonts])],
    // 文件清单随后独立排序；用实际输出身份关联页码，不能靠数组下标或序号文件名。
    pages: result.images.map(image => ({ relPath: relative(outputDir, image.path).split('\\').join('/'), page: image.page, width: image.width, height: image.height })),
    totalPages: result.pageCount,
    sourceFormat: source,
    pageLayout: 'pdf',
    rasterEngine: result.rasterEngine
  }
}

/** 原生 Kit 只在 owner 监管的 worker 内加载；拒绝隐式 WASM 回落。 */
export async function loadNativeBackend(kitRoot: string | undefined): Promise<OfficeNativeBackend | undefined> {
  const require = createRequire(kitRoot === undefined ? import.meta.url : join(kitRoot, 'package.json'))
  let entry: string
  try { entry = require.resolve('@deepseek-ai/libreoffice-kit') } catch { return undefined }
  const kit = await import(pathToFileURL(entry).href) as typeof import('@deepseek-ai/libreoffice-kit')
  const bundledFontsRaw = process.env.COGENT_OFFICE_FONTS_DIR?.trim()
  const fontDirectories = bundledFontsRaw !== undefined && bundledFontsRaw !== '' && existsSync(bundledFontsRaw)
    ? resolveOfficeFontDirectories(bundledFontsRaw)
    : undefined
  const run = async (bytes: Buffer, source: OfficeFormat, outputDir: string, signal: AbortSignal | undefined, operation: (converter: Converter, inputPath: string) => Promise<Record<string, unknown>>): Promise<OfficeJobResult> => {
    signal?.throwIfAborted()
    mkdirSync(outputDir, { recursive: true })
    const temp = mkdtempSync(join(tmpdir(), 'cogent-office-'))
    let converter: Converter | undefined
    try {
      const inputPath = join(temp, `input.${source}`)
      writeFileSync(inputPath, bytes)
      converter = await kit.createConverter({
        maxInputBytes: OFFICE_LIMITS.inputBytes,
        maxOutputBytes: 128 * 1024 * 1024,
        maxUncompressedBytes: 256 * 1024 * 1024,
        timeoutMs: 120_000,
        ...(fontDirectories !== undefined && { fontDirectories })
      })
      if (converter.backend !== 'native') throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', '当前平台缺少原生 LibreOffice Kit 资产')
      const details = await operation(converter, inputPath)
      const files = collect(outputDir)
      if (files.reduce((sum, file) => sum + file.bytes, 0) > 128 * 1024 * 1024) throw new OfficeEngineError('OFFICE_LIMIT', '办公输出总量超限')
      return { outputDir, files, backend: 'libreoffice-kit', warnings: Array.isArray(details.missingFonts) ? details.missingFonts.map(font => `缺失字体：${String(font)}`) : [], details }
    } finally { await converter?.dispose(); rmSync(temp, { recursive: true, force: true }) }
  }
  return {
    name: 'libreoffice-kit',
    convert: (input, source, target, outputDir, signal) => {
      if (!/^(pdf|docx|odt|txt|xlsx|ods|csv|pptx|odp)$/.test(target)) throw new OfficeEngineError('OFFICE_UNSUPPORTED', `不支持目标格式 ${target}`)
      return run(input, source, outputDir, signal, async (converter, inputPath) => ({ ...await converter.convert({ inputPath, outputPath: join(outputDir, `converted.${target}`) }, signal) }))
    },
    render: (input, source, outputDir, options, signal) => run(input, source, outputDir, signal,
      (converter, inputPath) => renderNativePdfPages(converter, inputPath, source, outputDir, options, signal)),
    recalculate: (input, outputDir, signal) => run(input, 'xlsx', outputDir, signal, async (converter, inputPath) => ({ ...await converter.recalculate({ inputPath, outputPath: join(outputDir, 'recalculated.xlsx') }, signal) }))
  }
}

export interface OfficeEngine {
  readonly backend: OfficeBackend
  capabilities(): { convert: Array<[OfficeFormat, string]>; render: OfficeFormat[]; recalculate: OfficeFormat[] }
  convert(input: OfficeInput, targetFormat: string, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult>
  render(input: OfficeInput, outputDir: string, options: { pages?: number[]; scale?: number }, signal?: AbortSignal): Promise<OfficeJobResult>
  recalculate(input: OfficeInput, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult>
}

export function createEngine(native: OfficeNativeBackend | undefined): OfficeEngine {
  const backend: OfficeBackend = native === undefined ? 'javascript' : native.name
  const base: OfficeEngine = {
    backend,
    capabilities: () => native === undefined ? ({ convert: [['xlsx', 'csv'], ['xlsx', 'xlsx'], ['xlsx', 'json'], ['docx', 'txt'], ['docx', 'html'], ['pptx', 'txt'], ['pdf', 'txt']], render: ['pdf'], recalculate: [] }) : ({ convert: [['docx', 'pdf'], ['pptx', 'pdf'], ['xlsx', 'pdf'], ['xlsx', 'csv']], render: [...OFFICE_FORMATS], recalculate: ['xlsx'] }),
    async convert(input, targetFormat, outputDir, signal) {
      signal?.throwIfAborted()
      const target = targetFormat.toLowerCase().replace(/^\./, '')
      const { bytes, name } = await readInput(input, signal)
      const source = detectFormat(name) ?? (bytes.subarray(0, 5).toString() === '%PDF-' ? 'pdf' : undefined)
      if (source === undefined) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '无法识别输入格式（需要 .pdf/.docx/.pptx/.xlsx）')
      if (target === 'model') {
        const model = await parseDocumentModel(bytes, source)
        writeText(outputDir, 'document.json', JSON.stringify(model))
        return { outputDir, files: collect(outputDir), backend: 'javascript', warnings: model.warnings }
      }
      if (native !== undefined && !(source === 'xlsx' && ['csv', 'json', 'xlsx'].includes(target)) && !(source === 'docx' && ['txt', 'html'].includes(target)) && !(source === 'pptx' && target === 'txt') && !(source === 'pdf' && target === 'txt')) {
        validateNativeInput(bytes, source)
        return native.convert(bytes, source, target, outputDir, signal)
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
      } else if (source === 'pdf' && target === 'txt') {
        const { text, details: d } = await pdfToText(bytes)
        writeText(outputDir, `${basename(name, extname(name))}.txt`, text)
        details = { ...details, ...d }
        warnings.push('PDF 文本按页提取，不还原阅读顺序与表格结构')
      } else {
        throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', `${source} → ${target} 需要原生转换引擎（LibreOffice Kit，M0 门禁未通过前未随包）`)
      }
      signal?.throwIfAborted()
      return { outputDir, files: collect(outputDir), backend, warnings, details }
    },
    async render(input, outputDir, options, signal) {
      signal?.throwIfAborted()
      const { bytes, name } = await readInput(input, signal)
      const source = detectFormat(name) ?? 'pdf'
      validateNativeInput(bytes, source)
      if (native !== undefined) return native.render(bytes, source, outputDir, options, signal)
      if (source !== 'pdf') {
        throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', `${source} 页面渲染需要原生引擎（当前仅支持 PDF→PNG）`)
      }
      const pages = (options.pages ?? []).filter((n) => Number.isInteger(n) && n >= 1).slice(0, OFFICE_LIMITS.renderPages)
      // 与原生 Kit 一致拒绝重复页，避免同名 PNG 被覆盖后产生多条冲突身份。
      if (new Set(pages).size !== pages.length) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '页码列表不能包含重复页')
      const scale = Math.min(Math.max(options.scale ?? 1.5, 0.25), OFFICE_LIMITS.renderScale)
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
      const canvas = await import('@napi-rs/canvas')
      const document = await pdfjs.getDocument({ data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), useSystemFonts: true, isEvalSupported: false }).promise
      mkdirSync(outputDir, { recursive: true })
      const targets = pages.length > 0 ? pages : Array.from({ length: Math.min(document.numPages, OFFICE_LIMITS.renderPages) }, (_v, i) => i + 1)
      const rendered: Array<{ relPath: string; page: number; width: number; height: number }> = []
      const warnings: string[] = []
      try { for (const n of targets) {
        signal?.throwIfAborted()
        if (n > document.numPages) { warnings.push(`第 ${n} 页超出范围（共 ${document.numPages} 页）`); continue }
        const page = await document.getPage(n)
        const viewport = page.getViewport({ scale })
        if (viewport.width * viewport.height > OFFICE_LIMITS.renderMaxPixels) throw new OfficeEngineError('OFFICE_LIMIT', `第 ${n} 页渲染像素超过上限`)
        const surface = canvas.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
        await page.render({ canvasContext: surface.getContext('2d'), viewport } as unknown as Parameters<typeof page.render>[0]).promise
        const relPath = `page-${String(n).padStart(3, '0')}.png`
        writeFileSync(join(outputDir, relPath), surface.toBuffer('image/png'))
        rendered.push({ relPath, page: n, width: surface.width, height: surface.height })
      } } finally { await document.destroy() }
      if (rendered.length === 0) throw new OfficeEngineError('OFFICE_INVALID_INPUT', '没有可渲染的页面')
      return { outputDir, files: collect(outputDir), backend, warnings, details: { pages: rendered, scale, totalPages: document.numPages } }
    },
    async recalculate(input, outputDir, signal) {
      signal?.throwIfAborted()
      const { bytes, name } = await readInput(input, signal)
      const source = detectFormat(name) ?? 'xlsx'
      if (source !== 'xlsx') throw new OfficeEngineError('OFFICE_UNSUPPORTED', `只有 XLSX 支持公式重算（输入为 ${source}）`)
      validateOfficePackage(bytes)
      if (native !== undefined) return native.recalculate(bytes, outputDir, signal)
      // JS 后端只报告：区分存储公式与缓存值、列出错误单元格，不冒充重算
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0])
      const formulas: Array<{ sheet: string; cell: string; formula: string; cached: unknown }> = []
      const errors: Array<{ sheet: string; cell: string; error: string }> = []
      for (const sheet of workbook.worksheets) {
        sheet.eachRow((row) => { row.eachCell((cell) => { if (cell.type === ExcelJS.ValueType.Formula) formulas.push({ sheet: sheet.name, cell: cell.address, formula: String(cell.formula), cached: cell.result }); else if (cell.type === ExcelJS.ValueType.Error) errors.push({ sheet: sheet.name, cell: cell.address, error: cellText(cell.value) || 'ERROR' }) }) })
      }
      throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', `跨表公式重算需要原生引擎（LibreOffice Kit，M0 门禁未通过前未随包）；已识别 ${formulas.length} 个公式、${errors.length} 个错误单元格`)
    }
  }
  return base
}
