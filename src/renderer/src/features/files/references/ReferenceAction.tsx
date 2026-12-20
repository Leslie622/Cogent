/** 文件选择操作的共用入口，保留鼠标按下前的原生选区。 */
import { IconQuote } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'

export function FileReferenceAction({ enabled, disabled, busy, error, label = '引用到对话', add }: {
  enabled: boolean
  disabled?: boolean
  busy: boolean
  error?: string
  label?: string
  add: () => void
}) {
  if (!enabled) return null
  return <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-1" data-file-reference-action>
    <Button type="button" variant="outline" size="xs" disabled={busy || disabled}
      onPointerDown={event => event.preventDefault()} onClick={add}><IconQuote />{busy ? '正在准备引用…' : label}</Button>
    {error !== undefined && <span role="alert" className="text-xs text-destructive">{error}</span>}
  </div>
}
