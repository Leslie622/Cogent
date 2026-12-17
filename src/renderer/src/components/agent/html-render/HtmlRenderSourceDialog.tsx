/**
 * 成品源码（对话内 HTML 可视化）：冻结后的自包含页面（图表库、图片与 bootstrap 已内联），不是模型给的原始输入。
 * 源码经专属 IPC 从 Main 持有的页面取出；这里只读，可搜索、复制与另存。
 * 只读的代码视图与文件预览同一套（lib/readonly-code）：行号、查找、随应用主题与用户的代码字号。
 */
import { useEffect, useState } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { Code, Copy, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { showErrorToast } from '@/components/ui/sonner'
import { Spinner } from '@/components/ui/spinner'
import { htmlRenderBridge } from '@/lib/html-render/client'
import { humanizeError } from '@/lib/ipc'
import { readOnlyCode } from '@/lib/readonly-code'
import { HtmlRenderSaveButton } from './HtmlRenderSaveButton'

type Source = { status: 'loading' } | { status: 'ready'; html: string } | { status: 'failed'; message: string }

/** 超过这个长度的源码不进编辑器（内嵌的库与图片动辄几 MB 的单行），只留复制与另存。 */
const SOURCE_EDITOR_LIMIT = 1_000_000

export function HtmlRenderSourceDialog({ leaseId, title, onClose }: { leaseId: string; title: string; onClose: () => void }) {
  const bridge = htmlRenderBridge()
  const [source, setSource] = useState<Source>({ status: 'loading' })
  const [host, setHost] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    bridge?.source({ leaseId }).then(
      (result) => {
        if (!cancelled) setSource({ status: 'ready', html: result.html })
      },
      (error: unknown) => {
        if (!cancelled) setSource({ status: 'failed', message: humanizeError(error) })
      }
    )
    return () => {
      cancelled = true
    }
  }, [bridge, leaseId])

  useEffect(() => {
    if (host === null || source.status !== 'ready' || source.html.length > SOURCE_EDITOR_LIMIT) return
    const view = new EditorView({
      parent: host,
      state: EditorState.create({ doc: source.html, extensions: [readOnlyCode('可视化成品源码')] })
    })
    return () => {
      view.destroy()
    }
  }, [host, source])

  const copy = async (): Promise<void> => {
    if (source.status !== 'ready') return
    try {
      await navigator.clipboard.writeText(source.html)
      toast.success('已复制源码')
    } catch (error) {
      showErrorToast(humanizeError(error), '复制失败')
    }
  }

  const ready = source.status === 'ready'
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent showCloseButton={false} className="flex h-[min(88vh,960px)] w-[min(94vw,1240px)] flex-col gap-0 p-0 sm:max-w-none">
        <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-2">
          <DialogTitle className="min-w-0 flex-1 truncate text-sm">成品源码 · {title}</DialogTitle>
          <Button variant="ghost" size="icon-xs" aria-label="复制源码" disabled={!ready} onClick={() => { void copy() }}>
            <Copy />
          </Button>
          <HtmlRenderSaveButton leaseId={leaseId} />
          <DialogClose render={<Button variant="ghost" size="icon-sm" aria-label="关闭源码" />}>
            <X />
            <span className="sr-only">关闭</span>
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 flex-1">
          {source.status === 'loading' && (
            <div className="flex size-full items-center justify-center" role="status" aria-label="正在读取源码">
              <Spinner className="text-muted-foreground" />
            </div>
          )}
          {source.status === 'failed' && <p role="alert" className="p-4 text-sm text-muted-foreground">{source.message}</p>}
          {ready && source.html.length > SOURCE_EDITOR_LIMIT && (
            <p className="p-4 text-sm text-muted-foreground">
              页面有 {Math.round(source.html.length / 1024 / 1024)} MB（内嵌了图表库或图片），不在这里展开；可以复制源码或另存后查看。
            </p>
          )}
          {ready && source.html.length <= SOURCE_EDITOR_LIMIT && <div ref={setHost} className="code-typography size-full overflow-hidden" />}
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function HtmlRenderSourceButton({ leaseId, title }: { leaseId: string; title: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Hint tip="查看源码">
        <Button variant="ghost" size="icon-xs" aria-label="查看源码" onClick={() => setOpen(true)}>
          <Code />
        </Button>
      </Hint>
      {open && <HtmlRenderSourceDialog leaseId={leaseId} title={title} onClose={() => setOpen(false)} />}
    </>
  )
}
