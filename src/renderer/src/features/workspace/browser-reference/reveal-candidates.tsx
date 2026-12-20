/** 回跳歧义由用户在原标签核实后选择。 */
import type { WebRevealResult } from '@shared/browser/reference'
import { Button } from '@/components/ui/button'

export function RevealCandidates({ result, busy, choose, close }: {
  result: Extract<WebRevealResult, { status: 'candidates' | 'changed' }>
  busy: boolean
  choose: (id: string) => void
  close: () => void
}) {
  return <div className="absolute inset-x-0 top-0 z-10 max-h-40 overflow-y-auto border-b bg-background p-2" data-web-reference-candidates>
    <div className="flex items-center justify-between gap-2">
      <p role="status" className="text-sm">{result.status === 'changed' ? '网页内容已变化，请核对对应位置' : '找到相似位置，请选择原处'}</p>
      <Button variant="ghost" size="xs" onClick={close}>关闭</Button>
    </div>
    <ul className="grid gap-1">
      {result.candidates.map(candidate => <li key={candidate.id}>
        <Button variant="outline" size="sm" disabled={busy} className="h-auto w-full flex-col items-start whitespace-normal text-start"
          onClick={() => choose(candidate.id)}>
          <span>{candidate.label}</span>
          {candidate.detail && <span className="text-xs text-muted-foreground">{candidate.detail}</span>}
        </Button>
      </li>)}
    </ul>
  </div>
}
