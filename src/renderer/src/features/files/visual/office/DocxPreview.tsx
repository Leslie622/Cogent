/**
 * DOCX 双模预览入口：
 * - 默认「保真分页」：经由 Host 受控 lease 将当前版本 DOCX 通过 LibreOffice 转为同源 PDF 并交由 PdfPreview 呈现；
 * - 可切换/自动回退「网页流式」：不可信字节只在无同源权限的 opaque OfficeFrame + DocxSurface 沙箱执行。
 */
import { useEffect, useState } from 'react'
import { indexed } from '../../../../../../shared/indexed'
import { Spinner } from '@/components/ui/spinner'
import { useFilePreviewStore } from '@/stores/file-preview'
import PdfPreview from '../../PdfPreview'
import { readDocxViewMode } from '../../view-mode'
import { OfficeFrame } from './OfficeFrame'
import type { VisualPreviewProps } from '../types'

interface PdfRenderState {
  key: string
  url: string | null
  fallbackReason: string | null
}

function base64ToPdfUrl(base64: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
}

export default function DocxPreview(props: VisualPreviewProps) {
  const isDocx = /\.docx$/i.test(props.name)
  const savedMode = useFilePreviewStore((state) => indexed(state.views, props.tabId)?.docxMode)
  const mode = readDocxViewMode(savedMode)
  const requestKey = isDocx && props.leaseId !== undefined && props.version !== undefined ? `${props.leaseId}:${props.version}` : null
  const cogentApi = typeof window === 'undefined' ? undefined : (window as unknown as { cogent?: { fileViewsRequest?: Window['cogent']['fileViewsRequest'] } }).cogent
  const requestFn = cogentApi?.fileViewsRequest
  const wantPdf = mode === 'pdf' && requestKey !== null && requestFn !== undefined
  const [pdf, setPdf] = useState<PdfRenderState>({ key: '', url: null, fallbackReason: null })

  useEffect(() => {
    if (mode !== 'pdf' || !props.active || requestKey === null || props.leaseId === undefined || props.version === undefined || requestFn === undefined) return
    if (pdf.key === requestKey && (pdf.url !== null || pdf.fallbackReason !== null)) return
    let canceled = false
    let createdUrl: string | null = null
    const operationId = crypto.randomUUID()
    void requestFn('fileViews.renderOfficePdf', {
      leaseId: props.leaseId,
      version: props.version,
      operationId
    }).then(
      (result) => {
        if (canceled) return
        if (result.ok) {
          createdUrl = base64ToPdfUrl(result.base64)
          setPdf({ key: requestKey, url: createdUrl, fallbackReason: null })
        } else {
          setPdf({ key: requestKey, url: null, fallbackReason: result.reason })
        }
      },
      (cause: unknown) => {
        if (canceled) return
        setPdf({ key: requestKey, url: null, fallbackReason: cause instanceof Error ? cause.message : String(cause) })
      }
    )
    return () => {
      canceled = true
      if (createdUrl === null) {
        void requestFn('fileViews.cancel', { operationId }).catch(() => {})
      }
    }
  }, [mode, props.active, requestKey, props.leaseId, props.version, requestFn, pdf.key, pdf.url, pdf.fallbackReason])

  useEffect(() => {
    const url = pdf.url
    if (url === null) return
    return () => { URL.revokeObjectURL(url) }
  }, [pdf.url])

  if (!wantPdf) return <OfficeFrame {...props} kind="docx" />

  const current = pdf.key === requestKey ? pdf : null
  if (current?.url != null) {
    return <PdfPreview url={current.url} tabId={props.tabId} active={props.active} derived />
  }
  if (current?.fallbackReason != null) {
    return <div className="flex h-full min-h-0 flex-col">
      <p role="status" className="shrink-0 border-b bg-muted/40 px-3 py-1 text-xs text-muted-foreground">已自动切换至网页流式预览（{current.fallbackReason}）</p>
      <div className="min-h-0 flex-1"><OfficeFrame {...props} kind="docx" /></div>
    </div>
  }
  return <div role="status" aria-busy="true" className="flex h-full min-h-0 flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
    <Spinner aria-label="正在生成保真分页预览" className="size-5" />
    正在生成保真分页预览…
  </div>
}
