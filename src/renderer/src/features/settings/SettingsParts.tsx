/**
 * 设置页通用件（件 7 定风格，所有设置分区共用）：
 *   SettingsPage         —— 详情页骨架（限宽单列 + 大标题 + 描述/工具行）
 *   SettingsHeader       —— 页头块（标题/描述/工具行），全分区一致
 *   SettingsGroup        —— 组标题 + 无描边白底分组块（行间不画线，靠留白分组）
 *   SettingsRow          —— 左标题+描述、右控件的横行（可选 searchId 接入搜索定位）
 *   SettingsLocateTarget —— 供非标准行（如主题色、存储统计块）共用的定位与高亮容器
 *   SettingsLoading      —— 列表首载占位：spinner + 文案，在内容区垂直水平居中
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { IconLoader2 } from '@tabler/icons-react'
import { cn } from 'cn'
import { SettingsActions } from '@/components/ui/settings-action'
import { useSettingsStore } from '@/stores/settings'
import type { SettingItemId } from './search/catalog'

const HIGHLIGHT_DURATION_MS = 2600

export function useSettingsLocate(searchId?: SettingItemId) {
  const ref = useRef<HTMLDivElement>(null)
  const locateRequest = useSettingsStore((s) => s.locateRequest)
  const consumeLocate = useSettingsStore((s) => s.consumeLocate)
  const clearLocate = useSettingsStore((s) => s.clearLocate)

  const isTarget = searchId !== undefined && locateRequest?.itemId === searchId
  const token = isTarget ? locateRequest.token : null
  const consumed = isTarget ? locateRequest.consumed : false

  useEffect(() => {
    if (!isTarget || token === null || consumed) return
    const el = ref.current
    if (el === null) return

    el.scrollIntoView({ block: 'center' })
    el.focus({ preventScroll: true })
    consumeLocate(token)
  }, [isTarget, token, consumed, consumeLocate])

  // 定位后保持清晰提示数秒再自动淡出，避免长期停留在当前页时残留底色
  useEffect(() => {
    if (!isTarget || token === null) return
    const timer = window.setTimeout(() => {
      clearLocate(token)
    }, HIGHLIGHT_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [isTarget, token, clearLocate])

  return { ref, highlighted: isTarget }
}

export function SettingsLocateTarget({
  searchId,
  className,
  children,
}: {
  searchId: SettingItemId
  className?: string
  children: ReactNode
}) {
  const { ref, highlighted } = useSettingsLocate(searchId)
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-search-id={searchId}
      data-search-highlighted={highlighted ? 'true' : undefined}
      className={cn(
        'rounded-md outline-none transition-colors duration-500',
        highlighted && 'bg-chrome-accent/[0.08] dark:bg-chrome-accent/[0.14]',
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * 设置详情页骨架：所有分区共用（不各自拼头部）。单列限宽容器 + 大标题
 * + 可选描述行 + 可选工具行。
 */
export function SettingsPage({
  title,
  desc,
  toolbar,
  children
}: {
  title: string
  desc?: ReactNode
  toolbar?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="@container/settings mx-auto w-full max-w-3xl px-10 py-8">
      <SettingsHeader title={title} desc={desc} toolbar={toolbar} />
      {children}
    </div>
  )
}

/** 页头块（标题/描述/工具行）单独成件 */
export function SettingsHeader({
  title,
  desc,
  toolbar
}: {
  title: string
  desc?: ReactNode
  toolbar?: ReactNode
}) {
  return (
    <>
      <h2 className="text-2xl font-semibold">{title}</h2>
      {desc !== undefined && (
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{desc}</p>
      )}
      {toolbar !== undefined && <div className="mt-6 flex items-center gap-2">{toolbar}</div>}
    </>
  )
}

/** 设置分组：标题 + 可选标题行右侧动作区 + 卡片容器 */
export function SettingsGroup({
  label,
  actions,
  variant = 'card',
  empty = false,
  dense = false,
  count,
  children
}: {
  label?: string
  /** 标题行右侧动作（整组级按钮，如刷新/新建） */
  actions?: ReactNode
  variant?: 'card' | 'plain' | 'muted'
  empty?: boolean
  /** 紧凑分组：承接上一组的行，标题上下空白各 26px 对称（默认 mt-8 会让标题上方比下方多 20px） */
  dense?: boolean
  /** 标题右侧的数量标签 */
  count?: number
  children: ReactNode
}) {
  return (
    <section aria-label={count !== undefined ? `${label} ${count}` : label} className={dense ? 'mt-2' : 'mt-8'}>
      {(label !== undefined || actions !== undefined) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {label !== undefined && <h3 className="text-sm font-medium text-muted-foreground">{label}</h3>}
            {count !== undefined && <span aria-label={`${count} 项`} className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">{count}</span>}
          </div>
          {actions !== undefined && <SettingsActions>{actions}</SettingsActions>}
        </div>
      )}
      <div className={cn(dense ? 'mt-2' : 'mt-3', 'flex flex-col overflow-hidden rounded-lg',
        variant === 'card' && 'rounded-xl bg-card p-1 shadow-xs', variant === 'muted' && 'bg-accent-foreground/[0.03]', empty && 'border border-dashed border-border')}>
        {children}
      </div>
    </section>
  )
}

/** 首载占位：不用描边卡片，spinner 与文案在内容区居中（min-h 对齐空态高度） */
export function SettingsLoading({ label = '加载中…' }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="flex min-h-48 flex-col items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
      <IconLoader2 className="size-5 animate-spin text-muted-foreground/70 motion-reduce:animate-none" aria-hidden />
      <span>{label}</span>
    </div>
  )
}

/** 设置行：左 = 正文阶标题 + 小字阶描述，右 = 控件；可选 searchId 接入定位与高亮 */
export function SettingsRow({
  searchId,
  title,
  desc,
  children,
}: {
  searchId?: SettingItemId
  title: ReactNode
  desc?: ReactNode
  children: ReactNode
}) {
  const { ref, highlighted } = useSettingsLocate(searchId)
  return (
    <div
      ref={ref}
      tabIndex={searchId !== undefined ? -1 : undefined}
      data-search-id={searchId}
      data-search-highlighted={highlighted ? 'true' : undefined}
      className={cn(
        'flex flex-col items-stretch gap-3 rounded-md px-3 py-2.5 outline-none transition-colors duration-500 @min-[36rem]/settings:flex-row @min-[36rem]/settings:items-center @min-[36rem]/settings:gap-6',
        highlighted && 'bg-chrome-accent/[0.08] dark:bg-chrome-accent/[0.14]',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        {desc && (
          <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{desc}</div>
        )}
      </div>
      <div className="min-w-0 max-w-full shrink-0">{children}</div>
    </div>
  )
}
