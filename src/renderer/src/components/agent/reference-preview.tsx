/** 输入区和历史共用的引用按钮与只读材料预览。 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconPhoto, IconQuote } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { unwrapIpcError } from '@/lib/ipc'
import { revealReference } from '@/lib/workspace-context/reference-source'
import type { WorkspaceReference } from '@shared/workspace-context'
import { SheetReferenceComparison } from './sheet-reference-comparison'

function ReferenceImage({ id }: { id: string }) {
  const [image, setImage] = useState<string>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    let current = true
    void window.cogent.attachmentPreview(id, false).then(
      value => { if (current) setImage(value) },
      cause => { if (current) setError(unwrapIpcError(cause)) }
    )
    return () => { current = false }
  }, [id])
  if (error !== undefined) return <p role="alert" className="text-destructive">配图不可用。{error}</p>
  if (image === undefined) return <p role="status">正在读取配图…</p>
  return <img src={image} alt="引用配图" className="max-h-64 w-full rounded-md object-contain" />
}

export function ReferencePreview({ reference, scopeId, image, pictureStatus, openRequest, children, onDragStart }: {
  reference: WorkspaceReference
  scopeId?: string
  image?: string
  pictureStatus?: string
  openRequest?: number
  children?: ReactNode
  onDragStart?: React.DragEventHandler<HTMLButtonElement>
}) {
  const [open, setOpen] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>()
  const [locating, setLocating] = useState(false)
  const openedBySearch = useRef(false)
  useEffect(() => {
    if (openRequest !== undefined || openedBySearch.current) setOpen(openRequest !== undefined)
    openedBySearch.current = openRequest !== undefined
  }, [openRequest])
  const { source } = reference
  const name = [reference.label, source.anchor].filter(Boolean).join(' · ')
  const locate = async (mode?: 'choose') => {
    if (scopeId === undefined) return
    setLocating(true)
    try {
      const result = await revealReference(scopeId, reference, mode)
      setFeedback({ text: { exact: '已高亮原处', relocated: '已重新定位', page: '已到原页，未能核实具体摘录',
        candidates: '请在原标签中选择对应位置' }[result] })
    } catch (cause) { setFeedback({ error: true, text: unwrapIpcError(cause) }) }
    finally { setLocating(false) }
  }
  return <Popover open={open} onOpenChange={value => { setOpen(value); if (!value) setFeedback(undefined) }}>
    <PopoverTrigger
      render={<button type="button" draggable={onDragStart !== undefined} onDragStart={onDragStart} />}
      data-reference-id={reference.refId}
      aria-label={[name, image === undefined ? pictureStatus : '有配图'].filter(Boolean).join('，')}
      title={name}
      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 align-baseline text-sm font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <IconQuote className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{name}</span>
      {image !== undefined && <IconPhoto className="size-3.5 shrink-0" aria-hidden />}
    </PopoverTrigger>
    {open && <PopoverContent align="start" className="max-h-[min(75vh,40rem)] w-[min(88vw,28rem)] overflow-y-auto [overflow-wrap:anywhere]">
      <PopoverTitle>{name}</PopoverTitle>
      <p className="text-xs text-muted-foreground">
        {{ office: '办公面板引用', web: '网页引用', file: '文件引用', diff: '差异引用', 'mcp-app': '面板快照' }[source.kind]}
        {reference.capturedAt > 0 && ' · ' + new Date(reference.capturedAt).toLocaleString()}
      </p>
      {reference.excerpt.trim() === ''
        ? <p className="text-muted-foreground">{image === undefined ? '仅位置' : '引用画面'}</p>
        : <blockquote className="border-l-2 border-border pl-2 whitespace-pre-wrap">{reference.excerpt}</blockquote>}
      {image !== undefined && <ReferenceImage key={image} id={image} />}
      {reference.image?.textOnly && <p className="text-xs text-muted-foreground">本次仅发送文字，配图保留在此处</p>}
      {pictureStatus !== undefined && <p role="status" className="text-xs text-muted-foreground">{pictureStatus}</p>}
      {children === undefined && reference.note && <p className="whitespace-pre-wrap">{reference.note}</p>}
      {feedback !== undefined && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-destructive' : 'text-muted-foreground'}>{feedback.text}</p>}
      {scopeId !== undefined && source.kind !== 'mcp-app' && <div className="flex flex-wrap gap-1">
        <Button size="xs" variant="outline" disabled={locating} onClick={() => void locate()}>回到原处</Button>
        {source.kind === 'file' && source.output === undefined && feedback?.error && <Button size="xs" variant="outline" disabled={locating} onClick={() => void locate('choose')}>选择原件</Button>}
      </div>}
      {scopeId !== undefined && source.kind === 'file' && source.target.kind === 'cells' && source.target.evidence !== undefined &&
        <SheetReferenceComparison key={scopeId + ':' + reference.refId} scopeId={scopeId} reference={{ ...reference, source }} />}
      {children}
    </PopoverContent>}
  </Popover>
}
