/** 详情收纳记录信息与数据块；完整回复复用轮终记录，长数据块各自滚动以保留搜索入口。 */
import { toast } from 'sonner'
import { useConsoleStore } from '@/stores/console'
import { inspectDetailSource } from '@/lib/inspect-detail'
import { KINDS, layerDot } from './kinds'
import { pickKeyMetrics } from './run-metrics'
import { DetailSection } from './DetailSection'
import { DetailBlock } from './DetailBlock'
import { AssistantResult } from './AssistantResult'
import { Button } from '@/components/ui/button'
import { cn } from 'cn'

export function ConsoleDetail() {
  const entries = useConsoleStore((s) => s.entries)
  const selectedSeq = useConsoleStore((s) => s.selectedSeq)
  const details = useConsoleStore((s) => s.details)
  const detailError = useConsoleStore((s) => s.detailError)
  const sessionId = useConsoleStore((s) => s.sessionId)
  const entry = entries.find((e) => e.seq === selectedSeq)

  if (entry === undefined) return <p className="px-6 py-8 text-sm text-muted-foreground">点击左侧时间线条目，这里展示它的底层详情。</p>

  const kind = KINDS[entry.kind]
  const source = inspectDetailSource(entry, entries)
  const detail = details[source.seq]
  const overview = entry.overview ?? []
  // 关键指标提到顶部（最多四项），其余概览留在记录信息里，不重复列两遍
  const metrics = pickKeyMetrics(overview)
  const lifted = new Set(metrics.map((item) => item.label))
  const runStart = entries.find((candidate) => candidate.run === entry.run)?.ts ?? entry.ts
  const identity = `#${entry.seq} · Run #${entry.run} · ${entry.kind}`
  const copyIdentity = async () => {
    try {
      await navigator.clipboard.writeText(identity)
      toast.success('已复制记录标识')
    } catch (error) {
      toast.error('复制失败', { description: error instanceof Error ? error.message : String(error) })
    }
  }
  const copyDiagnostic = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify({ entry, detail }, null, 2))
      toast.success('已复制诊断记录及二进制引用闭包')
    } catch (error) { toast.error('复制失败', { description: error instanceof Error ? error.message : String(error) }) }
  }

  return <div key={`${sessionId}-${entry.seq}`} data-console-detail-scroll className="scroll-fade-xy scroll-fade-edges h-full min-h-0 space-y-6 overflow-auto overscroll-contain px-6 py-5 text-sm leading-normal [container-type:size]">
    <header>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className={cn('size-1.5 shrink-0 rounded-xs', layerDot(kind.layer))} />
        {kind.label}
        <span className="font-mono">{entry.kind}</span>
        <Button variant="ghost" size="xs" className="ml-auto" onClick={() => void copyIdentity()}>复制标识</Button>
        {detail?.binary !== undefined && <Button variant="ghost" size="xs" onClick={() => void copyDiagnostic()}>复制完整诊断</Button>}
      </div>
      <h3 className="mt-2 break-words text-base font-semibold">{entry.title}</h3>
      {/* 只给时刻：完整日期与毫秒时间戳在「记录信息」里，窄栏下这行不换行、块不被挤下去 */}
      <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-mono tabular-nums">#{entry.seq}</span>
        <span>·</span>
        <span>Run #{entry.run}</span>
        <span>·</span>
        <span className="tabular-nums">{new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false })}</span>
        <span>·</span>
        <span className="tabular-nums">+{((entry.ts - runStart) / 1000).toFixed(2)} s</span>
      </div>
      {metrics.length > 0 && (
        <dl className="mt-3 flex flex-wrap gap-x-7 gap-y-3">
          {metrics.map((item) => (
            <div key={item.label}>
              <dt className="text-xs text-muted-foreground">{item.label}</dt>
              <dd className="mt-0.5 text-base font-semibold tabular-nums">{item.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </header>

    <DetailSection title="记录信息" defaultOpen={!source.hasDetail}>
      <p className="mb-3 text-xs leading-relaxed text-muted-foreground">{kind.explain}</p>
      <dl className="flex flex-col gap-1.5">
        {[
          { label: '记录', value: `#${entry.seq} · Run #${entry.run}` },
          { label: '类别', value: kind.label },
          { label: '事件', value: entry.kind },
          { label: '时间', value: new Date(entry.ts).toLocaleString('zh-CN', { hour12: false }) },
          { label: '时间戳', value: `${entry.ts} ms` },
          ...overview.filter((item) => !lifted.has(item.label)),
        ].map((row) => <div key={row.label} className="flex gap-3">
          <dt className="w-22 shrink-0 text-xs text-muted-foreground">{row.label}</dt>
          <dd className="min-w-0 flex-1 break-words text-xs tabular-nums">{row.value}</dd>
        </div>)}
      </dl>
    </DetailSection>

    {detailError !== null && <p role="alert" className="py-4 leading-relaxed text-destructive">{detailError}</p>}
    {source.seq !== entry.seq && <p className="text-muted-foreground">完整回复来自 {source.title} · 记录 #{source.seq}（pi 归一化终态）。</p>}
    {!source.hasDetail && detailError === null && <p className="py-4">该条目没有详情数据（概览即全部）。</p>}
    {source.hasDetail && detail === undefined && detailError === null && <p className="py-4">详情拉取中…</p>}
    {detail !== undefined && <div className="space-y-5 pb-4">
      {detail.binary !== undefined && <p className="text-xs text-muted-foreground">请求观测投影引用 {detail.binary.length} 个二进制对象。“复制完整诊断”包含全部引用字节；单块复制仅含摘要引用。</p>}
      {detail.blocks.map((block) => source.kind === 'turn.completed' && block.name.startsWith('assistant 消息')
        ? <AssistantResult key={block.name} block={block} />
        : <DetailBlock key={block.name} block={block} />)}
    </div>}
  </div>
}
