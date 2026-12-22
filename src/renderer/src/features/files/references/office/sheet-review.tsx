/** 确认显示值、原值和识别列分别进哪条路径。 */
import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { IconQuote } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Hint } from '@/components/Hint'
import { Spinner } from '@/components/ui/spinner'
import { columnName, supportsSheetInspection } from '@shared/office-documents'
import type { SheetCellValue, SheetReferenceTarget } from '@shared/workspace-context'
import { fileReferenceContent } from '@/lib/files/reference-identity'
import { describeSheetFormula, inspectSelection } from '@/lib/files/inspect-selection'
import { unwrapIpcError } from '@/lib/ipc'
import type { Preview } from '@/stores/file-preview'
import type { FileSelectionMaterial, useFileReference } from '../FileReferenceContext'
import type { OfficeMaterial } from './channel'

type Selection = { target: SheetReferenceTarget; excerpt: string; port: MessagePort | null }

export function SheetReferenceReview({ quote, preview, read, getPort, hideTrigger = false, startRef, onStateChange }: {
  quote: ReturnType<typeof useFileReference>; preview: Preview | undefined;
  read: (signal: AbortSignal) => Promise<OfficeMaterial>; getPort: () => MessagePort | null
  hideTrigger?: boolean
  startRef?: RefObject<(() => void) | null>
  onStateChange?: (state: { enabled: boolean; busy: boolean }) => void
}) {
  const [selection, setSelection] = useState<Selection>()
  const [keyColumn, setKeyColumn] = useState<number>()
  const [includeRaw, setIncludeRaw] = useState(false)
  const [raw, setRaw] = useState<SheetCellValue[]>()
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState<'start' | 'raw' | 'add' | null>(null)
  const reading = pending !== null
  const keyColumnId = useId()
  const work = useRef<AbortController | null>(null)
  const generation = preview?.generation
  const finish = () => {
    work.current?.abort(); work.current = null; setPending(null)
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
  const run = async (kind: 'start' | 'raw' | 'add', job: (signal: AbortSignal) => Promise<void>) => {
    if (work.current !== null) return
    const controller = new AbortController(); work.current = controller
    setPending(kind); setError(undefined)
    try { await job(controller.signal) }
    catch (cause) { if (!controller.signal.aborted) setError(unwrapIpcError(cause)) }
    finally { if (work.current === controller) { work.current = null; setPending(null) } }
  }
  const start = () => void run('start', async signal => {
    const port = getPort()
    const material = await read(signal)
    if (material.target.kind !== 'cells') throw new Error('选区与工作表不匹配')
    const candidate = { target: material.target, excerpt: material.excerpt, port }
    check(candidate, signal)
    setSelection(candidate)
  })
  const latestStart = useRef(start); latestStart.current = start
  useLayoutEffect(() => {
    if (startRef === undefined) return
    startRef.current = () => latestStart.current()
    return () => { startRef.current = null }
  }, [startRef])
  useLayoutEffect(() => {
    onStateChange?.({ enabled: quote.enabled, busy: reading || quote.busy })
  }, [onStateChange, quote.busy, quote.enabled, reading])
  const add = () => void run('add', async signal => {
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
  if (selection === undefined) return <>
    {(error ?? quote.error) !== undefined && (
      <div role="alert" className="popover-glass absolute right-3 bottom-12 z-20 max-w-[min(calc(100%-24px),24rem)] truncate rounded-lg bg-popover px-3 py-1 text-xs text-destructive shadow-md ring-1 ring-destructive/20">
        {error ?? quote.error}
      </div>
    )}
    {!hideTrigger && <div className="popover-glass absolute right-3 bottom-3 z-20 flex flex-nowrap items-center gap-0.5 rounded-xl bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10" data-office-controls>
      <Hint tip="引用所选单元格">
        <Button type="button" variant="ghost" size="icon-xs" aria-label="引用所选单元格" disabled={reading || quote.busy} onClick={start}>
          <IconQuote />
        </Button>
      </Hint>
    </div>}
  </>
  const file = preview?.descriptor
  const canInspect = file != null && supportsSheetInspection(file.name, file.size)
  const width = selection.target.endColumn - selection.target.column + 1
  const keyColumnItems = canInspect
    ? [
        { value: 'none', label: '不设置' },
        ...Array.from({ length: width }, (_, index) => {
          const column = index + selection.target.column
          return { value: String(column), label: columnName(column) }
        }),
      ]
    : []
  return <div className="popover-glass absolute inset-x-3 bottom-3 z-30 mx-auto flex w-[min(calc(100%-24px),28rem)] flex-col gap-2 rounded-xl bg-popover p-3 text-popover-foreground shadow-xl ring-1 ring-foreground/10" data-sheet-reference-review aria-busy={reading || quote.busy || undefined}>
    <p className="text-sm font-medium">{selection.target.sheet} · 分享预览</p>
    <pre className="max-h-36 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap">{includeRaw && raw !== undefined
      ? selection.excerpt + '\n\n' + raw.map(cell => spellCell(cell)).join('\n') : selection.excerpt}</pre>
    {canInspect && <div className="flex flex-wrap items-center gap-3 text-xs">
      <label className="flex cursor-pointer items-center gap-1.5">
        <Checkbox
          checked={includeRaw}
          disabled={reading || quote.busy}
          onCheckedChange={checked => {
            if (checked !== true) { setIncludeRaw(false); return }
            void run('raw', async signal => { const value = await readRaw(selection, signal); setRaw(value.cells); setIncludeRaw(true) })
          }}
        />
        分享原值与公式
      </label>
      {pending === 'raw' && (
        <span role="status" className="inline-flex items-center gap-1 text-muted-foreground">
          <Spinner aria-hidden="true" className="size-3" />
          正在读取…
        </span>
      )}
      <div className="flex items-center gap-1.5">
        <label htmlFor={keyColumnId} className="cursor-pointer">新版识别列</label>
        <Select
          value={keyColumn === undefined ? 'none' : String(keyColumn)}
          items={keyColumnItems}
          disabled={reading || quote.busy}
          onValueChange={next => setKeyColumn(next === null || next === 'none' ? undefined : Number(next))}
        >
          <SelectTrigger id={keyColumnId} size="sm" className="h-7 min-w-24 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent side="top" align="start" alignItemWithTrigger={false} className="max-h-56">
            <SelectGroup>
              {keyColumnItems.map(item => (
                <SelectItem key={item.value} value={item.value} className="text-xs">
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
    </div>}
    {(error ?? quote.error) !== undefined && <p role="alert" className="text-xs text-destructive">{error ?? quote.error}</p>}
    <div className="flex items-center justify-end gap-1.5">
      <Button type="button" size="xs" variant="ghost" onClick={finish}>取消</Button>
      <Button type="button" size="xs" variant="default" disabled={reading || quote.busy} onClick={add}>
        {pending === 'add' && <Spinner aria-hidden="true" className="size-3" />}
        加入对话
      </Button>
    </div>
  </div>
}

function spellCell(cell: SheetCellValue) {
  const raw = columnName(cell.column) + cell.row + ' ' + cell.type + ' ' + JSON.stringify(cell.value)
  const formula = describeSheetFormula(cell)
  return formula === undefined ? raw : raw + ' ' + formula
}
