/** 快捷键键帽：键帽标签统一由共享快捷键登记表与平台探测生成。 */
import { Fragment } from 'react'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { cn } from 'cn'
import { effectiveShortcutCombos, type ShortcutId } from '@shared/shortcuts'
import { useEngineStore } from '@/stores/engine'
import { comboLabels } from '@/lib/shortcut-display'

export function KeyCombo({
  keys,
  className,
}: {
  keys: readonly string[]
  className?: string
}) {
  return (
    <KbdGroup className={cn(className)}>
      {keys.map((key, index) => (
        <Fragment key={`${key}-${index}`}>
          {index > 0 && <span className="text-xs text-muted-foreground">+</span>}
          <Kbd>{key}</Kbd>
        </Fragment>
      ))}
    </KbdGroup>
  )
}

export function ShortcutKeys({ shortcut, className }: { shortcut: ShortcutId; className?: string }) {
  const overrides = useEngineStore((state) => state.shortcutOverrides)
  const labels = comboLabels(effectiveShortcutCombos(shortcut, overrides)[0])
  return <KeyCombo keys={labels} className={className} />
}
