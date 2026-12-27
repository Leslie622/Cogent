/** 原始Office字节只在本tab中解码；格式组件随启动加载，取消/回收不允许迟到解析覆盖另一文件。 */
import { useEffect, useState } from 'react'
import Docx from './DocxPreview'
import { XlsxFrame as Xlsx } from './OfficeFrame'
import Pptx from './PptxPreview'
import type { VisualPreviewProps } from '../types'
import { readOfficeResponse, validateOfficeArchiveInWorker } from './office-archive-client'
import { OfficeLoadingState } from './OfficeLoadingState'
export { validateOfficeArchive } from './office-archive-profile'

export default function OfficePreview({ url, ...props }: Omit<VisualPreviewProps, 'buffer'> & { url: string }) {
  const [loaded, setLoaded] = useState<{ url: string; name: string; buffer: ArrayBuffer } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setError(null); setLoaded(null)
    void (async () => {
      const response = await fetch(url, { signal: controller.signal })
      const buffer = await readOfficeResponse(response, controller.signal)
      controller.signal.throwIfAborted()
      const validated = await validateOfficeArchiveInWorker(buffer, props.name, controller.signal)
      controller.signal.throwIfAborted()
      setLoaded({ url, name: props.name, buffer: validated })
    })().catch((cause: unknown) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => controller.abort()
  }, [url, props.name])
  if (error !== null) return <p role="alert" className="p-3 text-sm text-destructive">{error}</p>
  if (loaded?.url !== url || loaded.name !== props.name) return <OfficeLoadingState name={props.name} scopeKey={props.tabId} label="正在读取文档" className="h-full" />
  const Viewer = /\.(xlsx|xlsm|xls)$/i.test(props.name) ? Xlsx : /\.pptx$/i.test(props.name) ? Pptx : Docx
  return <Viewer {...props} buffer={loaded.buffer} />
}
