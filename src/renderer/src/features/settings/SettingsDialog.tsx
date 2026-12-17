/**
 * 设置弹窗：把设置页（左栏分区导航 + 右侧内容）装进壳层模态 Dialog，盖在首页之上。
 * `view === 'settings'` 的语义不变（入口与 app-sidebar 激活态照旧），关闭由外壳切回 home；
 * 底层对话与工作区保持可见、保活，不再因切路由整体隐藏。
 * 弹窗按「左栏 240 + 内容列 max-w-3xl」定宽（宽度 min(100%-2rem, 64rem)，左右始终留 1rem 边距），与原页面侧栏 240px 时同一套列位；
 * 窗口 <880px 时不显示左栏，内容区顶部提供同源搜索与返回入口（SettingsMain 的 sidebarCollapsed 分支）。
 * 关闭即卸载弹窗内容：分区保活（Activity）只在一次打开期间有效，重开回到当前分区顶部。
 * 嵌套弹窗（模型编辑、MCP 服务器、字体、取色浮层）仍 portal 到 body，由 Base UI 的嵌套
 * Dialog 栈保证 Escape 只关最上层。布局见 docs/UI布局.md「设置页与通用组件」。
 */
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { usePresentation } from '@/hooks/use-presentation'
import { useWindowMediaQuery } from '@/hooks/use-window-media-query'
import { SettingsSidebar } from './SettingsSidebar'
import { SettingsMain } from './SettingsMain'

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  // 弹窗宽 = 窗口 − 2rem，窗口断点即弹窗断点：弹窗已占去边距与 240px 左栏，
  // 窗口不足 880px 时内容列会窄于 480px，此时左栏让位给内容列
  const navHidden = useWindowMediaQuery('(max-width: 879px)')
  const hosted = usePresentation().mode !== 'standalone'
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        data-hosted-settings={hosted || undefined}
        scrollFade={false}
        className="h-[min(42rem,calc(100%-2rem))] w-[calc(100%-2rem)] gap-0 overflow-hidden p-0 sm:max-w-5xl"
      >
        <DialogTitle className="sr-only">设置</DialogTitle>
        <DialogDescription className="sr-only">
          调整常规、外观、模型、连接等偏好，关闭后回到对话。
        </DialogDescription>
        <div className="flex h-full min-h-0 w-full">
          {!navHidden && (
            <div className="flex w-60 shrink-0 flex-col border-r border-border bg-muted/50">
              <SettingsSidebar />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <SettingsMain sidebarCollapsed={navHidden} />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
