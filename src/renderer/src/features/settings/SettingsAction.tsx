/** 设置页行内动作：统一高度、字阶、图标占位与悬停；新建、保存等主操作由 Button 自身表达。 */
import type { ComponentProps } from 'react'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'

export function SettingsAction({ icon = false, destructive = false, className, ...props }: Omit<ComponentProps<typeof Button>, 'variant' | 'size'> & { icon?: boolean; destructive?: boolean }) {
  return (
    <Button
      variant="settings-ghost"
      size={icon ? 'icon' : 'default'}
      className={cn(
        destructive && 'hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive dark:hover:bg-destructive/20 dark:focus-visible:bg-destructive/20',
        className
      )}
      {...props}
    />
  )
}

export function SettingsActions({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="settings-actions" className={cn('flex max-w-full shrink-0 flex-wrap items-center gap-2', className)} {...props} />
}
