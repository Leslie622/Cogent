/** 破坏性设置操作的统一确认；请求只属于当前挂载的设置作用域。 */
import { useState } from 'react'
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from './ui/alert-dialog'

interface DeleteRequest { title: string; description: string; run: () => void }
export function useDeleteConfirmation() {
  const [request, setRequest] = useState<DeleteRequest | null>(null)
  return {
    ask: setRequest,
    dialog: <AlertDialog open={request !== null} onOpenChange={open => { if (!open) setRequest(null) }}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>{request?.title}</AlertDialogTitle><AlertDialogDescription>{request?.description}</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => { const action = request; setRequest(null); action?.run() }}>确认删除</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  }
}
