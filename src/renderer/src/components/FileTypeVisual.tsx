/**
 * 文件类型的图形与色调（Tabler 线条族 + OFD 自绘字形）。
 * 与 `components/FileIcon.tsx`（material-icon-theme 多色资源，用于正文链接/文件树）
 * 是两套用途不同的图标：本件面向紧凑面（附件卡、附件预览工具行等），图标只吃
 * `className` 与 `currentColor`，便于随容器字号缩放、随类型着色。
 * 新增类型只加 `FILE_TYPE_VISUALS` 一项；专属字形缺失（如 OFD）在这里补自绘件。
 */
import type { ComponentType } from 'react'
import {
  IconFile, IconFileTypeTxt, IconFileTypePdf, IconFileTypeDocx, IconFileTypeXls, IconFileTypeCsv,
  IconFileTypePpt, IconFileTypeZip, IconFileTypeHtml, IconFileTypeCss, IconFileTypeJs, IconFileTypeTs,
  IconFileTypeTsx, IconFileTypeJsx, IconFileTypeXml, IconFileTypePng, IconFileTypeJpg, IconFileTypeSvg,
  IconFileTypeRs, IconFileTypeSql, IconFileTypeVue, IconFileTypePhp, IconFileMusic, IconVideo
} from '@tabler/icons-react'

/** 图标组件只消费 className（Tabler 组件同样接受），未知类型才能换成自绘件。 */
export type FileTypeIcon = ComponentType<{ className?: string }>
export interface FileTypeVisual { Icon: FileTypeIcon; tone: string }

/** Tabler 没有 OFD 字形（OFD 是国产固定版式文档格式），用同族文件轮廓 +
 *  下半部 OFD 字样补一个；描边粗细与 24px 文件类型图标对齐。 */
export function FileTypeOfdIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M14 3v4a1 1 0 0 0 1 1h4" />
      <path d="M5 12v-7a2 2 0 0 1 2-2h7l5 5v4" />
      <text x="4.3" y="21.2" fill="currentColor" stroke="none" fontSize="7.4" fontWeight="600" letterSpacing="0.1" fontFamily="ui-sans-serif, system-ui, sans-serif">OFD</text>
    </svg>
  )
}

/** 同类型扩展名先命中，mime 只做兜底；未知回退通用文件。 */
export const FILE_TYPE_VISUALS: Record<string, FileTypeVisual> = {
  txt: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  text: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  log: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  md: { Icon: IconFileTypeTxt, tone: 'text-muted-foreground' },
  pdf: { Icon: IconFileTypePdf, tone: 'text-red-500' },
  ofd: { Icon: FileTypeOfdIcon, tone: 'text-rose-500' },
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

export function fileTypeVisual(name: string, mime?: string): FileTypeVisual {
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (Object.hasOwn(FILE_TYPE_VISUALS, ext)) return FILE_TYPE_VISUALS[ext]
  if (mime !== undefined) {
    if (mime === 'application/pdf') return FILE_TYPE_VISUALS.pdf
    if (mime.startsWith('image/')) return FILE_TYPE_VISUALS.png
    if (mime.startsWith('video/')) return { Icon: IconVideo, tone: 'text-pink-500' }
    if (mime.startsWith('audio/')) return FILE_TYPE_VISUALS.mp3
    if (mime === 'text/plain') return FILE_TYPE_VISUALS.txt
    if (mime === 'text/html') return FILE_TYPE_VISUALS.html
    if (mime === 'text/css') return FILE_TYPE_VISUALS.css
    if (mime === 'application/json') return FILE_TYPE_VISUALS.json
    if (mime.includes('word')) return FILE_TYPE_VISUALS.docx
    if (mime.includes('sheet') || mime.includes('excel')) return FILE_TYPE_VISUALS.xlsx
    if (mime.includes('presentation') || mime.includes('powerpoint')) return FILE_TYPE_VISUALS.pptx
    if (mime.includes('zip')) return FILE_TYPE_VISUALS.zip
  }
  return { Icon: IconFile, tone: 'text-muted-foreground' }
}

/** 图标表与 mime 都认不出类型时，用扩展名大写给一个类型标记（如 OFD 之外的
 *  EPUB/RAR 变体）：历史附件卡在大小左侧显示，代替专图标的缺失。 */
export function fileTypeLabel(name: string, mime?: string): string | undefined {
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (ext === '' || Object.hasOwn(FILE_TYPE_VISUALS, ext)) return undefined
  const knownMime = mime !== undefined && (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/') ||
    ['application/pdf', 'text/plain', 'text/html', 'text/css', 'application/json'].includes(mime) ||
    mime.includes('word') || mime.includes('sheet') || mime.includes('excel') || mime.includes('presentation') ||
    mime.includes('powerpoint') || mime.includes('zip'))
  if (knownMime) return undefined
  return /^[a-z0-9]{1,6}$/.test(ext) ? ext.toUpperCase() : undefined
}
