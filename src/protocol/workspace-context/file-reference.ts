/** 文件选区和差异的本机定位依据，历史不保存文件访问权限。 */
import { isWorkspaceId } from './status'
import { SHEET_SELECTION_LIMIT, spreadsheetColumnName, type SheetReferenceTarget, type SheetRowEvidence } from './sheet-selection'

export interface TextReferenceTarget {
  kind: 'code' | 'markdown' | 'pdf-text' | 'office-text' | 'slide-text'
  start: number
  end: number
  line: number
  endLine: number
  context?: string
  rendering?: string
  position?: { x: number; y: number }
  sourceSpan?: { start: number; end: number; line: number; endLine: number; column?: number; endColumn?: number }
  section?: string
  slideObject?: string
  uniqueWordText?: true
  column?: number
  endColumn?: number
}

export interface RegionReferenceTarget {
  kind: 'region'
  surface: 'image' | 'pdf' | 'slide'
  page: number
  x: number
  y: number
  width: number
  height: number
  rendering?: string
}

export interface MediaReferenceTarget {
  kind: 'time'
  milliseconds: number
}

export interface FileReferenceSource {
  kind: 'file'
  tabId: string
  origin: string
  content: string
  target: TextReferenceTarget | RegionReferenceTarget | MediaReferenceTarget | SheetReferenceTarget
  output?: { turnId: string; revision: number; outputId: string; version: 'delivery' | 'current' }
  anchor: string
}

export interface DiffReferenceSource {
  kind: 'diff'
  tabId: string
  turnId: string
  revision: number
  changeId: string
  side: 'before' | 'after'
  content: string
  target: TextReferenceTarget & { kind: 'code' }
  anchor: string
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const integer = (value: unknown, min = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const unit = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1

function parseSheetEvidence(value: unknown, width: number, height: number, column: number): SheetRowEvidence | undefined {
  const data = object(value)
  if (data === undefined || !integer(data.column, column) || data.column >= column + width ||
    !Array.isArray(data.rows) || data.rows.length !== height) return
  const headers: unknown = data.headers
  if (headers !== undefined && (!Array.isArray(headers) || headers.length !== width ||
    !headers.every((header: unknown) => header === null || digest(header)))) return
  const rows: SheetRowEvidence['rows'] = []
  for (const raw of data.rows as unknown[]) {
    const row = object(raw)
    if (row === undefined || !digest(row.key) || !Array.isArray(row.fields) || row.fields.length !== width ||
      !row.fields.every((value: unknown) => value === null || digest(value)) || rows.some(item => item.key === row.key)) return
    rows.push({ key: row.key, fields: row.fields })
  }
  return { column: data.column, rows, ...(headers !== undefined && { headers }) }
}

function parseTextTarget(value: Record<string, unknown>): TextReferenceTarget | undefined {
  const { kind, start, end, line, endLine, context, rendering, section, slideObject, uniqueWordText, column, endColumn } = value
  const position = object(value.position)
  const rawSpan = object(value.sourceSpan)
  if ((kind !== 'code' && kind !== 'markdown' && kind !== 'pdf-text' && kind !== 'office-text' && kind !== 'slide-text') ||
    !integer(start) || !integer(end, start + 1) || !integer(line, 1) || !integer(endLine, line) ||
    (rendering !== undefined && (kind !== 'pdf-text' || !digest(rendering)))) return
  if (context === undefined && kind !== 'office-text' && kind !== 'slide-text') return
  if (context !== undefined && !digest(context)) return
  if (value.position !== undefined && (kind !== 'pdf-text' || position === undefined || !unit(position.x) || !unit(position.y))) return
  if (section !== undefined && (kind !== 'markdown' || !digest(section))) return
  if (slideObject !== undefined && (kind !== 'slide-text' || typeof slideObject !== 'string' ||
    slideObject.length === 0 || slideObject.length > 512 || /[\u0000-\u001f\u007f]/.test(slideObject))) return
  if (uniqueWordText !== undefined && (uniqueWordText !== true || (kind !== 'office-text' && (kind !== 'pdf-text' || rendering === undefined)))) return
  if ((column !== undefined || endColumn !== undefined) && (kind !== 'code' || !integer(column, 1) || !integer(endColumn, 1))) return
  let sourceSpan: TextReferenceTarget['sourceSpan']
  if (value.sourceSpan !== undefined) {
    if (kind !== 'markdown' || rawSpan === undefined || !integer(rawSpan.start) || !integer(rawSpan.end, rawSpan.start + 1) ||
      !integer(rawSpan.line, 1) || !integer(rawSpan.endLine, rawSpan.line)) return
    const { start, end, line, endLine, column, endColumn } = rawSpan
    if ((column !== undefined || endColumn !== undefined) && (!integer(column, 1) || !integer(endColumn, 1))) return
    sourceSpan = { start, end, line, endLine, ...(column !== undefined && { column, endColumn: endColumn as number }) }
  }
  return { kind, start, end, line, endLine, ...(context !== undefined && { context }), ...(rendering !== undefined && { rendering }),
    ...(position !== undefined && { position: { x: position.x as number, y: position.y as number } }),
    ...(sourceSpan !== undefined && { sourceSpan }), ...(section !== undefined && { section }), ...(slideObject !== undefined && { slideObject }),
    ...(uniqueWordText !== undefined && { uniqueWordText }),
    ...(column !== undefined && { column, endColumn: endColumn as number }) }
}

export function parseFileReferenceTarget(value: unknown): FileReferenceSource['target'] | undefined {
  const data = object(value)
  if (data === undefined) return
  if (data.kind === 'time') return integer(data.milliseconds) ? { kind: 'time', milliseconds: data.milliseconds } : undefined
  if (data.kind === 'cells') {
    const { sheet, row, column, endRow, endColumn, displayLength } = data
    if (typeof sheet !== 'string' || sheet.length === 0 || sheet.length > 128 || /[\u0000-\u001f\u007f]/.test(sheet) ||
      !integer(row, 1) || !integer(column, 1) || !integer(endRow, row) || !integer(endColumn, column) ||
      endRow > 1_048_576 || endColumn > 16_384 || (endRow - row + 1) * (endColumn - column + 1) > SHEET_SELECTION_LIMIT ||
      (displayLength !== undefined && (!integer(displayLength) || displayLength > 64 * 1024))) return
    const evidence = data.evidence === undefined ? undefined : parseSheetEvidence(data.evidence, endColumn - column + 1, endRow - row + 1, column)
    if (data.evidence !== undefined && evidence === undefined) return
    const width = endColumn - column + 1
    const count = (endRow - row + 1) * width
    let omitted: number[] | undefined
    if (data.omitted !== undefined) {
      const offsets: unknown = data.omitted
      if (!Array.isArray(offsets) || offsets.length >= count) return
      omitted = []
      for (const value of offsets as unknown[]) {
        if (!integer(value) || value >= count || value <= (omitted.at(-1) ?? -1) ||
          (evidence !== undefined && evidence.rows[Math.floor(value / width)]?.fields[value % width] !== null)) return
        omitted.push(value)
      }
    }
    return { kind: 'cells', sheet, row, column, endRow, endColumn, ...(displayLength !== undefined && { displayLength }),
      ...(omitted !== undefined && { omitted }), ...(evidence !== undefined && { evidence }) }
  }
  if (data.kind === 'region') {
    const { surface, page, x, y, width, height, rendering } = data
    if ((surface !== 'image' && surface !== 'pdf' && surface !== 'slide') || !integer(page, 1) ||
      !unit(x) || !unit(y) || !unit(width) || !unit(height) || width === 0 || height === 0 ||
      x + width > 1 + Number.EPSILON || y + height > 1 + Number.EPSILON ||
      (rendering !== undefined && (surface !== 'pdf' || !digest(rendering)))) return
    return { kind: 'region', surface, page, x, y, width, height, ...(rendering !== undefined && { rendering }) }
  }
  return parseTextTarget(data)
}

export function fileReferenceAnchor(target: FileReferenceSource['target']): string {
  if (target.kind === 'cells') {
    const start = spreadsheetColumnName(target.column) + target.row, end = spreadsheetColumnName(target.endColumn) + target.endRow
    return target.sheet + '!' + start + (start === end ? '' : ':' + end)
  }
  if (target.kind === 'region') return target.surface === 'image' ? '图像选区' : '第 ' + target.page + ' 页 · 区域'
  if (target.kind === 'time') {
    const seconds = Math.floor(target.milliseconds / 1000)
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
  }
  if (target.kind === 'pdf-text') return '第 ' + target.line + ' 页 · 文字'
  if (target.kind === 'office-text') return '段落 ' + target.line
  if (target.kind === 'slide-text') return '第 ' + target.line + ' 张幻灯片 · 文字'
  if (target.kind === 'markdown') {
    const span = target.sourceSpan
    if (span === undefined) return '段落 ' + target.line + (target.endLine === target.line ? '' : '–' + target.endLine)
    return '第 ' + span.line + (span.endLine === span.line ? '' : '–' + span.endLine) + ' 行' +
      (span.column !== undefined && span.endColumn !== undefined ? ' · 第 ' + span.column + '–' + span.endColumn + ' 列' : ' · 预览块')
  }
  if (target.line === target.endLine && target.column !== undefined && target.endColumn !== undefined)
    return '第 ' + target.line + ' 行 · 第 ' + target.column + '–' + target.endColumn + ' 列'
  return '第 ' + target.line + (target.endLine === target.line ? '' : '–' + target.endLine) + ' 行'
}

export function parseFileReferenceSource(data: Record<string, unknown>): FileReferenceSource | undefined {
  const { tabId, origin, content } = data
  const target = parseFileReferenceTarget(data.target)
  if (!isWorkspaceId(tabId) || !digest(origin) || !digest(content) || target === undefined) return
  let output: FileReferenceSource['output']
  if (data.output !== undefined) {
    const value = object(data.output)
    if (value === undefined || !isWorkspaceId(value.turnId) || !integer(value.revision) || !isWorkspaceId(value.outputId) ||
      (value.version !== 'delivery' && value.version !== 'current')) return
    output = { turnId: value.turnId, revision: value.revision, outputId: value.outputId, version: value.version }
  }
  return { kind: 'file', tabId, origin, content, target, anchor: fileReferenceAnchor(target), ...(output !== undefined && { output }) }
}

export function diffReferenceAnchor(side: DiffReferenceSource['side'], target: DiffReferenceSource['target']): string {
  return (side === 'before' ? '修改前' : '修改后') + ' · ' + fileReferenceAnchor(target)
}

export function parseDiffReferenceSource(data: Record<string, unknown>): DiffReferenceSource | undefined {
  const { tabId, turnId, revision, changeId, side, content } = data
  const rawTarget = object(data.target)
  const target = rawTarget && parseTextTarget(rawTarget)
  if (!isWorkspaceId(tabId) || !isWorkspaceId(turnId) || !isWorkspaceId(changeId) || !integer(revision) ||
    (side !== 'before' && side !== 'after') || !digest(content) || target?.kind !== 'code') return
  const code = { ...target, kind: 'code' as const }
  return { kind: 'diff', tabId, turnId, revision, changeId, side, content, target: code, anchor: diffReferenceAnchor(side, code) }
}
