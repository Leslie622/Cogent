/** 文件动作菜单的统一条目：系统应用分组 → 定位 / 另存 / 复制路径。
 *  文件面板工具栏与本轮改动列表共用，条目顺序与 zcode 合同保持一致。 */
import { Copy, Download, FolderOpen } from 'lucide-react'
import type { FileApplicationInfo } from '@shared/file-view-methods'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { FileApplicationChoices } from './open-with/file-application-choices'

export function FileActionMenuItems({
  apps,
  appsLoading,
  canReveal,
  canSave,
  canCopy,
  canCopyRelative,
  onSelectApp,
  onReveal,
  onSave,
  onCopy,
  onCopyRelative
}: {
  apps: readonly FileApplicationInfo[]
  appsLoading: boolean
  canReveal: boolean
  canSave: boolean
  canCopy: boolean
  canCopyRelative: boolean
  onSelectApp: (app: FileApplicationInfo) => void
  onReveal: () => void
  onSave: () => void
  onCopy: () => void
  onCopyRelative: () => void
}) {
  return <>
    <FileApplicationChoices apps={apps} loading={appsLoading} onSelect={onSelectApp} />
    {(apps.length > 0 || appsLoading) && <DropdownMenuSeparator />}
    <DropdownMenuItem disabled={!canReveal} onClick={onReveal}><FolderOpen />在资源管理器中打开</DropdownMenuItem>
    <DropdownMenuItem disabled={!canSave} onClick={onSave}><Download />另存为…</DropdownMenuItem>
    <DropdownMenuItem disabled={!canCopy} onClick={onCopy}><Copy />复制绝对路径</DropdownMenuItem>
    <DropdownMenuItem disabled={!canCopyRelative} onClick={onCopyRelative}><Copy />复制相对路径</DropdownMenuItem>
  </>
}
