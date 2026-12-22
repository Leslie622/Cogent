/** 网格负责当前地址和可见的格式化值。原始数据读取另走 Host 租约。 */
import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { XlsxViewerController } from '@extend-ai/react-xlsx'
import { columnName } from '@shared/office-documents'
import { indexed } from '@shared/indexed'
import { parseFileReferenceTarget, type SheetReferenceTarget } from '@shared/workspace-context'
import { waitForReferenceView } from '@/lib/wait-for-view'
import type { OfficeReferenceSurface } from './channel'

function rangeTarget(controller: XlsxViewerController): SheetReferenceTarget | undefined {
  const { selection, activeSheet } = controller
  if (selection === null || activeSheet === null || controller.activeTab?.name !== activeSheet.name) return
  const target = parseFileReferenceTarget({
    kind: 'cells', sheet: activeSheet.name,
    row: Math.min(selection.start.row, selection.end.row) + 1,
    column: Math.min(selection.start.col, selection.end.col) + 1,
    endRow: Math.max(selection.start.row, selection.end.row) + 1,
    endColumn: Math.max(selection.start.col, selection.end.col) + 1
  })
  return target?.kind === 'cells' ? target : undefined
}

async function mergedSecondaries(controller: XlsxViewerController, sheet: NonNullable<XlsxViewerController['activeSheet']>,
  target: SheetReferenceTarget): Promise<Set<string> | undefined> {
  if (!sheet.hasHorizontalMerges && !sheet.hasVerticalMerges) return
  const height = target.endRow - target.row + 1
  if ((Math.max(sheet.maxUsedCol, sheet.maxHorizontalMergeEndCol) + 1) * height > 16_384)
    throw new Error('合并单元格的核对范围过大，请缩小选区')
  const rows = await controller.getRowsBatchAsync?.(sheet.workbookSheetIndex, target.row - 1, height)
  if (!rows) throw new Error('合并单元格尚未就绪，请重新选择')
  // 公共 API 给出与网格同批读取的零基地址及合并从属标记。
  const slots = new Set<string>()
  for (const row of rows as Array<{ index: number; cells: Array<{ col: number; isMergedSecondary?: boolean }> }>) {
    for (const cell of row.cells) if (cell.isMergedSecondary === true) slots.add(row.index + ':' + cell.col)
  }
  return slots
}

async function visibleCells(controller: XlsxViewerController, target: SheetReferenceTarget, signal: AbortSignal) {
  const sheet = controller.activeSheet
  if (sheet === null || sheet.name !== target.sheet) throw new Error('当前工作表已变化')
  const hiddenRows = new Set(sheet.hiddenRows ?? []), hiddenColumns = new Set(sheet.hiddenCols ?? [])
  const worksheet = controller.getActiveWorksheet()
  const merged = worksheet === null ? await mergedSecondaries(controller, sheet, target) : undefined
  // Viewer 的可见轴定义筛选后的显示顺序。用二分判断实际 Excel 坐标，避免在大表复制整条轴。
  const onAxis = (axis: readonly number[], coordinate: number) => {
    let low = 0, high = axis.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (axis[middle] < coordinate) low = middle + 1
      else high = middle
    }
    return axis.at(low) === coordinate
  }
  const rows: string[] = [], omitted: number[] = []
  let mergedCount = 0
  let length = 0, offset = 0
  for (let row = target.row - 1; row < target.endRow; row++) {
    for (let col = target.column - 1; col < target.endColumn; col++) {
      signal.throwIfAborted()
      const index = offset++
      if (hiddenRows.has(row) || hiddenColumns.has(col) ||
        (row <= sheet.maxUsedRow && sheet.visibleRows.length > 0 && !onAxis(sheet.visibleRows, row)) ||
        (col <= sheet.maxUsedCol && sheet.visibleCols.length > 0 && !onAxis(sheet.visibleCols, col))) {
        omitted.push(index); continue
      }
      if (worksheet?.isMergedSecondary(row, col) || merged?.has(row + ':' + col)) {
        omitted.push(index)
        mergedCount++
        continue
      }
      const display = controller.isWorkerBacked === true && controller.getCellSnapshotAsync !== undefined
        ? (await controller.getCellSnapshotAsync(sheet.workbookSheetIndex, row, col)).displayValue
        : controller.getCellDisplayValue({ row, col })
      const line = columnName(col + 1) + (row + 1) + ' ' + JSON.stringify(display)
      length += line.length + 1
      if (length > 54_000) throw new Error('选区文字超过引用上限，请缩小范围')
      rows.push(line)
    }
  }
  if (rows.length === 0) throw new Error(mergedCount > 0 ? '请选择合并范围左上角的主格' : '选区没有可分享的可见单元格')
  if (omitted.length > mergedCount) rows.push('已省略 ' + (omitted.length - mergedCount) + ' 个隐藏单元格')
  if (mergedCount > 0) rows.push('已省略 ' + mergedCount + ' 个合并范围的从属格')
  return { excerpt: rows.join('\n'), ...(omitted.length > 0 && { omitted }) }
}

function gridOffset(sizes: number[], axis: number[], hidden: number[] | undefined, overrides: Record<number, number>, fallback: number, end: number) {
  const hiddenSet = new Set(hidden ?? [])
  let sum = 0, cursor = 0
  // 已加载的网格尺寸按可见轴排列。尾部的空白行列由查看器按默认尺寸追加。
  for (const [offset, index] of axis.entries()) {
    if (index >= end) return sum
    sum += indexed(sizes, offset) ?? indexed(overrides, String(index)) ?? fallback
    cursor = index + 1
  }
  for (let index = cursor; index < end; index++)
    if (!hiddenSet.has(index)) sum += indexed(overrides, String(index)) ?? fallback
  return sum
}

const ROW_HEADER_WIDTH = 40
const COL_HEADER_HEIGHT = 24

/** 计算当前单元格选区相对视口的可视矩形，供浮动引用操作条锚定。 */
export function selectionViewportRect(controller: XlsxViewerController, viewport: HTMLElement | null): { x: number; y: number; width: number; height: number } | null {
  const selection = controller.selection
  const sheet = controller.activeSheet
  if (viewport === null || selection == null || sheet == null || controller.activeTab?.name !== sheet.name) return null
  const r1 = Math.min(selection.start.row, selection.end.row)
  const r2 = Math.max(selection.start.row, selection.end.row)
  const c1 = Math.min(selection.start.col, selection.end.col)
  const c2 = Math.max(selection.start.col, selection.end.col)
  const zoom = (controller.zoomScale || 100) / 100
  const bounds = viewport.getBoundingClientRect()
  const freezeRow = sheet.freezePanes?.row ?? 0
  const freezeCol = sheet.freezePanes?.col ?? 0
  const left = bounds.left + ROW_HEADER_WIDTH + gridOffset(sheet.colWidths, sheet.visibleCols, sheet.hiddenCols, sheet.colWidthOverridesPx, sheet.defaultColWidthPx, c1) * zoom - (c1 + 1 > freezeCol ? viewport.scrollLeft : 0)
  const right = bounds.left + ROW_HEADER_WIDTH + gridOffset(sheet.colWidths, sheet.visibleCols, sheet.hiddenCols, sheet.colWidthOverridesPx, sheet.defaultColWidthPx, c2 + 1) * zoom - (c2 + 1 > freezeCol ? viewport.scrollLeft : 0)
  const top = bounds.top + COL_HEADER_HEIGHT + gridOffset(sheet.rowHeights, sheet.visibleRows, sheet.hiddenRows, sheet.rowHeightOverridesPx, sheet.defaultRowHeightPx, r1) * zoom - (r1 + 1 > freezeRow ? viewport.scrollTop : 0)
  const bottom = bounds.top + COL_HEADER_HEIGHT + gridOffset(sheet.rowHeights, sheet.visibleRows, sheet.hiddenRows, sheet.rowHeightOverridesPx, sheet.defaultRowHeightPx, r2 + 1) * zoom - (r2 + 1 > freezeRow ? viewport.scrollTop : 0)
  const visibleLeft = Math.max(left, bounds.left + ROW_HEADER_WIDTH)
  const visibleRight = Math.min(right, bounds.right)
  const visibleTop = Math.max(top, bounds.top + COL_HEADER_HEIGHT)
  const visibleBottom = Math.min(bottom, bounds.bottom)
  if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) return null
  return { x: visibleLeft, y: visibleTop, width: visibleRight - visibleLeft, height: visibleBottom - visibleTop }
}

export function useSheetReference(bridge: OfficeReferenceSurface | undefined, active: boolean, ready: boolean,
  controller: XlsxViewerController, viewport: RefObject<HTMLDivElement | null>) {
  const live = useRef({ controller, ready }); live.current = { controller, ready }
  useLayoutEffect(() => {
    if (!active || bridge === undefined) return
    return bridge.bind({
      async read(signal) {
        const value = live.current.controller
        const target = rangeTarget(value)
        if (!live.current.ready || target === undefined) throw new Error('请选择工作表中不超过 256 格的连续范围')
        const { excerpt, omitted } = await visibleCells(value, target, signal)
        signal.throwIfAborted()
        if (live.current.controller.revision !== value.revision || JSON.stringify(rangeTarget(live.current.controller)) !== JSON.stringify(target))
          throw new Error('单元格选区已变化')
        return { target: { ...target, omitted }, excerpt }
      },
      async reveal(target, excerpt, signal) {
        if (target.kind !== 'cells') throw new Error('引用类型与工作表不匹配')
        const controller = await waitForReferenceView(() => live.current.ready ? live.current.controller : undefined, signal)
        const index = controller.tabs.findIndex(tab => tab.name === target.sheet)
        if (index < 0) throw new Error('原工作表已不可用')
        if (controller.activeTabIndex !== index) controller.setActiveTabIndex(index)
        const view = await waitForReferenceView(() => {
          const value = live.current
          return value.ready && value.controller.activeSheet?.name === target.sheet ? value.controller : undefined
        }, signal)
        const actual = await visibleCells(view, target, signal)
        if (excerpt === '') {
          if (actual.omitted?.some(offset => !target.omitted?.includes(offset)))
            throw new Error('新版工作表已隐藏部分核对单元格，请重新核对')
        } else {
          if (actual.excerpt !== excerpt || JSON.stringify(actual.omitted) !== JSON.stringify(target.omitted))
            throw new Error('原单元格显示值无法核实')
        }
        signal.throwIfAborted()
        if (live.current.controller.revision !== view.revision || live.current.controller.activeSheet?.name !== target.sheet)
          throw new Error('工作表已切换')
        const sheet = view.activeSheet!, scroll = viewport.current
        if (scroll === null) throw new Error('工作表尚未显示')
        view.selectRange({ start: { row: target.row - 1, col: target.column - 1 },
          end: { row: target.endRow - 1, col: target.endColumn - 1 } })
        const width = target.endColumn - target.column + 1
        const omitted = new Set(target.omitted)
        let first = 0
        while (omitted.has(first)) first++
        const row = target.row + Math.floor(first / width), column = target.column + first % width
        const top = gridOffset(sheet.rowHeights, sheet.visibleRows, sheet.hiddenRows, sheet.rowHeightOverridesPx, sheet.defaultRowHeightPx, row - 1)
        const left = gridOffset(sheet.colWidths, sheet.visibleCols, sheet.hiddenCols, sheet.colWidthOverridesPx, sheet.defaultColWidthPx, column - 1)
        const zoom = view.zoomScale / 100
        const desiredTop = row > (sheet.freezePanes?.row ?? 0) ? top * zoom : scroll.scrollTop
        const desiredLeft = column > (sheet.freezePanes?.col ?? 0) ? left * zoom : scroll.scrollLeft
        scroll.scrollTo({ top: desiredTop, left: desiredLeft })
        await waitForReferenceView(() => {
          if (viewport.current !== scroll || scroll.clientHeight === 0 || scroll.clientWidth === 0) return
          if (live.current.controller.activeSheet?.name !== target.sheet) throw new Error('工作表已切换')
          const range = rangeTarget(live.current.controller)
          const viewportTop = Math.min(desiredTop, Math.max(0, scroll.scrollHeight - scroll.clientHeight))
          const viewportLeft = Math.min(desiredLeft, Math.max(0, scroll.scrollWidth - scroll.clientWidth))
          if (Math.abs(scroll.scrollTop - viewportTop) > 2 || Math.abs(scroll.scrollLeft - viewportLeft) > 2) return
          return range?.row === target.row && range.column === target.column &&
            range.endRow === target.endRow && range.endColumn === target.endColumn ? true : undefined
        }, signal)
      }
    })
  }, [active, bridge, viewport])
}
