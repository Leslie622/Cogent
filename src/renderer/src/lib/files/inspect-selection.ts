/** 表格核对使用已授权租约和独立取消身份。 */
import type { SheetCellValue, SheetReferenceTarget } from '@shared/workspace-context'
import { cancelFileOperation } from './client'

export async function inspectSelection(leaseId: string, version: string, content: string, target: SheetReferenceTarget, signal: AbortSignal,
  keyColumn?: number) {
  const operationId = crypto.randomUUID()
  const cancel = () => { void cancelFileOperation(operationId).catch(() => {}) }
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await window.cogent.fileViewsRequest('fileViews.inspectSelection', { leaseId, version, content, target, operationId, keyColumn })
    signal.throwIfAborted()
    return result
  } finally { signal.removeEventListener('abort', cancel) }
}

export function describeSheetFormula({ formula, formulaOrigin, cached }: SheetCellValue): string | undefined {
  if (formula === undefined) return
  const label = formulaOrigin === undefined ? '公式' : (formulaOrigin.kind === 'array' ? '数组公式原式' : '共享公式原式') + ' ' + formulaOrigin.address
  return label + ' ' + JSON.stringify(formula) + (cached ? ' · 文件缓存' : ' · 无缓存')
}
