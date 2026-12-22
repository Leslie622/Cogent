/** 选区上方的浮动玻璃操作条（对齐 T3 Code 的引用 | 评论胶囊），按视口边界夹紧。 */
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'

export interface SelectionPillAction {
  key: string
  label: string
  icon: ReactNode
  disabled?: boolean
  onClick: () => void
}

export function SelectionActionPill({ anchor, actions, prefix, label = '选区操作', error }: {
  anchor: { x: number; y: number; width: number; height: number } | null
  actions: readonly SelectionPillAction[]
  prefix?: string
  label?: string
  error?: string
}) {
  if (anchor === null || actions.length === 0) return null
  const prefixWidth = prefix === undefined ? 0 : Math.min(180, prefix.length * 8 + 20)
  const estimatedWidth = prefixWidth + actions.length * 76 + 16
  const left = Math.max(8, Math.min(window.innerWidth - estimatedWidth - 8, anchor.x + anchor.width / 2 - estimatedWidth / 2))
  const above = anchor.y - 44
  const top = above >= 8 ? above : Math.min(window.innerHeight - 44, anchor.y + anchor.height + 6)
  return createPortal(
    <div
      role="toolbar"
      aria-label={label}
      data-selection-action-pill
      onPointerDown={event => event.preventDefault()}
      style={{ left, top }}
      className="popover-glass fixed z-40 flex flex-nowrap items-center gap-0.5 rounded-xl bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10"
    >
      {prefix !== undefined && <>
        <span className="max-w-44 truncate px-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums">{prefix}</span>
        <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" />
      </>}
      {actions.map(action => (
        <Button
          key={action.key}
          type="button"
          variant="ghost"
          size="xs"
          disabled={action.disabled}
          onPointerDown={event => event.preventDefault()}
          onClick={action.onClick}
          className="h-7 gap-1.5 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap"
        >
          {action.icon}
          {action.label}
        </Button>
      ))}
      {error !== undefined && <span role="alert" className="px-2 text-xs whitespace-nowrap text-destructive">{error}</span>}
    </div>,
    document.body
  )
}
