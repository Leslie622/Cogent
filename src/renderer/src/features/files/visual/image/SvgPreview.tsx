/** SVG在img隔离文档里呈现；源码沿用文本坐标，保存仍由宿主取原始字节。切页钮在文件工具行。 */
import { useEffect, useState } from 'react'
import type { FileLocation } from '@shared/files'
import { useFilePreviewStore, type FileViewState } from '@/stores/file-preview'
import ImagePreview from './ImagePreview'
import TextPreview from '../../TextPreview'
import { readViewMode } from '../../view-mode'
import { FileLoadingState } from '@/components/FileLoadingState'

export default function SvgPreview({ text, name, tabId, active, location, onSave }: {
  text: string; name: string; tabId: string; active: boolean; location?: FileLocation
  onSave: () => Promise<{ canceled: boolean }>
}) {
  const saved = useFilePreviewStore<FileViewState | undefined>(state => state.views[tabId])
  const mode = readViewMode(saved?.markdownMode, location !== undefined)
  const [image, setImage] = useState<{ text: string; url: string } | null>(null)
  useEffect(() => {
    // 文本读取已完成编码解码；图像Blob声明UTF-8，避免旧XML声明把Unicode重新当其他编码。
    const source = text.replace(/^\uFEFF?\s*<\?xml[^?]*\?>/i, '')
    const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml;charset=utf-8' }))
    setImage({ text, url })
    return () => URL.revokeObjectURL(url)
  }, [text])
  // 两页都保活（隐藏不卸载），图像缩放/源码选区在模式往返间不丢。
  return <div className="flex h-full min-h-0 flex-col" data-svg-preview data-svg-mode={mode}>
    <div hidden={mode !== 'render'} className="min-h-0 flex-1">
      {image?.text === text
        ? <ImagePreview url={image.url} name={name} tabId={tabId} active={active && mode === 'render'} onSave={onSave} scrollMode="render" />
        : <FileLoadingState path={name} scopeKey={tabId} label="正在解码图片" className="h-full" />}
    </div>
    <div hidden={mode !== 'source'} className="min-h-0 flex-1">
      <TextPreview text={text} name={name} location={location} tabId={tabId} active={active && mode === 'source'} />
    </div>
  </div>
}
