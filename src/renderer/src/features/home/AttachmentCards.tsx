/** 输入区与历史复用的附件卡；正常只显示文件信息，异常才提供操作提示。 */
import { useEffect, useState } from 'react'
import { cn } from 'cn'
import { Hint } from '@/components/Hint'
import {
  IconFile, IconFileTypeTxt, IconFileTypePdf, IconFileTypeDocx, IconFileTypeXls, IconFileTypeCsv,
  IconFileTypePpt, IconFileTypeZip, IconFileTypeHtml, IconFileTypeCss, IconFileTypeJs, IconFileTypeTs,
  IconFileTypeTsx, IconFileTypeJsx, IconFileTypeXml, IconFileTypePng, IconFileTypeJpg, IconFileTypeSvg,
  IconFileTypeRs, IconFileTypeSql, IconFileTypeVue, IconFileTypePhp, IconFileMusic, IconFileUnknown,
  IconPhoto, IconVideo, IconX, IconRefresh, IconDownload, IconFolder, type TablerIcon
} from '@tabler/icons-react'
import { Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentDescription,
  AttachmentGroup, AttachmentMedia, AttachmentRemove, AttachmentStatus, AttachmentTitle, AttachmentTrigger } from '@/components/agent/attachment'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import type { DraftAttachment } from '@/stores/attachments'
import { formatAttachmentBytes as formatBytes, hasLocalAttachmentReader, NATIVE_IMAGE_MIMES, type AttachmentRef } from '@shared/attachments'
import { unwrapIpcError } from '@/lib/ipc'

/** 模型不能原生接收、宿主也没有本地解析器时只能作为文件引用发送；之后能读到什么取决于模型选的工具。 */
export function isReferenceOnlyAttachment(ref: AttachmentRef, imageInput: boolean): boolean {
  if (imageInput && NATIVE_IMAGE_MIMES.includes(ref.mime)) return false
  return !hasLocalAttachmentReader(ref)
}
/** 文件类型图标与色调：同类型的扩展名先命中，mime 只做兜底；未知回退通用文件。 */
const FILE_VISUALS: Record<string, { Icon: TablerIcon; tone: string }> = {
  txt: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  text: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  log: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  md: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  pdf: { Icon: IconFileTypePdf, tone: 'text-red-500' },
  doc: { Icon: IconFileTypeDocx, tone: 'text-blue-500' },
  docx: { Icon: IconFileTypeDocx, tone: 'text-blue-500' },
  xls: { Icon: IconFileTypeXls, tone: 'text-emerald-500' },
  xlsx: { Icon: IconFileTypeXls, tone: 'text-emerald-500' },
  csv: { Icon: IconFileTypeCsv, tone: 'text-emerald-500' },
  ppt: { Icon: IconFileTypePpt, tone: 'text-orange-500' },
  pptx: { Icon: IconFileTypePpt, tone: 'text-orange-500' },
  zip: { Icon: IconFileTypeZip, tone: 'text-amber-500' },
  rar: { Icon: IconFileTypeZip, tone: 'text-amber-500' },
  '7z': { Icon: IconFileTypeZip, tone: 'text-amber-500' },
  gz: { Icon: IconFileTypeZip, tone: 'text-amber-500' },
  tar: { Icon: IconFileTypeZip, tone: 'text-amber-500' },
  html: { Icon: IconFileTypeHtml, tone: 'text-violet-500' },
  htm: { Icon: IconFileTypeHtml, tone: 'text-violet-500' },
  css: { Icon: IconFileTypeCss, tone: 'text-violet-500' },
  js: { Icon: IconFileTypeJs, tone: 'text-violet-500' },
  mjs: { Icon: IconFileTypeJs, tone: 'text-violet-500' },
  cjs: { Icon: IconFileTypeJs, tone: 'text-violet-500' },
  ts: { Icon: IconFileTypeTs, tone: 'text-violet-500' },
  mts: { Icon: IconFileTypeTs, tone: 'text-violet-500' },
  cts: { Icon: IconFileTypeTs, tone: 'text-violet-500' },
  tsx: { Icon: IconFileTypeTsx, tone: 'text-violet-500' },
  jsx: { Icon: IconFileTypeJsx, tone: 'text-violet-500' },
  json: { Icon: IconFileTypeXml, tone: 'text-violet-500' },
  xml: { Icon: IconFileTypeXml, tone: 'text-violet-500' },
  yaml: { Icon: IconFileTypeXml, tone: 'text-violet-500' },
  yml: { Icon: IconFileTypeXml, tone: 'text-violet-500' },
  toml: { Icon: IconFileTypeXml, tone: 'text-violet-500' },
  png: { Icon: IconFileTypePng, tone: 'text-sky-500' },
  jpg: { Icon: IconFileTypeJpg, tone: 'text-sky-500' },
  jpeg: { Icon: IconFileTypeJpg, tone: 'text-sky-500' },
  svg: { Icon: IconFileTypeSvg, tone: 'text-sky-500' },
  rs: { Icon: IconFileTypeRs, tone: 'text-violet-500' },
  sql: { Icon: IconFileTypeSql, tone: 'text-violet-500' },
  vue: { Icon: IconFileTypeVue, tone: 'text-violet-500' },
  php: { Icon: IconFileTypePhp, tone: 'text-violet-500' },
  mp3: { Icon: IconFileMusic, tone: 'text-pink-500' },
  wav: { Icon: IconFileMusic, tone: 'text-pink-500' },
  flac: { Icon: IconFileMusic, tone: 'text-pink-500' },
  m4a: { Icon: IconFileMusic, tone: 'text-pink-500' },
  ogg: { Icon: IconFileMusic, tone: 'text-pink-500' }
}

function fileVisual(name: string, mime?: string): { Icon: TablerIcon; tone: string } {
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (Object.hasOwn(FILE_VISUALS, ext)) return FILE_VISUALS[ext]
  if (mime !== undefined) {
    if (mime === 'application/pdf') return FILE_VISUALS.pdf
    if (mime.startsWith('image/')) return FILE_VISUALS.png
    if (mime.startsWith('video/')) return { Icon: IconVideo, tone: 'text-pink-500' }
    if (mime.startsWith('audio/')) return FILE_VISUALS.mp3
    if (mime === 'text/plain') return FILE_VISUALS.txt
    if (mime === 'text/html') return FILE_VISUALS.html
    if (mime === 'text/css') return FILE_VISUALS.css
    if (mime === 'application/json') return FILE_VISUALS.json
    if (mime.includes('word')) return FILE_VISUALS.docx
    if (mime.includes('sheet') || mime.includes('excel')) return FILE_VISUALS.xlsx
    if (mime.includes('presentation') || mime.includes('powerpoint')) return FILE_VISUALS.pptx
    if (mime.includes('zip')) return FILE_VISUALS.zip
  }
  return { Icon: IconFileUnknown, tone: 'text-muted-foreground' }
}

function isImage(item: DraftAttachment): boolean {
  if (item.directory !== undefined) return false
  return item.ref === undefined ? /\.(?:png|jpe?g|gif|webp)$/i.test(item.name) : NATIVE_IMAGE_MIMES.includes(item.ref.mime)
}
function AttachmentCard({ item, onRemove, onRetry, history = false }: {
  item: DraftAttachment; onRemove?: () => void; onRetry?: () => void; history?: boolean
}) {
  const [thumbnail, setThumbnail] = useState<string>()
  const [preview, setPreview] = useState<string>()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string>()
  const ref = item.ref
  const directory = item.directory
  const image = isImage(item)
  const historyFile = history && !image && directory === undefined
  const visual = historyFile ? fileVisual(item.name, ref?.mime) : undefined
  const issue = error ?? item.error
  const canRetry = item.status === 'error' && onRetry !== undefined
  const fileActions = !image && onRemove === undefined && ref !== undefined
  useEffect(() => {
    if (ref === undefined && directory === undefined) return
    const lifetime = { active: true }
    void (async () => {
      try {
        if (directory !== undefined) {
          if (directory.id === undefined || directory.owner === undefined) throw new Error('文件夹引用尚未登记，请重新选择')
          await window.cogent.engineRequest('attachments.directory', { id: directory.id, owner: directory.owner })
          if (lifetime.active) setError(undefined)
          return
        }
        await window.cogent.engineRequest('attachments.resolve', { id: ref!.id })
        if (image) { const value = await window.cogent.attachmentPreview(ref!.id, true); if (lifetime.active) setThumbnail(value) }
      } catch (cause) { if (lifetime.active) setError(`${directory === undefined ? '附件' : '文件夹'}不可用：${unwrapIpcError(cause)}`) }
    })()
    return () => { lifetime.active = false }
  }, [image, ref, directory])
  const openDirectory = (): void => {
    if (directory?.id === undefined || directory.owner === undefined) { setError('文件夹引用尚未登记，请重新选择'); return }
    void window.cogent.openAttachmentDirectory(directory.id, directory.owner).then((issue) => setError(issue === null ? undefined : issue), (cause: unknown) => setError(unwrapIpcError(cause)))
  }
  const action = (name: 'reveal' | 'save'): void => {
    void window.cogent.attachmentAction(ref!.id, name).catch((cause: unknown) => setError(unwrapIpcError(cause)))
  }
  const show = (): void => {
    setOpen(true)
    void window.cogent.attachmentPreview(ref!.id, false).then(setPreview, (cause: unknown) => setError(unwrapIpcError(cause)))
  }
  return <>
    <Attachment size="sm" variant={image ? 'image' : 'file'}
      state={item.status === 'error' || error !== undefined ? 'error' : item.status === 'queued' ? 'idle' : item.status === 'importing' ? 'processing' : 'done'}
      aria-label={image ? `图片 ${item.name}` : undefined}
      className={historyFile ? 'rounded-xl border-0 bg-secondary has-data-[slot=attachment-content]:px-3 has-data-[slot=attachment-media]:px-3 has-data-[slot=attachment-media]:py-1.5 has-[>a,>button]:hover:bg-secondary' : undefined}>
      <AttachmentMedia variant={thumbnail === undefined ? 'icon' : 'image'}
        className={cn(historyFile && 'group-data-[size=sm]/attachment:w-6 bg-transparent', visual?.tone)}>
        {thumbnail !== undefined ? <img src={thumbnail} alt={item.name} /> : directory !== undefined ? <IconFolder /> : image ? <IconPhoto /> : visual !== undefined ? <visual.Icon className={historyFile ? 'size-6' : undefined} /> : ref?.mime.startsWith('video/') ? <IconVideo /> : <IconFile />}
      </AttachmentMedia>
      {!image && <AttachmentContent>
        <AttachmentTitle title={item.name}>{item.name}</AttachmentTitle>
        <AttachmentDescription title={issue}>
          {issue ?? (directory !== undefined ? directory.path : item.status === 'queued' ? '等待导入' : item.status === 'importing' ? `正在导入${item.progress === undefined ? '…' : ` ${formatBytes(item.progress)}`}` : item.status === 'error' ? '导入失败' : formatBytes(item.size))}
        </AttachmentDescription>
      </AttachmentContent>}
      {image && ref !== undefined && item.status === 'ready' && <AttachmentTrigger aria-label={`预览 ${item.name}`} onClick={show} />}
      {directory !== undefined && <AttachmentTrigger aria-label={`打开文件夹 ${item.name}`} title={directory.path} onClick={openDirectory} />}
      {(canRetry || fileActions) && <AttachmentActions variant={image ? 'overlay' : 'default'}
        className={historyFile ? 'absolute inset-y-0 right-0 z-20 items-center gap-0.5 rounded-r-xl bg-gradient-to-l from-secondary via-secondary to-transparent pl-10 pr-2 opacity-0 translate-x-1 transition-[opacity,transform] duration-(--hover-transition-duration) pointer-events-none group-hover/attachment:translate-x-0 group-hover/attachment:opacity-100 group-hover/attachment:pointer-events-auto group-focus-within/attachment:translate-x-0 group-focus-within/attachment:opacity-100 group-focus-within/attachment:pointer-events-auto' : undefined}>
        {canRetry && <Hint tip="重试" side="top"><AttachmentAction size={historyFile ? 'icon-sm' : image ? 'icon-2xs' : undefined} variant={image ? 'secondary' : undefined} aria-label={`重试 ${item.name}`} onClick={onRetry} className={historyFile ? 'text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent' : undefined}><IconRefresh className={historyFile ? 'size-4.5' : undefined} /></AttachmentAction></Hint>}
        {fileActions && <>
          <Hint tip="定位" side="top"><AttachmentAction size={historyFile ? 'icon-sm' : undefined} aria-label={`定位 ${item.name}`} onClick={() => action('reveal')} className={historyFile ? 'text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent' : undefined}><IconFolder className={historyFile ? 'size-4.5' : undefined} /></AttachmentAction></Hint>
          <Hint tip="另存为" side="top"><AttachmentAction size={historyFile ? 'icon-sm' : undefined} aria-label={`另存 ${item.name}`} onClick={() => action('save')} className={historyFile ? 'text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent' : undefined}><IconDownload className={historyFile ? 'size-4.5' : undefined} /></AttachmentAction></Hint>
        </>}
      </AttachmentActions>}
      {onRemove !== undefined && <AttachmentRemove aria-label={`移除 ${item.name}`} onClick={onRemove}><IconX /></AttachmentRemove>}
      {image && (issue !== undefined || item.status === 'error') && <AttachmentStatus state="error" role="alert" title={issue}>不可用</AttachmentStatus>}
      {image && item.status === 'importing' && <AttachmentStatus state="processing" role="status">导入中</AttachmentStatus>}
      {image && item.status === 'queued' && <AttachmentStatus state="processing" role="status">等待中</AttachmentStatus>}
    </Attachment>
    <Dialog open={open} onOpenChange={(value) => { setOpen(value); if (!value) setPreview(undefined) }}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader><DialogTitle>{item.name}</DialogTitle></DialogHeader>
        {error !== undefined ? <p role="alert">{error}</p> : preview !== undefined ? <img className="max-h-[70vh] w-full object-contain" src={preview} alt={item.name} /> : <p>正在读取图片…</p>}
        <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => action('reveal')}>定位原件</Button><Button onClick={() => action('save')}>另存为</Button></div>
      </DialogContent>
    </Dialog>
  </>
}
export function AttachmentCards({ items, onRemove, onRetry, history = false }: {
  items: DraftAttachment[]; history?: boolean
  onRemove?: (key: string) => void; onRetry?: (key: string) => void
}) {
  const card = (item: DraftAttachment) => <AttachmentCard key={item.key} item={item} history={history}
      onRemove={onRemove === undefined ? undefined : () => onRemove(item.key)} onRetry={onRetry === undefined ? undefined : () => onRetry(item.key)} />
  if (!history) return <AttachmentGroup aria-label="附件" layout="composer" className="w-full">{items.map(card)}</AttachmentGroup>
  const images = items.filter(isImage)
  const files = items.filter((item) => !isImage(item))
  return <div data-slot="message-attachments" className="flex max-w-full flex-col items-end gap-2 self-end">
    {images.length > 0 && <AttachmentGroup aria-label="图片附件" layout="wrap" align="end" className="max-w-full">{images.map(card)}</AttachmentGroup>}
    {files.length > 0 && <AttachmentGroup aria-label="文件附件" layout="wrap" align="end" className="max-w-full">{files.map(card)}</AttachmentGroup>}
  </div>
}
