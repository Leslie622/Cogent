/** SlideSpec：Yoga只算盒几何，Skia/字体字节负责词感知断行、多字重与字形回退测量；导出原生PPTX。 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { FONT_ROLES_MANIFEST, resolveFontRole } from '../shared/font-roles.mjs'
const require = createRequire(import.meta.url)
const PptxGenJS = require('pptxgenjs'), { createCanvas, GlobalFonts } = require('@napi-rs/canvas'), fontkit = require('fontkit'), { unzipSync, zipSync, strFromU8, strToU8 } = require('fflate')
const { default: Yoga } = await import(pathToFileURL(require.resolve('yoga-layout')).href)
const cssString = value => JSON.stringify(value)
const color = value => { if (!/^[A-Fa-f0-9]{6}$/.test(value)) throw new Error(`COLOR_INVALID: ${value}`); return value.toUpperCase() }
const finite = (value, label) => { if (!Number.isFinite(value) || value < 0) throw new Error(`GEOMETRY_INVALID: ${label}`); return value }

export class SlideLayoutError extends Error { constructor(issues) { super(`SLIDE_LAYOUT_FAILED: ${JSON.stringify(issues)}`); this.issues = issues } }

const fontCache = new Map()
const NO_LINE_START = /^[,.;:!?%)\]}，。、；：！？）》】」』…—]+/u

export async function loadFont(input) {
  const { path, family } = input.role ? await resolveFontRole(input.role, input) : input
  if (!path || !family) throw new Error('FONT_FILE_AND_FAMILY_REQUIRED')
  const cacheKey = `${path}::${family}`
  if (fontCache.has(cacheKey)) return fontCache.get(cacheKey)
  const bytes = await readFile(path), parsed = fontkit.create(bytes)
  if (parsed.fonts) throw new Error('FONT_COLLECTION_UNSUPPORTED: select a standalone TTF/OTF face')
  if (parsed.familyName !== family) throw new Error(`FONT_FAMILY_MISMATCH: ${family}/${parsed.familyName}`)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  // 摘要别名避免常驻进程曾注册的同名字体遮蔽新字节；输出仍写真实family。
  const alias = `Cogent_${sha256.slice(0, 20)}`
  if (!GlobalFonts.has(alias) && !GlobalFonts.registerFromPath(path, alias)) throw new Error('FONT_REGISTRATION_FAILED')
  const loaded = { path, family, alias, sha256, parsed }
  fontCache.set(cacheKey, loaded)
  return loaded
}

function tokenizeWrapUnits(paragraph) {
  const raw = []
  const pattern = /\s+|[A-Za-z0-9]+(?:[._:/+#@-][A-Za-z0-9]+)*|./gu
  for (const match of paragraph.matchAll(pattern)) {
    const token = match[0]
    if (raw.length > 0 && NO_LINE_START.test(token) && !/\s$/u.test(raw[raw.length - 1])) raw[raw.length - 1] += token
    else raw.push(token)
  }
  return raw
}

export function measureText(text, { font, fallbackFonts = [], fontSize = 20, bold = false, italic = false, width, lineHeight = 1.2, padding = 0.06 } = {}) {
  if (typeof text !== 'string' || text.length > 200_000 || !font || !Number.isFinite(fontSize) || fontSize < 1) throw new Error('TEXT_FONT_INVALID')
  const available = finite(width, 'text width') * 72 - padding * 144
  if (available <= 0) throw new Error('TEXT_WIDTH_UNSATISFIABLE')
  const chain = [font, ...fallbackFonts].filter(Boolean)
  const missing = [...new Set([...text].filter(c => {
    if (/\s/u.test(c)) return false
    const cp = c.codePointAt(0)
    return !chain.some(face => face.parsed.hasGlyphForCodePoint(cp))
  }))]
  if (missing.length) throw new Error(`FONT_MISSING_GLYPHS: ${missing.join('')}`)
  const context = createCanvas(1, 1).getContext('2d')
  const fontList = chain.map(face => cssString(face.alias)).join(', ')
  context.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${fontSize}px ${fontList}`
  const lines = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const unit of tokenizeWrapUnits(paragraph)) {
      const unitWidth = context.measureText(unit).width
      if (!/^\s+$/u.test(unit) && unitWidth > available) {
        if ([...unit].length === 1) throw new Error('TEXT_GLYPH_WIDER_THAN_BOX')
        for (const ch of unit) {
          if (!/\s/u.test(ch) && context.measureText(ch).width > available) throw new Error('TEXT_GLYPH_WIDER_THAN_BOX')
          const proposed = line + ch
          if (line && context.measureText(proposed).width > available) { lines.push(line); line = ch.trimStart() }
          else line = proposed
        }
        continue
      }
      const proposed = line + unit
      if (line && !/^\s+$/u.test(unit) && context.measureText(proposed).width > available) {
        lines.push(line.replace(/\s+$/u, ''))
        line = unit.replace(/^\s+/u, '')
      } else {
        line = proposed
      }
    }
    lines.push(line)
  }
  // 输出显式断行并预留真实字形ascent/descent；仍须目标Office/WPS最终视觉验收。
  const metrics = context.measureText('Hg国')
  const measuredLine = Math.max(fontSize * lineHeight, metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent)
  return { text: lines.join('\n'), lines: lines.length, height: (lines.length * measuredLine + padding * 144) / 72, fontSha256: font.sha256 }
}

function validateOptions(options = {}) {
  if (['fontFace', 'margin', 'rotate', 'vert', 'charSpacing'].some(key => options[key] !== undefined)) throw new Error('TEXT_STYLE_REQUIRES_MATCHING_MEASUREMENT')
  if (options.color !== undefined) color(options.color)
  if (options.fill?.color !== undefined) color(options.fill.color)
  if (options.shadow?.offset < 0) throw new Error('SHADOW_NEGATIVE_OFFSET')
  if (options.barGrouping === 'stacked' && options.dataLabelPosition === 'outEnd') throw new Error('CHART_STACKED_OUTEND_INVALID')
}

async function resolveWeightAndFallbacks(baseFont, specFont, { bold = false, italic = false, fontRole } = {}) {
  const role = fontRole ?? specFont?.role ?? Object.entries(FONT_ROLES_MANIFEST.roles).find(([, def]) => def.family === baseFont.family)?.[0]
  let measuredFace = baseFont
  const weight = bold ? 'bold' : italic ? 'italic' : 'regular'
  if (role && process.env.COGENT_OFFICE_FONTS_DIR) {
    try {
      measuredFace = await loadFont({ role, weight })
    } catch {
      measuredFace = baseFont
    }
  }
  const fallbacks = []
  if (process.env.COGENT_OFFICE_FONTS_DIR) {
    for (const fallbackRole of ['symbols', 'officeSans', 'bodySans']) {
      if (fallbackRole === role) continue
      try { fallbacks.push(await loadFont({ role: fallbackRole })) } catch { /* 可选回退字体缺省时忽略 */ }
    }
  }
  return { measuredFace, fallbacks }
}

export async function compileSlideSpec(spec, { font } = {}) {
  if (spec.version !== 1 || !Array.isArray(spec.slides) || spec.slides.length === 0 || spec.slides.length > 200) throw new Error('SLIDE_SPEC_INVALID')
  const baseSource = font ?? spec.font
  const face = await loadFont(baseSource)
  const width = finite(spec.width ?? 13.333333, 'slide width'), height = finite(spec.height ?? 7.5, 'slide height')
  if (!width || !height || width > 56 || height > 56) throw new Error('SLIDE_SIZE_INVALID')
  const pptx = new PptxGenJS(); pptx.defineLayout({ name: 'COGENT_SPEC', width, height }); pptx.layout = 'COGENT_SPEC'
  pptx.theme = { headFontFace: face.family, bodyFontFace: face.family, lang: 'zh-CN' }
  const issues = [], reports = []
  for (const [slideIndex, definition] of spec.slides.entries()) {
    if (!Array.isArray(definition.elements) || definition.elements.length > 500) throw new Error('SLIDE_ELEMENTS_INVALID')
    const slide = pptx.addSlide(); slide.background = { color: color(definition.background ?? 'FFFFFF') }
    slide.addNotes(definition.notes ?? '')
    const configuration = Yoga.Config.create(); configuration.setPointScaleFactor(0)
    const root = Yoga.Node.createWithConfig(configuration); root.setWidth(width); root.setHeight(height); root.setFlexDirection(definition.direction === 'row' ? Yoga.FLEX_DIRECTION_ROW : Yoga.FLEX_DIRECTION_COLUMN); root.setPadding(Yoga.EDGE_ALL, finite(definition.padding ?? 0.4, 'padding')); root.setGap(Yoga.GUTTER_ALL, finite(definition.gap ?? 0.15, 'gap'))
    const nodes = []
    try {
      for (const [index, element] of definition.elements.entries()) {
        const node = Yoga.Node.createWithConfig(configuration); node.setFlexShrink(0)
        const layout = element.layout ?? {}
        if (layout.w !== undefined) node.setWidth(finite(layout.w, 'w'))
        if (layout.h !== undefined) node.setHeight(finite(layout.h, 'h'))
        if (layout.grow !== undefined) node.setFlexGrow(finite(layout.grow, 'grow'))
        if (layout.x !== undefined || layout.y !== undefined) { node.setPositionType(Yoga.POSITION_TYPE_ABSOLUTE); node.setPosition(Yoga.EDGE_LEFT, finite(layout.x ?? 0, 'x')); node.setPosition(Yoga.EDGE_TOP, finite(layout.y ?? 0, 'y')) }
        const elemFontSize = element.fontSize ?? element.options?.fontSize ?? 20
        const elemBold = Boolean(element.bold ?? element.options?.bold)
        const elemItalic = Boolean(element.italic ?? element.options?.italic)
        const { measuredFace, fallbacks } = await resolveWeightAndFallbacks(face, baseSource, { bold: elemBold, italic: elemItalic, fontRole: element.fontRole })
        if (element.type === 'text' && layout.h === undefined) {
          const targetWidth = layout.w ?? width - (definition.padding ?? 0.4) * 2
          node.setHeight(measureText(element.text, { font: measuredFace, fallbackFonts: fallbacks, fontSize: elemFontSize, bold: elemBold, italic: elemItalic, width: targetWidth }).height)
        }
        root.insertChild(node, index); nodes.push({ node, element, index, measuredFace, fallbacks, elemFontSize, elemBold, elemItalic })
      }
      root.calculateLayout(width, height, Yoga.DIRECTION_LTR)
      const boxes = []
      for (const { node, element, index, measuredFace, fallbacks, elemFontSize, elemBold, elemItalic } of nodes) {
        const calculated = node.getComputedLayout(), box = { x: calculated.left, y: calculated.top, w: calculated.width, h: calculated.height }
        const key = { slide: slideIndex + 1, element: element.id ?? index + 1 }
        if (box.w <= 0 || box.h <= 0 || box.x + box.w > width + 0.005 || box.y + box.h > height + 0.005) issues.push({ ...key, code: 'BOX_OUTSIDE_SLIDE', box })
        validateOptions(element.options)
        for (const previous of boxes) if (!element.allowOverlap && !previous.allowOverlap && box.x < previous.x + previous.w - 0.01 && box.x + box.w > previous.x + 0.01 && box.y < previous.y + previous.h - 0.01 && box.y + box.h > previous.y + 0.01) issues.push({ ...key, code: 'BOX_OVERLAP', other: previous.id })
        boxes.push({ ...box, id: key.element, allowOverlap: element.allowOverlap })
        if (element.type === 'text') {
          const measured = measureText(element.text, { font: measuredFace, fallbackFonts: fallbacks, fontSize: elemFontSize, bold: elemBold, italic: elemItalic, width: box.w })
          if (measured.height > box.h + 0.005) issues.push({ ...key, code: 'TEXT_OVERFLOW', requiredHeight: measured.height, actualHeight: box.h })
          slide.addText(measured.text, { ...element.options, ...box, fontFace: measuredFace.family, fontSize: elemFontSize, bold: elemBold, italic: elemItalic, margin: 0.06, breakLine: false, lineSpacingMultiple: 1.2, isTextBox: true })
        } else if (element.type === 'chart') {
          if (!['bar', 'line', 'pie', 'doughnut', 'scatter', 'area'].includes(element.chartType)) throw new Error('CHART_TYPE_UNSUPPORTED')
          if (!Array.isArray(element.series) || element.series.some(series => !Array.isArray(series.values) || series.values.some(value => !Number.isFinite(value)) || series.labels?.length !== series.values.length)) throw new Error('CHART_DATA_INVALID')
          slide.addChart(element.chartType, structuredClone(element.series), { ...element.options, ...box, fontFace: face.family, chartColors: (element.options?.chartColors ?? ['1B365D', '1D7874', 'E09F3E']).map(color) })
        } else if (element.type === 'table') {
          if (!Array.isArray(element.rows) || !element.rows.length || element.rows.some(row => !Array.isArray(row) || row.length !== element.rows[0].length)) throw new Error('TABLE_ROWS_INVALID')
          const columns = element.columnWidths ?? Array(element.rows[0].length).fill(box.w / element.rows[0].length)
          if (columns.length !== element.rows[0].length || Math.abs(columns.reduce((a, b) => a + b, 0) - box.w) > 0.005) throw new Error('TABLE_WIDTH_CONSTRAINT')
          let required = 0
          const tableFontSize = element.fontSize ?? element.options?.fontSize ?? 16
          const rows = element.rows.map(row => {
            const cells = row.map((value, i) => measureText(String(value), { font: measuredFace, fallbackFonts: fallbacks, fontSize: tableFontSize, width: columns[i] }))
            required += Math.max(...cells.map(cell => cell.height))
            return cells.map(cell => ({ text: cell.text, options: { margin: 0.06 } }))
          })
          if (required > box.h + 0.005) issues.push({ ...key, code: 'TABLE_TEXT_OVERFLOW', requiredHeight: required, actualHeight: box.h })
          slide.addTable(rows, { ...element.options, ...box, colW: columns, fontFace: measuredFace.family, fontSize: tableFontSize, autoPage: false, margin: 0.06 })
        } else if (element.type === 'shape') slide.addShape(element.shape ?? 'rect', { ...element.options, ...box })
        else throw new Error(`SLIDE_ELEMENT_UNSUPPORTED: ${element.type}`)
      }
      reports.push({ page: slideIndex + 1, boxes })
    } finally { root.freeRecursive(); configuration.free() }
  }
  if (issues.length) throw new SlideLayoutError(issues)
  return { pptx, report: { version: 1, status: 'pass', geometry: 'pass', textMeasurement: 'pass', visual: 'unverified', font: { family: face.family, sha256: face.sha256 }, pages: reports }, theme: spec.theme }
}

export function applyTheme(bytes, theme = {}) {
  const archive = unzipSync(new Uint8Array(bytes))
  const names = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']
  for (const [name, value] of Object.entries(theme)) {
    if (!names.includes(name)) throw new Error(`THEME_COLOR_UNKNOWN: ${name}`)
    const hex = color(value)
    for (const path of Object.keys(archive).filter(path => /^ppt\/theme\/theme\d+\.xml$/.test(path))) archive[path] = strToU8(strFromU8(archive[path]).replace(new RegExp(`<a:${name}>[\\s\\S]*?</a:${name}>`, 'g'), `<a:${name}><a:srgbClr val="${hex}"/></a:${name}>`))
  }
  return Buffer.from(zipSync(archive))
}

export async function writeSlideSpec(spec, destination, options) {
  const { pptx, report, theme } = await compileSlideSpec(spec, options)
  const bytes = applyTheme(await pptx.write({ outputType: 'nodebuffer' }), theme)
  const temporary = join(dirname(destination), `.cogent-pptx-${randomUUID()}.tmp`)
  try { await writeFile(temporary, bytes, { flag: 'wx' }); await rename(temporary, destination) }
  finally { await rm(temporary, { force: true }) }
  return { ...report, output: destination, sha256: createHash('sha256').update(bytes).digest('hex') }
}
