/**
 * 对话回退确认框（docs/计划/对话回溯与从历史重新开始.md §4.1）：
 * 确认即提交（T3 形态）。Phase 1 只回退对话与输入区回填，不还原工作区文件；
 * 「同时还原文件」待变化账本反向回放单独放行，不在本框里出现。
 */
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'

export function RewindDialog({
  discardedTurns,
  onCancel,
  onConfirm
}: {
  /** 被丢弃的可见用户回合数（含目标消息这一回合），仅用于说明 */
  discardedTurns: number
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel() }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>从这里重新开始？</AlertDialogTitle>
          <AlertDialogDescription>
            这条消息及其后的 {discardedTurns} 个回合会从对话中消失；你的提示词和附件会回到输入框。
            已生成或修改的文件不会自动撤销。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <Button onClick={onConfirm}>回退并保留文件改动</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
