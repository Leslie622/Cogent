/** 确认显示值、原值和识别列分别进哪条路径。 */
import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { columnName, supportsSheetInspection } from '@shared/office-documents'
import type { SheetCellValue, SheetReferenceTarget } from '@shared/workspace-context'
import { fileReferenceContent } from '@/lib/files/reference-identity'
import { describeSheetFormula, inspectSelection } from '@/lib/files/inspect-selection'
import { unwrapIpcError } from '@/lib/ipc'
import type { Preview } from '@/stores/file-preview'
import { FileReferenceAction } from '../reference-action'
import type { FileSelectionMaterial, useFileReference } from '../file-reference-context'
import type { OfficeMaterial } from './channel'

type Selection = { target: SheetReferenceTarget; excerpt: string; port: MessagePort | null }

export function SheetReferenceReview({ quote, preview, read, getPort }: {
  quote: ReturnType<typeof useFileReference>; preview: Preview | undefined;
  read: (signal: AbortSignal) => Promise<OfficeMaterial>; getPort: () => MessagePort | null
}) {
  const [selection, setSelection] = useState<Selection>()
  const [keyColumn, setKeyColumn] = useState<number>()
  const [includeRaw, setIncludeRaw] = useState(false)
  const [raw, setRaw] = useState<SheetCellValue[]>()
  const [error, setError] = useState<string>()
  const [reading, setReading] = useState(false)
  const work = useRef<AbortController | null>(null)
  const generation = preview?.generation
  const finish = () => {
    work.current?.abort(); work.current = null; setReading(false)
    setSelection(undefined); setRaw(undefined); setIncludeRaw(false); setKeyColumn(undefined); setError(undefined)
  }
  useLayoutEffect(() => {
    finish()
    if (!quote.enabled) return
    const onBlur = () => finish()
    window.addEventListener('blur', onBlur)
    return () => { work.current?.abort(); window.removeEventListener('blur', onBlur) }
  }, [quote.enabled, generation])
  const check = (candidate: Selection, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (getPort() !== candidate.port) throw new Error('工作表视图已退出')
  }
  const readRaw = async (candidate: Selection, signal: AbortSignal, column?: number) => {
    if (preview === undefined || preview.leaseId === null || preview.descriptor === null) throw new Error('文件预览尚未就绪')
    const result = await inspectSelection(preview.leaseId, preview.descriptor.version, await fileReferenceContent(preview), candidate.target, signal, column)
    check(candidate, signal)
    if (result.status !== 'read') throw new Error('表格版本已变化')
    const selected = new Set(candidate.excerpt.split('\n').map(line => line.split(' ', 1)[0]))
    return { ...result, cells: result.cells.filter(cell => selected.has(columnName(cell.column) + cell.row)) }
  }
  const run = async (job: (signal: AbortSignal) => Promise<void>) => {
    if (work.current !== null) return
    const controller = new AbortController(); work.current = controller
    setReading(true); setError(undefined)
    try { await job(controller.signal) }
    catch (cause) { if (!controller.signal.aborted) setError(unwrapIpcError(cause)) }
    finally { if (work.current === controller) { work.current = null; setReading(false) } }
  }
  const start = () => void run(async signal => {
    const port = getPort()
    const material = await read(signal)
    if (material.target.kind !== 'cells') throw new Error('选区与工作表不匹配')
    const candidate = { target: material.target, excerpt: material.excerpt, port }
    check(candidate, signal)
    setSelection(candidate)
  })
  const add = () => void run(async signal => {
    if (selection === undefined) return
    const result = await quote.submit(async (captureSignal): Promise<FileSelectionMaterial> => {
      const pending = AbortSignal.any([signal, captureSignal])
      const current = await read(pending)
      if (JSON.stringify(current.target) !== JSON.stringify(selection.target) || current.excerpt !== selection.excerpt)
        throw new Error('工作表选区已变化，请重新预览')
      const evidence = keyColumn === undefined ? undefined : (await readRaw(selection, pending, keyColumn)).evidence
      const excerpt = includeRaw && raw !== undefined
        ? selection.excerpt + '\n\n原值与公式\n' + raw.map(cell => spellCell(cell)).join('\n')
        : selection.excerpt
      return { target: { ...selection.target, displayLength: selection.excerpt.length, evidence }, excerpt, check: () => check(selection, pending) }
    })
    if (result) finish()
  })
  if (!quote.enabled) return null
  if (selection === undefined) return <FileReferenceAction {...quote} busy={reading} error={error} label="引用所选单元格" add={start} />
  const file = preview?.descriptor
  const canInspect = file != null && supportsSheetInspection(file.name, file.size)
  const width = selection.target.endColumn - selection.target.column + 1
  return <div className="flex shrink-0 flex-col gap-2 border-b bg-background px-3 py-2" data-sheet-reference-review>
    <p className="text-sm">{selection.target.sheet} · 分享预览</p>
    <pre className="max-h-36 overflow-auto whitespace-pre-wrap text-xs">{includeRaw && raw !== undefined
      ? selection.excerpt + '\n\n' + raw.map(cell => spellCell(cell)).join('\n') : selection.excerpt}</pre>
    {canInspect && <div className="flex flex-wrap items-center gap-2 text-xs">
      <label className="flex items-center gap-1"><input type="checkbox" checked={includeRaw} disabled={reading || quote.busy}
        onChange={event => {
          if (!event.target.checked) { setIncludeRaw(false); return }
          void run(async signal => { const value = await readRaw(selection, signal); setRaw(value.cells); setIncludeRaw(true) })
        }} />分享原值与公式</label>
      <label className="flex items-center gap-1">新版识别列
        <select className="rounded-md border bg-background p-1" value={keyColumn ?? ''} disabled={reading || quote.busy}
          onChange={event => setKeyColumn(event.target.value === '' ? undefined : Number(event.target.value))}>
          <option value="">不设置</option>
          {Array.from({ length: width }, (_, index) => index + selection.target.column).map(column =>
            <option key={column} value={column}>{columnName(column)}</option>)}
        </select>
      </label>
    </div>}
    {(error ?? quote.error) !== undefined && <p role="alert" className="text-xs text-destructive">{error ?? quote.error}</p>}
    <div className="flex gap-1">
      <Button type="button" size="xs" disabled={reading || quote.busy} onClick={add}>加入对话</Button>
      <Button type="button" size="xs" variant="ghost" onClick={finish}>取消</Button>
    </div>
  </div>
}

function spellCell(cell: SheetCellValue) {
  const raw = columnName(cell.column) + cell.row + ' ' + cell.type + ' ' + JSON.stringify(cell.value)
  const formula = describeSheetFormula(cell)
  return formula === undefined ? raw : raw + ' ' + formula
}
