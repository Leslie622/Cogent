/**
 * 运行轨迹图（控制台中栏的「轨迹图」视图）：把当前会话的 inspect 条目按 run
 * 折叠成 ReAct 形态的流程图。拓扑与坐标在 trace-model.ts（纯函数 + 单测），
 * 本文件只负责「模型 → React Flow 元素」、节点外观与实时跟随。
 *
 * 实时性有两层：
 * - 数据层：inspect.event 已由 store 增量追加，图跟着重算（新节点淡入、运行中的
 *   边流动）；
 * - 视野层：默认跟随最新节点（新步骤出现就平移过去），用户手动平移后可用按钮
 *   关掉；运行中的节点用本地 ticker 现算已用时，不必等终态条目。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import {
  IconArrowBarToDown,
  IconBrain,
  IconCircleCheck,
  IconCircleX,
  IconFileText,
  IconMaximize,
  IconPencil,
  IconPlug,
  IconSparkles,
  IconTerminal2,
  IconTool,
  IconUser,
  IconUsers
} from '@tabler/icons-react'
import type { InspectEntrySummary } from '@/env.d'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { buildTraceGraph, listTraceRuns, type TraceGraphNode } from './trace-model'

type TraceNodeData = { model: TraceGraphNode }
type TraceRfNode = Node<TraceNodeData>

/** 毫秒 → 人读时长（图上的时限标签：ms / s / m） */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const minutes = Math.floor(ms / 60_000)
  return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`
}

/** 运行中节点的已用时：组件自己订阅，只让这一小块每 500ms 重渲染 */
function useElapsed(since?: number): string | undefined {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (since === undefined) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [since])
  return since === undefined ? undefined : formatDuration(Math.max(0, now - since))
}

/** 工具图标按名字取（inspect 条目只留工具名，不回流聊天侧的 kind 元数据） */
function toolIcon(name: string): typeof IconTool {
  if (name === 'bash' || name === 'shell') return IconTerminal2
  if (name === 'read' || name === 'glob' || name === 'grep' || name === 'ls') return IconFileText
  if (name === 'edit' || name === 'write' || name === 'multiEdit') return IconPencil
  if (name === 'subagent') return IconUsers
  if (name === 'skill') return IconSparkles
  if (name.startsWith('mcp__')) return IconPlug
  return IconTool
}

interface Tone {
  bar: string
  icon: string
  Icon: typeof IconBrain
}

/** 节点色调沿用控制台的层色：引擎 = emerald、工具 = amber、会话 = 前景、失败 = destructive */
function toneOf(model: TraceGraphNode): Tone {
  if (model.status === 'error') return { bar: 'bg-destructive', icon: 'text-destructive', Icon: IconCircleX }
  switch (model.kind) {
    case 'tool': return { bar: 'bg-amber-500', icon: 'text-amber-600 dark:text-amber-400', Icon: toolIcon(model.title) }
    case 'reply': return { bar: 'bg-emerald-600', icon: 'text-emerald-600 dark:text-emerald-500', Icon: IconCircleCheck }
    case 'user': return { bar: 'bg-muted-foreground/30', icon: 'text-muted-foreground', Icon: IconUser }
    default: return { bar: 'bg-emerald-600/70', icon: 'text-emerald-600 dark:text-emerald-500', Icon: IconBrain }
  }
}

function Badges({ items }: { items: string[] }) {
  if (items.length === 0) return null
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 overflow-hidden">
      {items.slice(0, 3).map((item) => (
        <span key={item} className="max-w-full truncate text-xs leading-4 text-muted-foreground">
          {item}
        </span>
      ))}
    </div>
  )
}

/** 子会话泳道：虚线分组框，本身不可选；子轮次卡片叠在它上面 */
function LaneCard({ data }: NodeProps<TraceRfNode>) {
  const { model } = data
  return (
    <div
      className={cn(
        'h-full w-full rounded-xl border border-dashed bg-muted/30',
        model.status === 'running' ? 'border-emerald-600/40' : 'border-border'
      )}
    >
      <Handle id="left" type="target" position={Position.Left} className="opacity-0" />
      <div className="flex items-center gap-1.5 px-3 pt-2 text-xs font-medium text-muted-foreground">
        <IconUsers className="size-3.5 shrink-0" />
        <span className="truncate">{model.title}</span>
      </div>
    </div>
  )
}

/** 主泳道卡片：左侧层色竖条 + 头部标题/时限 + 副标题 + 徽标 */
function TraceCard({ data, selected }: NodeProps<TraceRfNode>) {
  const { model } = data
  const tone = toneOf(model)
  const elapsed = useElapsed(model.status === 'running' ? model.startedAt : undefined)
  // 右上角时限：运行中现算，终态用留存的耗时；徽标只放信息（思考量、审批…）
  const limit = elapsed ?? model.duration

  const compact = model.kind === 'user'
  return (
    <div
      className={cn(
        'group relative flex h-full w-full min-w-0 flex-col justify-center gap-1 overflow-hidden border bg-card text-left transition-colors animate-in fade-in-0 slide-in-from-bottom-1 duration-200',
        compact ? 'rounded-full px-3.5' : 'rounded-lg px-3 py-2 pl-3.5',
        selected ? 'border-ring ring-2 ring-ring/30' : 'border-border',
        model.status === 'running' && 'border-emerald-600/50'
      )}
    >
      <span className={cn('absolute inset-y-2 left-0 w-[3px] rounded-r-sm', tone.bar)} />
      <Handle id="top" type="target" position={Position.Top} className="opacity-0" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="opacity-0" />
      {model.kind === 'tool' && <Handle id="right" type="source" position={Position.Right} className="opacity-0" />}

      <div className="flex min-w-0 items-center gap-1.5">
        <tone.Icon className={cn('size-3.5 shrink-0', tone.icon)} />
        <span className="truncate text-sm font-semibold leading-5">{model.title}</span>
        {model.status === 'running' ? (
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-emerald-600">
            <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
            {limit ?? '运行中'}
          </span>
        ) : (
          limit !== undefined && <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{limit}</span>
        )}
      </div>
      {model.subtitle !== undefined && (
        <div className="code-typography truncate font-mono leading-4 text-muted-foreground">{model.subtitle}</div>
      )}
      {!compact && <Badges items={model.badges} />}
    </div>
  )
}

const NODE_TYPES = { user: TraceCard, turn: TraceCard, tool: TraceCard, reply: TraceCard, lane: LaneCard }

export interface TraceGraphProps {
  entries: InspectEntrySummary[]
  selectedSeq: number | null
  onSelect: (seq: number) => void
}

function TraceGraphInner({ entries, selectedSeq, onSelect }: TraceGraphProps) {
  const runs = useMemo(() => listTraceRuns(entries), [entries])
  const [run, setRun] = useState<number | null>(null)
  // 默认跟随最新一跑；用户选了别的 run 就固定在那儿（新条目不会把视图拽走）
  const pinned = run !== null && runs.some((item) => item.run === run)
  const activeRun = pinned ? run : runs.at(-1)?.run
  const doc = useMemo(
    () => (activeRun === undefined ? undefined : buildTraceGraph(entries, activeRun)),
    [entries, activeRun]
  )

  /** 实时跟随：新节点出现时把视野平移到最新一步（手动关掉后可自由浏览） */
  const [follow, setFollow] = useState(true)
  const { setCenter, fitView, getViewport } = useReactFlow()
  const mounted = useRef(false)
  const focus = useMemo(() => {
    const visible = (doc?.nodes ?? []).filter((node) => node.kind !== 'lane')
    const last = visible.at(-1)
    return last === undefined ? undefined : { id: last.id, x: last.x + last.width / 2, y: last.y + last.height / 2 }
  }, [doc])

  // 以「位置键」触发而不是对象身份：每来一条 api.* 条目 doc 都会重算，
  // 按对象触发会把同一个坐标反复 setCenter，动画一直被打断
  const focusKey = focus === undefined ? '' : `${focus.id}:${Math.round(focus.x)}:${Math.round(focus.y)}`
  const focusRef = useRef(focus)
  focusRef.current = focus
  useEffect(() => {
    // 首次由 fitView 定位；之后只有「跟随」开着才随新节点平移，缩放保持用户当前档
    if (focusKey === '') return
    if (!mounted.current) { mounted.current = true; return }
    if (!follow) return
    const target = focusRef.current
    if (target === undefined) return
    void setCenter(target.x, target.y, { zoom: getViewport().zoom, duration: 260 })
  }, [focusKey, follow, setCenter, getViewport])

  /** 选中条目 → 高亮它和直连的上下游边，读图时能一眼看出这一步的去向 */
  const highlighted = useMemo(() => {
    if (doc === undefined || selectedSeq === null) return new Set<string>()
    const node = doc.nodes.find((item) => item.seq === selectedSeq)
    if (node === undefined) return new Set<string>()
    const ids = new Set<string>([node.id])
    for (const edge of doc.edges) {
      if (edge.from === node.id) ids.add(edge.to)
      if (edge.to === node.id) ids.add(edge.from)
    }
    return ids
  }, [doc, selectedSeq])

  const nodes = useMemo<TraceRfNode[]>(
    () =>
      (doc?.nodes ?? []).map((model) => ({
        id: model.id,
        type: model.kind,
        position: { x: model.x, y: model.y },
        data: { model },
        style: { width: model.width, height: model.height },
        draggable: false,
        selectable: model.kind !== 'lane',
        selected: model.seq !== undefined && model.seq === selectedSeq,
        zIndex: model.kind === 'lane' ? 0 : 1
      })),
    [doc, selectedSeq]
  )

  const edges = useMemo<Edge[]>(
    () =>
      (doc?.edges ?? []).map((model) => {
        const related = highlighted.has(model.from) && highlighted.has(model.to)
        const running = model.status === 'running' || (doc?.status === 'running' && model.kind === 'spawn')
        return {
          id: model.id,
          source: model.from,
          target: model.to,
          sourceHandle: model.kind === 'spawn' ? 'right' : 'bottom',
          targetHandle: model.kind === 'spawn' ? 'left' : 'top',
          type: 'smoothstep',
          animated: running,
          style: {
            stroke: related ? 'var(--foreground)' : running ? 'var(--color-emerald-600)' : 'var(--border)',
            strokeWidth: related ? 2 : 1.5,
            opacity: related || !running ? 1 : 0.75,
            ...(model.kind === 'spawn' || model.kind === 'return' ? { strokeDasharray: '5 4' } : {})
          }
        }
      }),
    [doc, highlighted]
  )

  const handleSelect = useCallback((seq: number) => onSelect(seq), [onSelect])

  if (runs.length === 0 || doc === undefined) {
    return <p className="px-4 py-8 text-xs leading-relaxed text-muted-foreground">暂无轨迹 —— 选中会话后发送一条消息，这里会随 run 实时长出节点。</p>
  }

  const runItems = runs.map((item) => ({ value: String(item.run), label: `Run #${item.run}${item.preview === '' ? '' : ` · ${item.preview}`}` }))

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-3 overflow-hidden px-5">
        <Select value={String(doc.run)} items={runItems} onValueChange={(next) => next !== null && setRun(Number(next))}>
          <SelectTrigger size="sm" className="min-w-0 max-w-[300px] shrink"><SelectValue /></SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false} className="min-w-64">
            <SelectGroup>
              {runs.map((item) => <SelectItem key={item.run} value={String(item.run)}>{`Run #${item.run}${item.preview === '' ? '' : ` · ${item.preview}`}`}</SelectItem>)}
            </SelectGroup>
          </SelectContent>
        </Select>
        <span className={cn('flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs', doc.status === 'error' ? 'text-destructive' : doc.status === 'running' ? 'text-emerald-600' : 'text-muted-foreground')}>
          {doc.status === 'running' && <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />}
          {doc.status === 'running' ? '进行中' : doc.status === 'error' ? '失败' : '完成'}
        </span>
        <span className="hidden shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground @[480px]:block">
          {doc.nodes.filter((node) => node.kind !== 'lane').length} 步
        </span>
        {doc.truncated && <span className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground @[560px]:block">仅保留尾部</span>}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Hint tip={follow ? '跟随最新步骤' : '已停止跟随'}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-pressed={follow}
              className={follow ? 'text-foreground' : 'text-muted-foreground'}
              onClick={() => setFollow(!follow)}
            >
              <IconArrowBarToDown />
            </Button>
          </Hint>
          <Hint tip="适应画布">
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground" onClick={() => void fitView({ duration: 260, padding: 0.18 })}>
              <IconMaximize />
            </Button>
          </Hint>
        </div>
      </div>
      {/* color-scheme 跟着应用主题走：React Flow 的控件与网格用 light-dark() 取色，
          不显式声明就会跟系统偏好而不是应用里的深色开关 */}
      <div className="min-h-0 flex-1 [color-scheme:light] dark:[color-scheme:dark]">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.18 }}
          minZoom={0.25}
          maxZoom={1.6}
          nodesDraggable={false}
          nodesConnectable={false}
          proOptions={{ hideAttribution: false }}
          onNodeClick={(_, node) => {
            const model = node.data.model
            if (model.seq !== undefined) handleSelect(model.seq)
          }}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </div>
  )
}

export function TraceGraph(props: TraceGraphProps) {
  return (
    <ReactFlowProvider>
      <TraceGraphInner {...props} />
    </ReactFlowProvider>
  )
}
