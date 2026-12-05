/** 弹窗装配失败仍保留原生 Dialog 的关闭与焦点交还，避免影响底层对话。 */
import type { ReactNode } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { RenderErrorBoundary, RenderErrorFallback } from './RenderErrorBoundary'

export function DialogErrorBoundary({ label, open, onClose, children }: { label: string; open: boolean; onClose: () => void; children: ReactNode }) {
  return <RenderErrorBoundary label={label} resetKey={open} fallback={(recovery) => open ? <Dialog open onOpenChange={(next) => { if (!next) onClose() }}>
    <DialogContent>
      <DialogTitle>{label}</DialogTitle>
      <DialogDescription>此区域显示失败，可按下方提示恢复，或关闭后继续操作。</DialogDescription>
      <RenderErrorFallback label={label} recovery={recovery} />
    </DialogContent>
  </Dialog> : null}>{children}</RenderErrorBoundary>
}
