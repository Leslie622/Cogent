/** 主渲染层统一文件加载态：按文件名/路径解析 Material Icon Theme 图标，以纯图标扫光垂直居中呈现。 */
import { getFileIcon } from '@/lib/file-icons'
import { FileLoadingIcon } from '@/components/FileLoadingIcon'

export function FileLoadingState({ path = '', scopeKey, label = '正在加载文件', className }: {
  path?: string
  scopeKey?: string
  label?: string
  className?: string
}) {
  const icon = getFileIcon(path)
  return (
    <FileLoadingIcon
      lightSrc={icon.lightSrc}
      darkSrc={icon.src}
      iconName={icon.name}
      path={path}
      scopeKey={scopeKey}
      label={label}
      className={className}
    />
  )
}
