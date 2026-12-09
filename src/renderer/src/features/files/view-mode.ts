/** 文件「渲染/源码」模式与正文共用同一阅读槽；工具行切换与查看器读同一份保存值。 */
import type { FileKind } from '@shared/files'
import { useFilePreviewStore } from '@/stores/file-preview'

export type FileViewMode = 'render' | 'source'
export type DocxViewMode = 'pdf' | 'web'

/** 原文既能渲染又能按源码读的格式：Markdown 正文与 SVG 图像。
 *  纯文本只有源码页，图片/PDF/Office 没有源码页 —— 两类都不给切换钮。 */
export function hasViewMode(file: { kind: FileKind; name: string }, text: string | null): boolean {
  return text !== null && (file.kind === 'markdown' || /\.svg$/i.test(file.name))
}

export function isDocxFile(file: { kind: FileKind; name: string }): boolean {
  return file.kind === 'office' && /\.docx$/i.test(file.name)
}

/** 有定位的引用默认先看源码，与打开正文时的定位意图一致。 */
export function readViewMode(saved: string | undefined, located: boolean): FileViewMode {
  return saved === 'render' || saved === 'source' ? saved : located ? 'source' : 'render'
}

export function writeViewMode(tabId: string, mode: FileViewMode): void {
  useFilePreviewStore.getState().setView(tabId, { markdownMode: mode })
}

export function readDocxViewMode(saved: string | undefined): DocxViewMode {
  return saved === 'web' ? 'web' : 'pdf'
}

export function writeDocxViewMode(tabId: string, mode: DocxViewMode): void {
  useFilePreviewStore.getState().setView(tabId, { docxMode: mode })
}
