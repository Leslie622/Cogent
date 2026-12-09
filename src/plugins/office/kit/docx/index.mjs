/** DOCX 原生薄原语：统一从随包字体角色表派生预设，自动求解列宽并保持 tblGrid/tcW 与 outlineLvl 一致。 */
import { createRequire } from 'node:module'
import { writeFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { FONT_ROLES_MANIFEST, resolveFontRole } from '../shared/font-roles.mjs'
export { FONT_ROLES_MANIFEST, resolveFontRole }
const require = createRequire(import.meta.url)
export const docx = require('docx')
export const { ChartRun, ChartDataPatch } = require('docx/charts')
const {
  Document, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, Footer, PageNumber, Packer, NumberFormat,
  AlignmentType, BorderStyle, ShadingType, TableLayoutType, TableOfContents
} = docx

const roles = FONT_ROLES_MANIFEST.roles
export const DOCX_PRESETS = Object.freeze({
  modern: {
    font: roles.bodySans.family,
    headingFont: roles.bodySans.family,
    monoFont: roles.mono.family,
    accent: '1B365D',
    text: '1E293B',
    muted: '475569',
    border: 'CBD5E1',
    headerFill: '1B365D',
    headerColor: 'FFFFFF',
    tint: 'F1F5F9',
    zebra: 'F8FAFC',
    size: 22,
    line: 280,
    after: 120
  },
  formal: {
    font: roles.bodySerif.family,
    headingFont: roles.bodySans.family,
    monoFont: roles.mono.family,
    accent: '1F2937',
    text: '111827',
    muted: '4B5563',
    border: 'D1D5DB',
    headerFill: '1F2937',
    headerColor: 'FFFFFF',
    tint: 'F3F4F6',
    zebra: 'F9FAFB',
    size: 22,
    line: 300,
    after: 140
  },
  compact: {
    font: roles.bodySans.family,
    headingFont: roles.bodySans.family,
    monoFont: roles.mono.family,
    accent: '0F4C81',
    text: '1E293B',
    muted: '475569',
    border: 'CBD5E1',
    headerFill: '0F4C81',
    headerColor: 'FFFFFF',
    tint: 'F1F5F9',
    zebra: 'F8FAFC',
    size: 20,
    line: 264,
    after: 80
  }
})

function resolvePreset(preset) {
  if (!preset) return DOCX_PRESETS.modern
  if (typeof preset === 'string') return DOCX_PRESETS[preset] ?? DOCX_PRESETS.modern
  return { ...DOCX_PRESETS.modern, ...preset }
}

export function sectionGeometry({ width = 11906, height = 16838, margin = 1440, left = margin, right = margin, top = margin, bottom = margin, gutter = 0 } = {}) {
  for (const value of [width, height, left, right, top, bottom, gutter]) if (!Number.isSafeInteger(value) || value < 0) throw new Error('PAGE_GEOMETRY_INVALID')
  const contentWidth = width - left - right - gutter, contentHeight = height - top - bottom
  if (contentWidth <= 0 || contentHeight <= 0) throw new Error('PAGE_GEOMETRY_UNSATISFIABLE')
  return { contentWidth, contentHeight, page: { size: { width, height }, margin: { left, right, top, bottom, gutter } } }
}

function extractDocxNodeText(node) {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object' || node.rootKey === '_attr') return ''
  return Array.isArray(node.root) ? node.root.map(extractDocxNodeText).join('') : ''
}

function extractCellText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(extractCellText).filter(Boolean).join(' ')
  if (typeof value === 'object') {
    if (value.text !== undefined) return String(value.text)
    if (Array.isArray(value.children)) return value.children.map(extractCellText).filter(Boolean).join(' ')
    if (Array.isArray(value.root)) return extractDocxNodeText(value)
  }
  return ''
}

function cellTextScore(value) {
  const raw = extractCellText(value).replace(/\s+/g, ' ').trim()
  if (!raw) return 2
  let units = 0
  for (const ch of raw.slice(0, 64)) units += ch.charCodeAt(0) > 127 ? 1.9 : /[A-Z]/.test(ch) ? 1.15 : 0.95
  return Math.max(2, Math.min(28, units))
}

function isNumericValue(value) {
  const raw = extractCellText(value).trim()
  return raw.length > 0 && /^[-+−]?[\s¥$€£]*\d[\d,]*(?:\.\d+)?%?$/.test(raw)
}

/** 按行列视觉字符宽按比例分配 DXA 列宽；若版芯不足以容纳 minColumnWidth 直接给出结构化诊断。 */
export function autoColumnWidths(rows, width, { minColumnWidth = 720, header = true } = {}) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.some(row => !Array.isArray(row) || row.length !== rows[0].length)) throw new Error('TABLE_ROWS_INVALID')
  if (!Number.isSafeInteger(width) || width <= 0) throw new Error('TABLE_WIDTH_REQUIRED')
  const columns = rows[0].length
  if (columns * minColumnWidth > width) {
    throw new Error(`TABLE_COLUMN_CONSTRAINT: TABLE_WIDTH_OVERFLOW (${columns} columns * ${minColumnWidth} dxa > contentWidth ${width} dxa); reduce columns or use landscape sectionGeometry({ width: 16838, height: 11906 })`)
  }
  const sample = rows.slice(0, 32)
  const scores = Array.from({ length: columns }, (_, col) => {
    const headerScore = header ? cellTextScore(sample[0][col]) : 0
    const bodyScores = sample.slice(header ? 1 : 0).map(row => cellTextScore(row[col]))
    const avgBody = bodyScores.length ? bodyScores.reduce((a, b) => a + b, 0) / bodyScores.length : headerScore
    const p90Body = bodyScores.length ? [...bodyScores].sort((a, b) => a - b)[Math.min(bodyScores.length - 1, Math.floor(bodyScores.length * 0.9))] : headerScore
    return Math.max(3, headerScore * 0.9, avgBody * 0.55 + p90Body * 0.45)
  })
  const base = minColumnWidth * columns
  const surplus = width - base
  const totalScore = scores.reduce((a, b) => a + b, 0)
  const exact = scores.map(score => minColumnWidth + (surplus * score) / totalScore)
  const widths = exact.map(value => Math.floor(value))
  let remainder = width - widths.reduce((a, b) => a + b, 0)
  const order = exact.map((value, index) => ({ index, frac: value - widths[index] })).sort((a, b) => b.frac - a.frac)
  for (let i = 0; i < remainder; i++) widths[order[i % order.length].index] += 1
  return widths
}

function toTableRun(item, { font, size, bold, color }) {
  if (item?.rootKey === 'w:r') return item
  if (item && typeof item === 'object' && 'text' in item) {
    return new TextRun({
      text: String(item.text ?? ''),
      font: item.font ?? font,
      size: item.size ?? size,
      bold: item.bold ?? bold,
      italics: item.italics ?? item.italic ?? false,
      color: item.color ?? color
    })
  }
  return new TextRun({ text: item === null || item === undefined ? '' : String(item), font, size, bold, color })
}

function toTableCellChildren(cell, { alignment, keepNext, font, size, bold, color }) {
  const runDefaults = { font, size, bold, color }
  const wrapRuns = (items, alignOverride = alignment) => [new Paragraph({
    alignment: alignOverride,
    spacing: { before: 0, after: 0, line: 240 },
    keepNext,
    children: items.map(item => toTableRun(item, runDefaults))
  })]
  if (Array.isArray(cell)) {
    if (cell.length === 0) return wrapRuns([''])
    if (cell.every(item => item?.rootKey === 'w:p' || item?.rootKey === 'w:tbl')) return cell
    if (cell.some(item => item?.rootKey === 'w:p' || item?.rootKey === 'w:tbl')) {
      return cell.flatMap(item => (item?.rootKey === 'w:p' || item?.rootKey === 'w:tbl' ? [item] : wrapRuns([item])))
    }
    return wrapRuns(cell)
  }
  if (cell?.rootKey === 'w:p' || cell?.rootKey === 'w:tbl') return [cell]
  if (cell && typeof cell === 'object') {
    const cellAlign = cell.align ?? cell.alignment ?? alignment
    if (Array.isArray(cell.children)) return wrapRuns(cell.children, cellAlign)
    if ('text' in cell) return wrapRuns([cell], cellAlign)
  }
  return wrapRuns([cell])
}

export function nativeTable(rows, {
  width,
  columnWidths,
  minColumnWidth = 720,
  header = true,
  zebra = false,
  rightAlignNumeric = true,
  alignColumns,
  preset = 'modern',
  font,
  headerFill,
  headerColor,
  zebraFill,
  borderColor,
  cellSize,
  padding = { top: 90, bottom: 90, left: 130, right: 130 },
  keepTogether = false,
  estimatedHeight,
  contentHeight,
  ...options
} = {}) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.some(row => !Array.isArray(row) || row.length !== rows[0].length)) throw new Error('TABLE_ROWS_INVALID')
  if (!Number.isSafeInteger(width) || width <= 0) throw new Error('TABLE_WIDTH_REQUIRED')
  const columns = rows[0].length
  const widths = columnWidths ?? autoColumnWidths(rows, width, { minColumnWidth, header })
  if (widths.length !== columns || widths.some(value => !Number.isSafeInteger(value) || value < minColumnWidth) || widths.reduce((a, b) => a + b, 0) !== width) {
    throw new Error('TABLE_COLUMN_CONSTRAINT: supply readable columnWidths summing to content width, or use a landscape section')
  }
  if (keepTogether && (!Number.isFinite(estimatedHeight) || !Number.isFinite(contentHeight) || estimatedHeight > contentHeight)) throw new Error('TABLE_KEEP_REQUIRES_HEIGHT_BUDGET: keepTogether requires estimatedHeight and contentHeight in twips, with estimatedHeight <= contentHeight; use geometry.contentHeight and a reasoned table-height estimate, or keepTogether: false for normal page flow. Final rendering is still required.')

  const theme = resolvePreset(preset)
  const resolvedFont = font ?? theme.font
  const resolvedSize = cellSize ?? Math.max(18, theme.size - 2)
  const hdrFill = headerFill ?? theme.headerFill
  const hdrColor = headerColor ?? theme.headerColor
  const altFill = zebraFill ?? theme.zebra
  const bColor = borderColor ?? theme.border

  const columnIsNumeric = Array.from({ length: columns }, (_, col) => {
    const dataRows = rows.slice(header ? 1 : 0).filter(row => extractCellText(row[col]).trim() !== '')
    return dataRows.length > 0 && dataRows.every(row => isNumericValue(row[col]))
  })

  const defaultBorders = options.borders ?? {
    top: { style: BorderStyle.SINGLE, size: 6, color: hdrFill },
    bottom: { style: BorderStyle.SINGLE, size: 6, color: bColor },
    left: { style: BorderStyle.NONE },
    right: { style: BorderStyle.NONE },
    insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: bColor },
    insideVertical: { style: BorderStyle.NONE }
  }

  return new Table({
    layout: TableLayoutType.FIXED,
    borders: defaultBorders,
    ...options,
    width: { size: width, type: WidthType.DXA },
    columnWidths: widths,
    rows: rows.map((row, rowIndex) => {
      const isHeaderRow = header && rowIndex === 0
      const shadingFill = isHeaderRow ? hdrFill : zebra && (rowIndex - (header ? 1 : 0)) % 2 === 1 ? altFill : undefined
      return new TableRow({
        tableHeader: isHeaderRow,
        cantSplit: true,
        children: row.map((cell, column) => {
          const explicitAlign = alignColumns?.[column]
          const autoNumeric = rightAlignNumeric && columnIsNumeric[column]
          const alignment = explicitAlign ?? (autoNumeric ? AlignmentType.RIGHT : AlignmentType.LEFT)
          const cellChildren = toTableCellChildren(cell, {
            alignment,
            keepNext: keepTogether && rowIndex < rows.length - 1,
            font: isHeaderRow ? theme.headingFont : resolvedFont,
            size: resolvedSize,
            bold: isHeaderRow,
            color: isHeaderRow ? hdrColor : theme.text
          })
          return new TableCell({
            width: { size: widths[column], type: WidthType.DXA },
            margins: padding,
            ...(shadingFill ? { shading: { type: ShadingType.CLEAR, fill: shadingFill, color: 'auto' } } : {}),
            children: cellChildren
          })
        })
      })
    })
  })
}

export function headerBlock({ title, subtitle, preset = 'modern', accent, font, border = true } = {}) {
  const theme = resolvePreset(preset)
  const headingFont = font ?? theme.headingFont
  const bodyFont = font ?? theme.font
  const barColor = accent ?? theme.accent
  const titlePara = new Paragraph({
    // spacing.after 必须明显大于 border.bottom.space * 20，确保跨渲染器（LibreOffice / 网页流式）底线不压下一行正文
    spacing: { before: 0, after: border ? 220 : 100, line: theme.line },
    ...(border ? { border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: barColor, space: 6 } } } : {}),
    children: [new TextRun({ text: String(title ?? ''), font: headingFont, size: 36, bold: true, color: barColor })]
  })
  if (!subtitle) return [titlePara]
  return [
    titlePara,
    new Paragraph({
      spacing: { before: 0, after: 180, line: theme.line },
      children: [new TextRun({ text: String(subtitle), font: bodyFont, size: Math.max(18, theme.size - 2), color: theme.muted })]
    })
  ]
}

export function callout(content, { title, width = sectionGeometry().contentWidth, preset = 'modern', accent, fill, font, size } = {}) {
  const theme = resolvePreset(preset)
  const barColor = accent ?? theme.accent
  const bg = fill ?? theme.tint
  const textFont = font ?? theme.font
  const textSize = size ?? theme.size
  const paragraphs = Array.isArray(content)
    ? content
    : String(content).split('\n').map(line => new Paragraph({
        spacing: { before: 20, after: 40, line: theme.line },
        children: [new TextRun({ text: line, font: textFont, size: textSize, color: theme.text })]
      }))
  if (title) {
    paragraphs.unshift(new Paragraph({
      spacing: { before: 0, after: 60 },
      keepNext: true,
      children: [new TextRun({ text: title, font: theme.headingFont, size: textSize, bold: true, color: barColor })]
    }))
  }
  return new Table({
    layout: TableLayoutType.FIXED,
    width: { size: width, type: WidthType.DXA },
    columnWidths: [width],
    borders: {
      top: { style: BorderStyle.NONE },
      bottom: { style: BorderStyle.NONE },
      right: { style: BorderStyle.NONE },
      left: { style: BorderStyle.SINGLE, size: 18, color: barColor },
      insideHorizontal: { style: BorderStyle.NONE },
      insideVertical: { style: BorderStyle.NONE }
    },
    rows: [new TableRow({
      cantSplit: true,
      children: [new TableCell({
        width: { size: width, type: WidthType.DXA },
        margins: { top: 120, bottom: 120, left: 180, right: 160 },
        shading: { type: ShadingType.CLEAR, fill: bg, color: 'auto' },
        children: paragraphs
      })]
    })]
  })
}

export function coverSection({ title, subtitle, metadata = [], geometry = sectionGeometry(), preset = 'modern', font, accent } = {}) {
  const theme = resolvePreset(preset)
  const headingFont = font ?? theme.headingFont
  const bodyFont = font ?? theme.font
  const barColor = accent ?? theme.accent
  const children = [
    new Paragraph({
      spacing: { before: 1800, after: 180 },
      border: { top: { style: BorderStyle.SINGLE, size: 24, color: barColor, space: 12 } },
      children: [new TextRun({ text: title, font: headingFont, size: 48, bold: true, color: theme.text })]
    })
  ]
  if (subtitle) {
    children.push(new Paragraph({
      spacing: { before: 0, after: 600 },
      children: [new TextRun({ text: subtitle, font: bodyFont, size: 26, color: theme.muted })]
    }))
  }
  if (metadata.length > 0) {
    const labelW = Math.min(2600, Math.floor(geometry.contentWidth * 0.3))
    children.push(nativeTable(metadata, {
      width: geometry.contentWidth,
      columnWidths: [labelW, geometry.contentWidth - labelW],
      header: false,
      rightAlignNumeric: false,
      preset: theme,
      borders: {
        top: { style: BorderStyle.SINGLE, size: 4, color: theme.border },
        bottom: { style: BorderStyle.SINGLE, size: 4, color: theme.border },
        left: { style: BorderStyle.NONE },
        right: { style: BorderStyle.NONE },
        insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: theme.border },
        insideVertical: { style: BorderStyle.NONE }
      }
    }))
  }
  return { properties: { page: geometry.page, titlePage: true }, children }
}

export function tocSection({ heading = '目录', maxLevel = 3, geometry = sectionGeometry(), preset = 'modern', font } = {}) {
  const theme = resolvePreset(preset)
  const headingFont = font ?? theme.headingFont
  return {
    properties: { page: geometry.page },
    children: [
      new Paragraph({
        heading: docx.HeadingLevel.HEADING_1,
        spacing: { before: 120, after: 200 },
        children: [new TextRun({ text: heading, font: headingFont, size: 32, bold: true, color: theme.accent })]
      }),
      new TableOfContents(heading, { hyperlink: true, headingStyleRange: `1-${Math.max(1, Math.min(6, maxLevel))}` })
    ]
  }
}

export function pageFooter({ font = DOCX_PRESETS.modern.font, prefix = '', suffix = '', color } = {}) {
  return new Footer({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [
        new TextRun({ text: prefix, font, size: 18, ...(color ? { color } : {}) }),
        new TextRun({ children: [PageNumber.CURRENT], font, size: 18, ...(color ? { color } : {}) }),
        new TextRun({ text: suffix, font, size: 18, ...(color ? { color } : {}) })
      ]
    })]
  })
}

function buildDocumentStyles(theme, { font, headingFont, size, line, after }, customStyles = {}) {
  const defaults = customStyles.default ?? {}
  const headingSizes = [32, 26, 23, 21, 20, 20]
  const headings = Object.fromEntries(Array.from({ length: 6 }, (_, index) => {
    const key = `heading${index + 1}`, custom = defaults[key] ?? {}
    return [key, {
      ...custom,
      run: { font: headingFont, bold: true, size: headingSizes[index], color: index === 0 ? theme.accent : theme.text, ...custom.run },
      paragraph: {
        outlineLevel: index,
        keepNext: true,
        spacing: { before: index === 0 ? 280 : 200, after: 100, line },
        ...custom.paragraph
      }
    }]
  }))
  return {
    ...customStyles,
    default: {
      ...defaults,
      ...headings,
      document: {
        ...defaults.document,
        run: { font, size, color: theme.text, ...defaults.document?.run },
        paragraph: { spacing: { line, after }, ...defaults.document?.paragraph }
      }
    }
  }
}

export function newDocument(children, { geometry = sectionGeometry(), preset = 'modern', font, size, pageNumbers = true, ...options } = {}) {
  const theme = resolvePreset(preset)
  const resolvedFont = font ?? theme.font
  const resolvedSize = size ?? theme.size
  const styles = buildDocumentStyles(theme, { font: resolvedFont, headingFont: theme.headingFont, size: resolvedSize, line: theme.line, after: theme.after }, options.styles)
  return new Document({
    ...options,
    styles,
    sections: [{
      properties: {
        page: { ...geometry.page, ...(pageNumbers && { pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } }) }
      },
      ...(pageNumbers && { footers: { default: pageFooter({ font: resolvedFont, color: theme.muted }) } }),
      children
    }]
  })
}

export function multiSectionDocument(sections, { preset = 'modern', font, size, pageNumbers = true, ...options } = {}) {
  const theme = resolvePreset(preset)
  const resolvedFont = font ?? theme.font
  const resolvedSize = size ?? theme.size
  const styles = buildDocumentStyles(theme, { font: resolvedFont, headingFont: theme.headingFont, size: resolvedSize, line: theme.line, after: theme.after }, options.styles)
  return new Document({
    ...options,
    styles,
    sections: sections.map((sec, index) => ({
      ...sec,
      ...(pageNumbers && !sec.footers && index > 0 ? { footers: { default: pageFooter({ font: resolvedFont, color: theme.muted }) } } : {})
    }))
  })
}

/** 完整写好后才原子替换指定输出；默认业务仍应选择新路径以保留用户原件。 */
export async function saveDocument(document, destination) {
  const temporary = join(dirname(destination), `.cogent-docx-${randomUUID()}.tmp`)
  try { await writeFile(temporary, await Packer.toBuffer(document), { flag: 'wx' }); await rename(temporary, destination) }
  finally { await rm(temporary, { force: true }) }
  return destination
}
