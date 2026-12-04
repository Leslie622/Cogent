/** 透明画布、半透明外壳与合成层文字共同复现 Acrylic 下的整窗遮罩；不连接真实用户数据。 */
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from '@/components/ui/alert-dialog'
import '@/globals.css'

type Mode = { kind: 'closed' | 'dialog' | 'alert'; nested: boolean }
declare global {
  interface Window { dialogBackdropHarness: { setMode: (mode: Mode) => void } }
}

function Harness() {
  const [mode, setMode] = useState<Mode>({ kind: 'closed', nested: false })
  window.dialogBackdropHarness = { setMode }
  return <div className="shell-panes h-dvh" style={{ background: 'linear-gradient(135deg, rgb(200 230 218 / .7), rgb(235 230 250 / .7))' }}>
    <div style={{ contain: 'layout paint', width: 280 }}>
      <div className="transform-gpu px-6 pt-16 text-base leading-10">
        {['Cogent', '新聊天', '项目', '初始化项目', '身份询问与介绍', '问候交流', '能力咨询介绍', '生成演示页面'].map(text => <p key={text}>{text}</p>)}
      </div>
    </div>
    <Dialog open={mode.kind === 'dialog'}>
      <DialogContent><DialogTitle>设置</DialogTitle>弹窗正文保持清晰
        <Dialog open={mode.nested}><DialogContent><DialogTitle>嵌套设置</DialogTitle>二级弹窗</DialogContent></Dialog>
      </DialogContent>
    </Dialog>
    <AlertDialog open={mode.kind === 'alert'}>
      <AlertDialogContent><AlertDialogTitle>确认操作</AlertDialogTitle>确认正文保持清晰</AlertDialogContent>
    </AlertDialog>
  </div>
}
createRoot(document.getElementById('root')!).render(<Harness />)
