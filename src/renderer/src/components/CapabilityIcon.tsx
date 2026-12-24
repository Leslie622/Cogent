/** 设置页的插件、MCP、技能与新标签页入口共用的彩色图标；原创 SVG 随包离线加载，深色主题保留原色。
 *  `browser-mark`、`browser-globe` 是同一浏览器的透明底标记，不带圆角浅底，尺寸由调用方的 className 决定。 */
import { IconBook2, IconPlugConnected, IconPuzzle } from '@tabler/icons-react'
import { cn } from 'cn'
import type { CapabilityIconKind } from '@/lib/capability-presentation'

const assets = import.meta.glob<string>('../../../../resources/design-assets/capability-icons/*.{svg,png}', {
  eager: true, import: 'default', query: '?url&no-inline'
})
const PNG_ALIASES: Partial<Record<CapabilityIconKind, string>> = {
  'im3-guide': 'im3-logo.png',
  'im3-mark': 'im3-logo.png'
}
const fallback = {
  plugin: { Icon: IconPuzzle, style: 'bg-violet-500/10 text-violet-600 dark:text-violet-400' },
  mcp: { Icon: IconPlugConnected, style: 'bg-sky-500/10 text-sky-600 dark:text-sky-400' },
  skill: { Icon: IconBook2, style: 'bg-teal-500/10 text-teal-600 dark:text-teal-400' }
}

export function CapabilityIcon({ kind, className }: { kind: CapabilityIconKind; className?: string }) {
  if (kind === 'plugin' || kind === 'mcp' || kind === 'skill') {
    const { Icon, style } = fallback[kind]
    return <span aria-hidden="true" data-capability-icon={kind} className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl', style, className)}><Icon className="size-5" stroke={1.75} /></span>
  }
  const file = PNG_ALIASES[kind] ?? `${kind}.svg`
  return <img aria-hidden="true" data-capability-icon={kind} src={assets[`../../../../resources/design-assets/capability-icons/${file}`]} alt="" draggable={false} className={cn('size-10 shrink-0 select-none object-contain', className)} />
}
