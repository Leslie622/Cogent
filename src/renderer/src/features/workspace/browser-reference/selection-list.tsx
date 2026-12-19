/** 原样展示确认后会加入草稿的图文，逐项编辑并调整顺序。 */
import { Button } from '@/components/ui/button'
import { REFERENCE_LIMIT } from '@shared/workspace-context'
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
  return <ol className="max-h-52 overflow-y-auto border-t bg-background px-2">
    {items.map((item, index) => {
      const { preview } = item
      const region = preview.source.target.kind === 'region'
      return <li key={item.id} className="border-b py-1 last:border-b-0">
        <details>
          <summary className="cursor-pointer truncate text-sm" title={preview.source.anchor}>{index + 1}. {preview.source.anchor}</summary>
          <div className="grid gap-2 p-2">
            {preview.excerpt && <p className="whitespace-pre-wrap break-words text-sm">{preview.excerpt}</p>}
            {item.picture && preview.png && <img src={'data:image/png;base64,' + preview.png} alt="将加入对话的网页选区" className="max-h-40 max-w-full rounded-md object-contain" />}
            {preview.pictureError && <p className="text-xs text-muted-foreground">{preview.pictureError}</p>}
            <div className="flex flex-wrap gap-3 text-sm">
              {preview.png && !region && <label><input type="checkbox" checked={item.picture} onChange={event => edit(item.id, { picture: event.target.checked })} /> 配图</label>}
              {preview.styles && <label><input type="checkbox" checked={item.styles} onChange={event => edit(item.id, { styles: event.target.checked })} /> 计算样式</label>}
              {preview.nearby && <label><input type="checkbox" checked={item.nearby} onChange={event => edit(item.id, { nearby: event.target.checked })} /> 附近文字</label>}
            </div>
            {item.styles && preview.styles && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{preview.styles}</p>}
            {item.nearby && preview.nearby && <p className="break-words text-xs text-muted-foreground">{preview.nearby}</p>}
            <label className="grid gap-1 text-sm">说明
              <textarea value={item.note} onChange={event => edit(item.id, { note: event.target.value })}
                maxLength={REFERENCE_LIMIT.note} className="min-h-14 rounded-md border border-input bg-background p-2" />
            </label>
            <div className="flex flex-wrap gap-1">
              <Button variant="ghost" size="xs" disabled={index === 0} onClick={() => move(index, -1)}>前移</Button>
              <Button variant="ghost" size="xs" disabled={index === items.length - 1} onClick={() => move(index, 1)}>后移</Button>
              <Button variant="ghost" size="xs" onClick={() => update(items.filter(other => other.id !== item.id))}>移除选区</Button>
            </div>
          </div>
        </details>
      </li>
    })}
  </ol>
}
