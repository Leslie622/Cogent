/** 仅在可「回到上一页」时展示轻量提示条；常规操作不挡网页、不设防重核对锁。 */
import { Button } from '@/components/ui/button'
import { returnToPrevious, useBrowserControl } from '@/stores/browser-control'
import { useWorkspaceStore } from '@/stores/workspace'

export function BrowserControlBar({ lease }: { lease?: string }) {
  const { previous } = useBrowserControl()
  const back = useWorkspaceStore(s => previous && Object.hasOwn(s.scopes, s.activeScopeId) && s.scopes[s.activeScopeId].tabs.find(t => t.id === previous.tabId))
  if (!back || lease === previous?.lease) return null
  return <div data-browser-control className="flex h-8 shrink-0 items-center gap-1 border-b bg-muted/50 px-2 text-xs">
    <span className="min-w-0 flex-1 truncate" />
    <Button size="xs" variant="ghost" onClick={returnToPrevious}>回到上一页</Button>
  </div>
}
