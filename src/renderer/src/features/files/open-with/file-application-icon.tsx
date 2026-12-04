/** 系统应用图标：缺图或加载失败都显示统一的通用图标，不留空白、不借用其他应用图标。 */
import { useState } from 'react'
import { AppWindow } from 'lucide-react'
import { cn } from 'cn'

export function FileApplicationIcon({ applicationId, iconDataUrl, className }: {
  applicationId: string
  iconDataUrl?: string
  className?: string
}) {
  const source = iconDataUrl?.trim()
  const key = `${applicationId}\u0000${source ?? ''}`
  const [failed, setFailed] = useState<string | null>(null)
  const classes = cn('size-4 shrink-0', className)
  // 菜单行会随文件切换复用：失败按「应用 + 来源」记，不能把上一个应用的失败带给新应用。
  return source !== undefined && source !== '' && failed !== key
    ? <img
        key={key}
        alt=""
        aria-hidden="true"
        className={cn(classes, 'object-contain')}
        data-slot="file-application-icon"
        onError={() => setFailed(key)}
        src={source}
      />
    : <AppWindow aria-hidden="true" className={cn(classes, 'text-muted-foreground')} data-slot="file-application-icon-fallback" />
}
