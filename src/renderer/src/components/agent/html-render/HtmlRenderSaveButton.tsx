/**
 * 另存成品（对话内 HTML 可视化）：宿主工具栏的受信操作，页面没有触发保存的通道。
 * 走原生保存对话框选目标，由 Main 按冻结页面的原字节写出——不改用户源文件，也不保存页面此刻的运行状态。
 */
import { Download } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { showErrorToast } from '@/components/ui/sonner'
import { htmlRenderBridge } from '@/lib/html-render/client'
import { humanizeError } from '@/lib/ipc'

export function HtmlRenderSaveButton({ leaseId }: { leaseId: string }) {
  const save = async (): Promise<void> => {
    try {
      const result = await htmlRenderBridge()?.exportHtml({ leaseId })
      if (result !== undefined && !result.canceled) toast.success('已另存 HTML', { description: result.path })
    } catch (error) {
      showErrorToast(humanizeError(error), '另存失败')
    }
  }
  return (
    <Hint tip="另存为 HTML">
      <Button variant="ghost" size="icon-xs" aria-label="另存为 HTML" onClick={() => { void save() }}>
        <Download />
      </Button>
    </Hint>
  )
}
