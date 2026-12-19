/** 输入时展示实际会附带的标签摘要。 */
import { useState } from 'react'
import { IconLayoutSidebarRight } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { observeWorkspace, setWorkspaceSharing, useWorkspaceSharing, workspaceSharing } from '@/lib/workspace-context/status'
import { useWorkspaceStore } from '@/stores/workspace'

function WorkspaceSharingPreview({ scopeId, preferred }: { scopeId: string; preferred: readonly string[] }) {
  useWorkspaceStore(state => state.scopes[scopeId])
  useWorkspaceStore(state => state.activeScopeId)
  useWorkspaceStore(state => state.autoCollapsed)
  const state = observeWorkspace(scopeId, { mode: 'summary', preferred })
  if (state.status === 'disabled') return <p className="text-muted-foreground">发送时不附带标签摘要，助手也无法查询当前状态。</p>
  if (state.status === 'empty') return <p className="text-muted-foreground">当前没有可共享的标签。</p>
  if (state.status !== 'ok') return <p className="text-muted-foreground">暂时无法获取工作区状态。</p>
  return <>
    <p className="text-muted-foreground">{state.total} 个可共享标签{state.visibleTabId === null && '，当前没有显示的共享标签'}</p>
    <ul className="space-y-1">
      {state.tabs.map(tab => <li key={tab.id} className="flex min-w-0 gap-2">
        <span className="truncate" title={tab.title}>{tab.title}</span>
        {tab.id === state.visibleTabId && <span className="shrink-0 text-muted-foreground">可见</span>}
      </li>)}
    </ul>
    {state.omitted > 0 && <p className="text-muted-foreground">另有 {state.omitted} 个标签可按需查询</p>}
  </>
}

export function WorkspaceSharingMenu({ scopeId, preferred }: { scopeId: string; preferred: readonly string[] }) {
  const [open, setOpen] = useState(false)
  const enabled = useWorkspaceSharing(state => state.preferences.get(scopeId) ?? workspaceSharing(scopeId))
  if (window.cogent.workspaceContext === undefined) return null
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<Button size="icon-sm" variant="ghost" aria-label="工作区共享" data-hover-slide />}>
      <IconLayoutSidebarRight className="size-4" />
    </PopoverTrigger>
    <PopoverContent side="top" align="start" aria-label="工作区共享">
      <label className="flex cursor-pointer items-center justify-between gap-2">
        共享当前聊天的工作区
        <input type="checkbox" className="accent-primary" checked={enabled}
          onChange={event => setWorkspaceSharing(scopeId, event.target.checked)} />
      </label>
      {open && <WorkspaceSharingPreview scopeId={scopeId} preferred={preferred} />}
    </PopoverContent>
  </Popover>
}
