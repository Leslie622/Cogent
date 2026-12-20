/** 浮窗展开区内的已选项目清单：可切换配图/样式/附近文字、排序与移除。 */
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { SelectedWebReference } from './draft'

interface Props {
  items: SelectedWebReference[]
  update: (items: SelectedWebReference[]) => void
}

export function SelectionList({ items, update }: Props) {
  const edit = (id: string, change: Partial<SelectedWebReference>) =>
    update(items.map(item => item.id === id ? { ...item, ...change } : item))
  const move = (index: number, direction: -1 | 1) => {
    const next = [...items], other = index + direction
    if (other < 0 || other >= items.length) return
    ;[next[index], next[other]] = [next[other], next[index]]
    update(next)
  }
  return <ol className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
    {items.map((item, index) => {
      const { preview } = item
      const region = preview.source.target.kind === 'region'
      return <li key={item.id} className="space-y-1.5 rounded-lg border bg-muted/35 p-2 text-xs">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium" title={preview.source.anchor}>{index + 1}. {preview.source.anchor}</span>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="前移" disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp className="size-3" /></Button>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="后移" disabled={index === items.length - 1} onClick={() => move(index, 1)}><ArrowDown className="size-3" /></Button>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="移除选区" className="text-muted-foreground hover:text-destructive" onClick={() => update(items.filter(other => other.id !== item.id))}><Trash2 className="size-3" /></Button>
        </div>
        {item.picture && preview.png && <img src={'data:image/png;base64,' + preview.png} alt="将加入对话的网页选区" className="max-h-24 max-w-full rounded border bg-background object-contain" />}
        {preview.pictureError && <p className="text-muted-foreground">{preview.pictureError}</p>}
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
          {preview.png && !region && <label className="flex cursor-pointer items-center gap-1"><input type="checkbox" className="accent-primary" checked={item.picture} onChange={event => edit(item.id, { picture: event.target.checked })} />配图</label>}
          {preview.styles && <label className="flex cursor-pointer items-center gap-1"><input type="checkbox" className="accent-primary" checked={item.styles} onChange={event => edit(item.id, { styles: event.target.checked })} />计算样式</label>}
          {preview.nearby && <label className="flex cursor-pointer items-center gap-1"><input type="checkbox" className="accent-primary" checked={item.nearby} onChange={event => edit(item.id, { nearby: event.target.checked })} />附近文字</label>}
        </div>
      </li>
    })}
  </ol>
}
