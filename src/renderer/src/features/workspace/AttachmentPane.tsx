/**
 * 用户消息附件卡的右侧预览页（工作区标签，kind='attachment'）。
 * 字节只经 main 的受管 id 分块 IPC（attachments:read）读取 —— 附件原件在 Host
 * 私有域，文件工作区的路径租约按政策拒绝该目录，不能为预览开旁路；
 * 也不接收路径，与「预览/导出只按受管 id」的出口约束一致。
 * 可内嵌的类型复用文件预览的查看器（图片/PDF/Office 走 blob URL，文本走
 * TextPreview），OFD、压缩包等没有渲染器的类型如实给元信息 + 定位/另存。
 */
import { useEffect, useRef, useState } from 'react'
import { Download, FileX, FolderOpen } from 'lucide-react'
import { cn } from 'cn'
import { Hint } from '@/components/Hint'
import { fileTypeVisual } from '@/components/FileTypeVisual'
import { Button } from '@/components/ui/button'
import { showErrorToast } from '@/components/ui/sonner'
import { Spinner } from '@/components/ui/spinner'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { attachmentPreviewKind, formatAttachmentBytes, ATTACHMENT_LIMITS, type AttachmentPreviewKind } from '@shared/attachments'
import { FILE_LIMITS } from '@shared/files'
import { unwrapIpcError } from '@/lib/ipc'
import { useFilePreviewStore } from '@/stores/file-preview'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import ImagePreview from '@/features/files/visual/image/ImagePreview'
import OfficePreview from '@/features/files/visual/office/OfficePreview'
import TextPreview from '@/features/files/TextPreview'
import PdfPreview from '@/features/files/PdfPreview'

type AttachmentTab = Extract<WorkspaceTab, { kind: 'attachment' }>

/** 不同类型各自的预览容量：Office 与文件预览同档（PPTX 64 MiB，其余 25 MiB），
 *  图片 20 MiB，文本 20 MiB，其余二进制沿用 FILE_LIMITS.binary。 */
function previewLimit(kind: AttachmentPreviewKind, name: string): number {
  if (kind === 'office') return (/\.pptx$/i.test(name) ? 64 : 25) * 1024 * 1024
  if (kind === 'image') return ATTACHMENT_LIMITS.imageBytes
  if (kind === 'text') return FILE_LIMITS.text
  return FILE_LIMITS.binary
}

async function readAttachment(id: string): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let offset = 0
  for (;;) {
    const part = await window.cogent.attachmentRead(id, offset, ATTACHMENT_LIMITS.chunkBytes)
    if (part.base64 !== '') chunks.push(Uint8Array.from(atob(part.base64), (char) => char.charCodeAt(0)))
    // 主进程每块至少推进 1 字节；不推进说明原件比登记大小短，不能死循环。
    if (part.done) break
    if (part.nextOffset <= offset) throw new Error('附件读取未推进，原件可能已损坏')
    offset = part.nextOffset
  }
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length }
  return bytes
}

/** 与文件预览一致的编码兜底：BOM 优先，其余按 UTF-8。 */
function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  return new TextDecoder('utf-8').decode(bytes)
}

function TypeLine({ name, size }: { name: string; size: number }) {
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toUpperCase() : ''
  return (
    <span className="truncate text-xs text-muted-foreground">
      {ext !== '' && <span className="mr-1.5 font-medium text-muted-foreground/90">{ext}</span>}
      {formatAttachmentBytes(size)}
    </span>
  )
}

function MediaAttachment({ kind, url, name, active }: { kind: 'audio' | 'video'; url: string; name: string; active: boolean }) {
  const ref = useRef<HTMLMediaElement | null>(null)
  useEffect(() => {
    const element = ref.current
    if (element !== null && !active) element.pause()
  }, [active])
  const assign = (node: HTMLMediaElement | null): void => { ref.current = node }
  return kind === 'audio'
    ? <audio ref={assign} controls src={url} className="w-full" aria-label={name} />
    : <video ref={assign} controls src={url} className="max-h-full w-full" aria-label={name} />
}

export function AttachmentPane({ tab, active }: { tab: AttachmentTab; active: boolean }) {
  const kind = attachmentPreviewKind(tab.title, tab.mime)
  const visual = fileTypeVisual(tab.title, tab.mime)
  const [text, setText] = useState<string | null>(null)
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(kind !== 'other')
  const limit = previewLimit(kind, tab.title)
  const tooLarge = kind !== 'other' && tab.size > limit

  useEffect(() => {
    if (kind === 'other') { setLoading(false); return }
    if (tab.size > limit) { setLoading(false); return }
    let created: string | null = null
    // 生命周期袋：异步续体读它，避免 lint 把 let 布尔当成常量
    const lifetime = { alive: true }
    setLoading(true); setError(null); setText(null); setUrl(null)
    void (async () => {
      const bytes = await readAttachment(tab.attachmentId)
      if (!lifetime.alive) return
      if (kind === 'text') setText(decodeText(bytes))
      else {
        created = URL.createObjectURL(new Blob([bytes], { type: tab.mime }))
        setUrl(created)
      }
      setLoading(false)
    })().catch((cause: unknown) => {
      if (!lifetime.alive) return
      setError(unwrapIpcError(cause))
      setLoading(false)
    })
    return () => { lifetime.alive = false; if (created !== null) URL.revokeObjectURL(created) }
  }, [tab.attachmentId, tab.size, tab.mime, kind, limit])

  // 图片/PDF/Office 查看器把倍率、页数与滚动写进文件预览仓的 tab 槽；附件标签
  // 不经 file-preview 的 byTab 清理路径，关闭时在这里摘掉。
  useEffect(() => () => {
    useFilePreviewStore.setState((state) => {
      if (!Object.hasOwn(state.views, tab.id)) return state
      const views = { ...state.views }
      delete views[tab.id]
      return { views }
    })
  }, [tab.id])

  const action = (name: 'reveal' | 'save'): void => {
    // 操作失败不挤掉已加载的预览（阅读面只留给读取失败/超容量），走全局 toast。
    void window.cogent.attachmentAction(tab.attachmentId, name).catch((cause: unknown) => showErrorToast(unwrapIpcError(cause), '附件操作失败'))
  }
  const openUrl = (value: string): void => { useWorkspaceStore.getState().openBrowser(value, undefined, tab.scopeId) }

  const unavailable = error !== null ? error : tooLarge
    ? `文件超过 ${Math.round(limit / 1024 / 1024)} MiB 预览容量，请用系统打开`
    : null

  return (
    <aside className="flex h-full min-h-0 min-w-0 flex-col" aria-label="附件预览" data-attachment-preview data-attachment-id={tab.attachmentId}>
      <header className="flex h-10 shrink-0 items-center gap-1 border-b px-2" data-attachment-toolbar>
        <visual.Icon className={cn('size-5 shrink-0', visual.tone)} />
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <Hint tip={<span className="break-all">{tab.title}</span>}>
            <span className="block min-w-0 truncate text-sm">{tab.title}</span>
          </Hint>
          <TypeLine name={tab.title} size={tab.size} />
        </div>
        <Hint tip="定位原件"><Button variant="ghost" size="icon-sm" aria-label="定位原件" onClick={() => action('reveal')}><FolderOpen /></Button></Hint>
        <Hint tip="另存为"><Button variant="ghost" size="icon-sm" aria-label="另存为" onClick={() => action('save')}><Download /></Button></Hint>
      </header>
      {loading && (
        <div role="status" aria-busy="true" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
          <Spinner aria-label="正在读取附件" className="size-5" />
          正在读取附件…
        </div>
      )}
      {!loading && unavailable !== null && (
        <Empty role="alert" className="p-6">
          <EmptyHeader>
            <EmptyMedia variant="icon"><FileX aria-hidden="true" /></EmptyMedia>
            <EmptyTitle className="break-words">{unavailable}</EmptyTitle>
            <EmptyDescription className="break-words">{tab.title}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <span className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => action('reveal')}>定位原件</Button>
              <Button variant="outline" size="sm" onClick={() => action('save')}>另存为</Button>
            </span>
          </EmptyContent>
        </Empty>
      )}
      {!loading && unavailable === null && kind === 'other' && (
        <Empty className="p-6">
          <EmptyHeader>
            <EmptyMedia variant="icon"><FileX aria-hidden="true" /></EmptyMedia>
            <EmptyTitle>此类型没有内嵌预览</EmptyTitle>
            <EmptyDescription className="break-words">{tab.title}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <span className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => action('reveal')}>定位原件</Button>
              <Button variant="outline" size="sm" onClick={() => action('save')}>另存为</Button>
            </span>
          </EmptyContent>
        </Empty>
      )}
      {!loading && unavailable === null && kind === 'text' && text !== null && (
        <div className="min-h-0 flex-1 overflow-hidden">
          <TextPreview text={text} name={tab.title} active={active} />
        </div>
      )}
      {!loading && unavailable === null && kind !== 'text' && kind !== 'other' && url !== null && (
        <div className="min-h-0 flex-1 overflow-hidden">
          {kind === 'image' && (
            <ImagePreview url={url} name={tab.title} tabId={tab.id} active={active} onSave={() => window.cogent.attachmentAction(tab.attachmentId, 'save')} />
          )}
          {kind === 'pdf' && <PdfPreview url={url} tabId={tab.id} active={active} />}
          {kind === 'office' && <OfficePreview url={url} name={tab.title} tabId={tab.id} active={active} onOpenUrl={openUrl} />}
          {(kind === 'audio' || kind === 'video') && (
            <div className="flex h-full items-center justify-center p-3">
              <MediaAttachment kind={kind} url={url} name={tab.title} active={active} />
            </div>
          )}
        </div>
      )}
    </aside>
  )
}
