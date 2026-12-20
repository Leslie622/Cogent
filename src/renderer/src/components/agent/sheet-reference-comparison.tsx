/** 在历史卡片本地核对新版，用户点行号后才切换阅读位置。 */
import { useEffect, useRef, useState } from 'react'
import type { FileReferenceSource, WorkspaceReference } from '@shared/workspace-context'
import { columnName } from '@shared/office-documents'
import { compareSheetReference } from '@/lib/files/reference-navigation'
import { describeSheetFormula } from '@/lib/files/inspect-selection'
import { revealReference } from '@/lib/workspace-context/reference-source'
import { unwrapIpcError } from '@/lib/ipc'
import { Button } from '@/components/ui/button'

export function SheetReferenceComparison({ scopeId, reference }: {
  scopeId: string; reference: WorkspaceReference & { source: FileReferenceSource }
}) {
  const [comparison, setComparison] = useState<Awaited<ReturnType<typeof compareSheetReference>>>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [openedRow, setOpenedRow] = useState<number>()
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const { source } = reference
  const { target } = source
  const result = comparison?.result
  if (target.kind !== 'cells' || target.evidence === undefined) return null
  const compare = async (mode: 'original' | 'choose') => {
    if (pending.current !== null) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true); setError(undefined); setComparison(undefined); setOpenedRow(undefined)
    try {
      const result = await compareSheetReference(scopeId, reference, controller.signal, mode)
      if (!controller.signal.aborted) setComparison(result)
    } catch (cause) { if (!controller.signal.aborted) setError(unwrapIpcError(cause)) }
    finally { if (pending.current === controller) { pending.current = null; if (!controller.signal.aborted) setBusy(false) } }
  }
  const openRow = async (row: number) => {
    if (comparison?.result.status !== 'matched' || comparison.result.content === undefined || busy) return
    const { file, result: { content } } = comparison
    const sourceIndex = comparison.result.rows.indexOf(row)
    const fields = target.evidence?.rows[sourceIndex]?.fields
    if (fields === undefined) return
    const omitted = fields.flatMap((field, column) => field === null ? [column] : [])
    setBusy(true); setError(undefined)
    try {
      await revealReference(scopeId, { ...reference, excerpt: '', source: { ...source, content,
        target: { ...target, row, endRow: row, evidence: undefined, displayLength: undefined, omitted } } }, { current: file })
      setOpenedRow(row)
    } catch (cause) { setComparison(undefined); setError(unwrapIpcError(cause)) }
    finally { setBusy(false) }
  }
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap gap-1">
      <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void compare('original')}>{busy ? '正在核对…' : '核对新版'}</Button>
      {error !== undefined && source.output === undefined && <Button type="button" size="xs" variant="outline" disabled={busy}
        onClick={() => void compare('choose')}>选择文件核对</Button>}
    </div>
    {error !== undefined && <p role="alert" className="text-destructive">{error}</p>}
    {result?.status === 'matched' && <>
      <p role="status">已按识别列匹配第 {result.rows.join('、')} 行。{result.rows.some((row, index) => row !== target.row + index) && '位置已移动。'}
        {result.changed.length > 0 ? '以下单元格已变化。' : '所核对的值、公式和格式一致。'}</p>
      {openedRow !== undefined && <p role="status">已定位新版第 {openedRow} 行。</p>}
      {result.changed.length > 0 && <ul className="max-h-40 overflow-auto">
        {result.changed.map(({ row, column, current }) => <li key={row + ':' + column}>
          {columnName(column)}{row} · 新版 {current.type === 'empty' ? '空值' : current.value}
          {current.format !== undefined && ' · 格式 ' + current.format}
          {current.formula !== undefined && ' · ' + describeSheetFormula(current)}
        </li>)}
      </ul>}
      {result.content !== undefined && <div className="flex flex-wrap gap-1">{result.rows.map(row =>
        <Button type="button" size="xs" variant="ghost" key={row} disabled={busy}
          onClick={() => void openRow(row)}>查看新版第 {row} 行</Button>)}</div>}
    </>}
    {result?.status === 'ambiguous' && <p role="status">
      新版第 {result.candidates.join('、')} 行有重复识别值{result.truncated && '，还有其他匹配行'}。请打开表格确认。
    </p>}
    {result?.status === 'missing' && <p role="status">新版没有找到原工作表或对应记录。</p>}
    {result?.status === 'incomplete' && <p role="status">未能完整核对新版，原摘录仍可查看。</p>}
  </div>
}
