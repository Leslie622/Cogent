/** 「在 {应用} 中打开」分组：直显 3 项，其余收进子菜单，默认应用置顶。
 *  首次查询用同行高骨架；宽度由外层菜单约束，骨架和应用名都不能撑开面板。 */
import { AppWindow } from 'lucide-react'
import type { FileApplicationInfo } from '@shared/file-view-methods'
import { DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from '@/components/ui/dropdown-menu'
import { FileApplicationIcon } from './file-application-icon'

const DIRECT_LIMIT = 3
/** 占位行数取直显上限：真实结果到达时通常也是 3 行左右，高度不会从 1 跳到 3。 */
const PLACEHOLDER_ROWS = DIRECT_LIMIT

export function FileApplicationChoices({ apps, loading, onSelect }: {
  apps: readonly FileApplicationInfo[]
  loading: boolean
  onSelect: (app: FileApplicationInfo) => void
}) {
  if (apps.length === 0) {
    if (!loading) return null
    return <>
      {Array.from({ length: PLACEHOLDER_ROWS }, (_, index) => (
        <DropdownMenuItem key={index} disabled aria-hidden="true" data-slot="menu-skeleton">
          <span className="size-4 shrink-0 animate-pulse rounded-sm bg-muted-foreground/20" />
          <span className="h-3.5 min-w-0 flex-1 animate-pulse rounded-sm bg-muted-foreground/20" style={{ animationDelay: `${index * 120}ms` }} />
        </DropdownMenuItem>
      ))}
    </>
  }
  const ordered = [...apps].sort((left, right) => Number(right.isDefault) - Number(left.isDefault))
  const direct = ordered.slice(0, DIRECT_LIMIT)
  const remaining = ordered.slice(DIRECT_LIMIT)
  return <>
    {direct.map((app) => (
      <DropdownMenuItem key={app.id} onClick={() => onSelect(app)}>
        <FileApplicationIcon applicationId={app.id} iconDataUrl={app.iconDataUrl} />
        <span className="min-w-0 flex-1 truncate" title={app.name}>{app.isDefault ? `在 ${app.name} 中打开` : app.name}</span>
      </DropdownMenuItem>
    ))}
    {remaining.length > 0 && <DropdownMenuSub>
      <DropdownMenuSubTrigger><AppWindow className="size-4" />更多打开方式</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-56">
        {/* 6 行 ×28px + 间距：应用再多也不让主菜单继续变高。 */}
        <div className="flex max-h-[178px] min-h-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-contain" data-file-application-list>
          {remaining.map((app) => (
            <DropdownMenuItem key={app.id} className="h-7 min-h-7 shrink-0 py-0" onClick={() => onSelect(app)}>
              <FileApplicationIcon applicationId={app.id} iconDataUrl={app.iconDataUrl} />
              <span className="min-w-0 flex-1 truncate" title={app.name}>{app.name}</span>
              {app.isDefault && <span className="shrink-0 text-xs text-muted-foreground">默认</span>}
            </DropdownMenuItem>
          ))}
        </div>
      </DropdownMenuSubContent>
    </DropdownMenuSub>}
  </>
}

