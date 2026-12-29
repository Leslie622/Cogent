/** Office 沙箱专用文件加载态：只内联 Word/Excel/PowerPoint 三枚 SVG 为 data URI，
 *  严守 office-preview.html 的 `img-src data: blob:` CSP，同时避免把整套 600+ 文件图标打进独立入口。 */
import wordSvg from 'material-icon-theme/icons/word.svg?raw'
import tableSvg from 'material-icon-theme/icons/table.svg?raw'
import powerpointSvg from 'material-icon-theme/icons/powerpoint.svg?raw'
import { FileLoadingIcon } from '@/components/FileLoadingIcon'

const toSvgDataUri = (svg: string): string => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`

const OFFICE_ICONS = {
  word: { name: 'word', src: toSvgDataUri(wordSvg) },
  table: { name: 'table', src: toSvgDataUri(tableSvg) },
  powerpoint: { name: 'powerpoint', src: toSvgDataUri(powerpointSvg) }
} as const

function officeIconForName(name: string): { name: string; src: string } {
  if (/\.(xlsx|xlsm|xls)$/i.test(name)) return OFFICE_ICONS.table
  if (/\.pptx?$/i.test(name)) return OFFICE_ICONS.powerpoint
  return OFFICE_ICONS.word
}

export function OfficeLoadingState({ name, scopeKey, initialElapsedMs, label = '正在加载文档', className }: {
  name: string
  scopeKey?: string
  initialElapsedMs?: number
  label?: string
  className?: string
}) {
  const icon = officeIconForName(name)
  return (
    <FileLoadingIcon
      lightSrc={icon.src}
      darkSrc={icon.src}
      iconName={icon.name}
      path={name}
      scopeKey={scopeKey}
      initialElapsedMs={initialElapsedMs}
      label={label}
      className={className}
    />
  )
}
