/**
 * 运行轨迹图的数据模型（纯函数，无 DOM / 无 React）：把 inspect 条目序列折叠成
 * 一张 ReAct 形态的有向图 —— 用户输入 → 轮次（Reason）→ 工具扇出（Act）→ 下一轮
 * （Observe 回灌）→ 收尾回复；子会话的轮次挂在自己的一条侧泳道里。
 *
 * 为什么在这里折叠而不是在 host 里建图：inspect 条目是「引擎发生了什么」的流水，
 * 图是「怎么读这条流水」的投影。投影随 UI 版本变，流水不能跟着变；而且折叠规则
 * 需要单测覆盖（并行工具配对、子会话归属、尾部截断），纯函数最合适。
 *
 * 配对纪律：pi 默认 toolExecution:"parallel"，同名工具可能并行 —— tool.completed
 * 按 callId 配对（host 侧新加的调用标识），老记录没有 callId 时退回「最早的未闭合
 * 同名工具」，不追求跨记录精确，也不把没配上的结果伪造成新的步骤。
 */
import type { InspectEntrySummary } from '@/env.d'
import { overviewValue } from './run-metrics'

export type TraceNodeKind = 'user' | 'turn' | 'tool' | 'reply' | 'lane'
export type TraceNodeStatus = 'ok' | 'running' | 'error'
export type TraceEdgeKind = 'flow' | 'spawn' | 'return'

export interface TraceGraphNode {
  id: string
  kind: TraceNodeKind
  lane: 'main' | 'child'
  x: number
  y: number
  width: number
  height: number
  /** 主标题与副标题（模型 / 工具名 / 参数摘要） */
  title: string
  subtitle?: string
  /** 小徽标（tokens、耗时、审批、技能…），从左到右排列 */
  badges: string[]
  status: TraceNodeStatus
  /** 点击联动右侧详情；lane 背景与合成节点没有来源条目 */
  seq?: number
  /** 起始时刻（Unix 毫秒）：运行中的节点据此现算已用时，不必等终态条目 */
  startedAt?: number
  /** 终态耗时（工具/轮次/收尾）：卡片右上角单独一行，不混进徽标 */
  duration?: string
  /** 子泳道的归属（子会话名 + 激活序号），泳道背景与子轮次共用 */
  laneId?: string
}

export interface TraceGraphEdge {
  id: string
  from: string
  to: string
  kind: TraceEdgeKind
  status: TraceNodeStatus
}

export interface TraceRunSummary {
  run: number
  /** run.started 的用户输入预览（标题里已经带引号） */
  preview: string
  status: TraceNodeStatus
  /** 该 run 的条目数（含被折叠进徽标的接口层条目） */
  count: number
  startedAt: number
}

export interface TraceGraphDoc {
  run: number
  title: string
  status: TraceNodeStatus
  nodes: TraceGraphNode[]
  edges: TraceGraphEdge[]
  width: number
  height: number
  /** 有 turn 但第一个 turn 之前就有条目，或首条 seq > 1：视图只画留存段 */
  truncated: boolean
}

/** 布局常量（与 TraceGraph 的节点样式一一对应；改样式同步改这里） */
export const TRACE_METRICS = {
  MAIN_W: 300,
  TURN_H: 96,
  USER_H: 40,
  TOOL_W: 180,
  TOOL_H: 72,
  REPLY_H: 76,
  GAP_Y: 36,
  TOOL_GAP: 20,
  MAX_TOOL_COLS: 3,
  CHILD_W: 216,
  CHILD_TURN_H: 72,
  CHILD_GAP: 12,
  LANE_PAD: 14,
  LANE_GAP: 64
} as const

const M = TRACE_METRICS

/** overview 键值位取值（与 run-metrics 共用同一处读取） */
const ov = overviewValue

/** 子会话条目：来源行由 host 的 subagentSource 写入（`子智能体 X（type）` + `激活 #N`） */
function subagentOf(entry: InspectEntrySummary): { laneId: string; name: string } | undefined {
  const source = ov(entry, '来源')
  if (source === undefined || !source.startsWith('子智能体 ')) return undefined
  const name = source.slice('子智能体 '.length).replace(/（[^）]*）$/, '')
  return { laneId: `${name}#${ov(entry, '激活') ?? '?'}`, name }
}

/** 轮次副标题：模型与停止原因（turn.completed 才齐，turn.started 时先空着） */
function turnSubtitle(entry: InspectEntrySummary): string | undefined {
  const model = ov(entry, '模型')
  const stop = ov(entry, '停止原因')
  if (model === undefined && stop === undefined) return undefined
  return [model, stop].filter((part) => part !== undefined).join(' · ')
}

/** 轮次徽标：思考 / 正文 / 工具调用 / tokens / 耗时，按信息密度取前若干项 */
function turnBadges(entry: InspectEntrySummary): string[] {
  const badges: string[] = []
  const thinking = ov(entry, '思考')
  const text = ov(entry, '正文')
  const tools = ov(entry, '工具调用')
  if (thinking !== undefined && thinking !== '0 字符') badges.push(`思考 ${thinking}`)
  if (text !== undefined && text !== '0 字符') badges.push(`正文 ${text}`)
  if (tools !== undefined && tools !== '0') badges.push(`工具 ×${tools}`)
  const input = ov(entry, '输入 tokens')
  const output = ov(entry, '输出 tokens')
  if (input !== undefined && output !== undefined) badges.push(`${input} in · ${output} out`)
  return badges.slice(0, 4)
}

/** 按 run 分组的小节头（时间线切换器与图的 run 选择共用） */
export function listTraceRuns(entries: InspectEntrySummary[]): TraceRunSummary[] {
  const byRun = new Map<number, InspectEntrySummary[]>()
  for (const entry of entries) {
    // 标题是同一 run 的旁路请求，不进任何一方的图
    if (entry.kind.startsWith('title.')) continue
    const bucket = byRun.get(entry.run)
    if (bucket === undefined) byRun.set(entry.run, [entry])
    else bucket.push(entry)
  }
  return [...byRun.entries()]
    .sort(([a], [b]) => a - b)
    .map(([run, list]) => {
      const started = list.find((entry) => entry.kind === 'run.started')
      const last = list.at(-1)!
      return {
        run,
        preview: started !== undefined ? started.title.replace(/^run #\d+ · /, '') : '',
        status: last.kind === 'run.failed' ? 'error' : last.kind === 'run.completed' ? 'ok' : 'running',
        count: list.length,
        startedAt: list[0].ts
      }
    })
}

/**
 * 条目 → 图。同一个 run 内的条目按 seq 顺序消费一次成型：
 * 位置在消费过程中按「主泳道自上而下 + 工具成波」推进，边在节点闭合时补。
 */
export function buildTraceGraph(entries: InspectEntrySummary[], run: number): TraceGraphDoc {
  const list = entries.filter((entry) => entry.run === run && !entry.kind.startsWith('title.'))
  const nodes: TraceGraphNode[] = []
  const edges: TraceGraphEdge[] = []
  const addNode = (node: TraceGraphNode): TraceGraphNode => {
    nodes.push(node)
    return node
  }
  const addEdge = (from: string, to: string, kind: TraceEdgeKind, status: TraceNodeStatus): void => {
    edges.push({ id: `${from}->${to}`, from, to, kind, status })
  }

  let y = 0
  /** 当前主泳道轮次（工具扇出的出发点） */
  let openTurn: TraceGraphNode | undefined
  /** 本轮已经起跑、尚未被下一轮汇合的工具 */
  let pendingTools: TraceGraphNode[] = []
  /**
   * 消费顺序里的工具波（一轮一批）：布局阶段按波压缩。不能把整跑工具合成
   * 一波 —— 中间轮次会被整体上移后与工具行重叠；没有轮次的游离工具自成一批。
   */
  const toolWaves: TraceGraphNode[][] = []
  let currentWave: TraceGraphNode[] | undefined
  /** 上一次闭合的主泳道节点（用户输入 / 轮次 / 收尾），没有打开中的轮次时作为起点 */
  let lastSettled: TraceGraphNode | undefined
  const openTools = new Map<string, TraceGraphNode>()
  const openByName = new Map<string, TraceGraphNode[]>()
  const childLanes = new Map<string, { laneNode: TraceGraphNode; turns: TraceGraphNode[]; spawn: TraceGraphNode }>()
  let turnIndex = 0
  let reply: TraceGraphNode | undefined
  let truncated = list.length > 0 && list[0].seq > 1

  /** 主泳道下一个节点：先汇合本轮并行工具，没有工具才从上一个轮次直连 */
  const connectInto = (target: TraceGraphNode, status: TraceNodeStatus): void => {
    if (pendingTools.length > 0) {
      for (const tool of pendingTools) addEdge(tool.id, target.id, 'flow', status)
      pendingTools = []
      return
    }
    if (lastSettled !== undefined) addEdge(lastSettled.id, target.id, 'flow', status)
  }

  for (const entry of list) {
    switch (entry.kind) {
      case 'run.started': {
        const node = addNode({
          id: 'user',
          kind: 'user',
          lane: 'main',
          x: -M.MAIN_W / 2,
          y,
          width: M.MAIN_W,
          height: M.USER_H,
          title: entry.title.replace(/^run #\d+ · /, ''),
          badges: [],
          status: 'ok',
          seq: entry.seq
        })
        y += M.USER_H + M.GAP_Y
        lastSettled = node
        break
      }
      case 'turn.started': {
        const sub = subagentOf(entry)
        if (sub !== undefined) break // 子会话的轮次在 turn.completed 上一次性建节点
        if (openTurn !== undefined) {
          openTurn.status = openTurn.status === 'error' ? 'error' : 'ok'
        }
        turnIndex += 1
        const node = addNode({
          id: `turn-${turnIndex}`,
          kind: 'turn',
          lane: 'main',
          x: -M.MAIN_W / 2,
          y,
          width: M.MAIN_W,
          height: M.TURN_H,
          title: `turn ${turnIndex}`,
          badges: [],
          status: 'running',
          seq: entry.seq,
          startedAt: entry.ts
        })
        y += M.TURN_H + M.GAP_Y
        connectInto(node, 'running')
        openTurn = node
        lastSettled = undefined
        currentWave = []
        toolWaves.push(currentWave)
        break
      }
      case 'turn.completed': {
        const sub = subagentOf(entry)
        if (sub !== undefined) {
          // 子会话：同名激活内的连续轮次进同一条侧泳道（泳道由首次出现时建）
          const turn: TraceGraphNode = {
            id: `${sub.laneId}-t${entry.seq}`,
            kind: 'turn',
            lane: 'child',
            x: 0,
            y: 0,
            width: M.CHILD_W,
            height: M.CHILD_TURN_H,
            title: entry.title.replace(`子会话 ${sub.name} · `, ''),
            subtitle: turnSubtitle(entry),
            badges: turnBadges(entry).slice(0, 2),
            status: ov(entry, '结果') === '错误' ? 'error' : 'ok',
            seq: entry.seq,
            laneId: sub.laneId
          }
          let lane = childLanes.get(sub.laneId)
          if (lane === undefined) {
            const spawn = pendingTools.find((tool) => tool.title === 'subagent') ?? pendingTools.at(-1) ?? openTurn ?? lastSettled
            if (spawn === undefined) break
            const laneNode = addNode({
              id: `lane-${sub.laneId}`,
              kind: 'lane',
              lane: 'child',
              x: 0,
              y: 0,
              width: 0,
              height: 0,
              title: `子智能体 ${sub.name}`,
              badges: [],
              status: 'running',
              laneId: sub.laneId
            })
            lane = { laneNode, turns: [], spawn }
            childLanes.set(sub.laneId, lane)
            addEdge(spawn.id, laneNode.id, 'spawn', 'running')
          }
          lane.turns.push(turn)
          addNode(turn)
          break
        }
        if (openTurn !== undefined) {
          openTurn.subtitle = turnSubtitle(entry)
          openTurn.badges = turnBadges(entry)
          // 打开中的轮次本轮没有对应工具（纯推理轮）时由 stage 判定收尾状态
          openTurn.status = ov(entry, '停止原因')?.startsWith('error') === true ? 'error' : 'ok'
          openTurn.duration = ov(entry, '耗时')
          openTurn.seq = openTurn.seq ?? entry.seq
          lastSettled = openTurn
          openTurn = undefined
        }
        break
      }
      case 'tool.started': {
        const name = entry.title.replace(/^工具 · /, '')
        const callId = ov(entry, '调用标识')
        const summary = ov(entry, '调用')
        const id = `tool-${entry.seq}`
        const node: TraceGraphNode = {
          id,
          kind: 'tool',
          lane: 'main',
          x: 0,
          y,
          width: M.TOOL_W,
          height: M.TOOL_H,
          title: name,
          subtitle: summary,
          badges: [],
          status: 'running',
          seq: entry.seq
        }
        addNode(node)
        if (currentWave === undefined) {
          currentWave = []
          toolWaves.push(currentWave)
        }
        currentWave.push(node)
        if (callId !== undefined) openTools.set(callId, node)
        const sameName = openByName.get(name)
        if (sameName === undefined) openByName.set(name, [node])
        else sameName.push(node)
        if (openTurn !== undefined) {
          addEdge(openTurn.id, node.id, 'flow', 'running')
          pendingTools.push(node)
        }
        y += M.TOOL_H + M.TOOL_GAP
        break
      }
      case 'tool.completed': {
        const name = entry.title.replace(/^工具\s(?:完成|失败)\s· /, '')
        const callId = ov(entry, '调用标识')
        let node = callId !== undefined ? openTools.get(callId) : undefined
        if (node === undefined) {
          const queue = openByName.get(name)
          node = queue?.shift()
          if (queue !== undefined && queue.length === 0) openByName.delete(name)
        }
        if (node === undefined) break
        if (callId !== undefined) openTools.delete(callId)
        else {
          const queue = openByName.get(name)
          if (queue !== undefined) {
            const at = queue.indexOf(node)
            if (at >= 0) queue.splice(at, 1)
            if (queue.length === 0) openByName.delete(name)
          }
        }
        node.status = ov(entry, '结果') === '错误' ? 'error' : 'ok'
        node.duration = ov(entry, '耗时')
        break
      }
      case 'run.completed':
      case 'run.failed': {
        const failed = entry.kind === 'run.failed'
        reply = addNode({
          id: 'reply',
          kind: 'reply',
          lane: 'main',
          x: -M.MAIN_W / 2,
          y,
          width: M.MAIN_W,
          height: M.REPLY_H,
          title: failed ? '运行失败' : '运行完成',
          subtitle: failed ? ov(entry, '原因') : ov(entry, '停止原因'),
          badges: [
            ...(ov(entry, '轮次') !== undefined ? [`${ov(entry, '轮次')} 轮`] : []),
            ...(ov(entry, '总 tokens') !== undefined ? [`${ov(entry, '总 tokens')} tokens`] : []),
            ...(ov(entry, '总成本') !== undefined ? [ov(entry, '总成本')!] : [])
          ],
          status: failed ? 'error' : 'ok',
          seq: entry.seq,
          duration: ov(entry, '模型耗时')
        })
        y += M.REPLY_H + M.GAP_Y
        connectInto(reply, failed ? 'error' : 'ok')
        break
      }
      case 'approval.asked':
      case 'approval.decided':
      case 'skill.loaded': {
        // 审批与技能不单独成节点：挂到当下最近的工具气泡上，读图时仍能看见「卡在哪一步」
        const target = pendingTools.at(-1) ?? openTurn ?? lastSettled
        if (target === undefined) break
        const label = entry.kind === 'skill.loaded' ? `技能 ${entry.title.replace(/^技能加载 · /, '')}` : entry.title
        if (target.badges.length < 3 && !target.badges.includes(label)) target.badges.push(label)
        break
      }
      default: {
        // api.* / system.prompt / run.configured / tool.progress / mcpApps.*：
        // 接口层细节留在时间线与详情面板，图上不占节点
        if (entry.kind === 'system.prompt' && list[0].kind !== 'run.started') truncated = true
        break
      }
    }
  }

  // 尾部截断：首条既是工具/轮次终态（没有 run.started）说明前面的历史被环形丢弃
  if (list.length > 0 && list[0].kind !== 'run.started' && list[0].kind !== 'system.prompt') truncated = true

  // ———— 布局阶段：逐轮工具波按最多 3 列居中压缩，轮次随后方的节点跟着上移 ————
  for (const tools of toolWaves) {
    if (tools.length === 0) continue
    // 消费阶段工具按顺序纵排；这一波压成 rows 行后，后续节点按压缩差整体上移
    const bandTop = tools[0].y
    const bandBottom = tools.reduce((max, node) => Math.max(max, node.y + node.height), bandTop)
    const toolRows = Math.ceil(tools.length / M.MAX_TOOL_COLS)
    const rowsHeight = toolRows * M.TOOL_H + (toolRows - 1) * M.TOOL_GAP
    const shift = bandBottom - bandTop - rowsHeight
    if (shift > 0) {
      const waveTools = new Set(tools)
      for (const node of nodes) {
        if (node.lane === 'child' || waveTools.has(node)) continue
        if (node.y > bandTop) node.y -= shift
      }
    }
    tools.forEach((node, index) => {
      const row = Math.floor(index / M.MAX_TOOL_COLS)
      const inRow = Math.min(M.MAX_TOOL_COLS, tools.length - row * M.MAX_TOOL_COLS)
      const rowWidth = inRow * M.TOOL_W + (inRow - 1) * M.TOOL_GAP
      node.x = -rowWidth / 2 + (index % M.MAX_TOOL_COLS) * (M.TOOL_W + M.TOOL_GAP)
      node.y = bandTop + row * (M.TOOL_H + M.TOOL_GAP)
    })
  }

  // ———— 子泳道：贴在出发的工具右侧，纵向按子轮次排 ————
  for (const lane of childLanes.values()) {
    const laneX = M.MAIN_W / 2 + M.LANE_GAP
    const top = lane.spawn.y
    const inner = lane.turns.length * M.CHILD_TURN_H + (lane.turns.length - 1) * M.CHILD_GAP
    lane.laneNode.x = laneX
    lane.laneNode.y = top - M.LANE_PAD - 26
    lane.laneNode.width = M.CHILD_W + M.LANE_PAD * 2
    lane.laneNode.height = inner + M.LANE_PAD * 2 + 26
    lane.turns.forEach((turn, index) => {
      turn.x = laneX + M.LANE_PAD
      turn.y = top + index * (M.CHILD_TURN_H + M.CHILD_GAP)
      turn.status = 'ok'
    })
    const last = lane.turns.at(-1)
    if (last !== undefined) {
      last.status = reply !== undefined ? 'ok' : 'running'
      // 回程边：子泳道最后一个轮次回到主泳道的下一站
      const next = reply ?? undefined
      if (next !== undefined) addEdge(last.id, next.id, 'return', 'ok')
      else if (openTurn !== undefined) addEdge(last.id, openTurn.id, 'return', 'running')
    }
  }

  const all = nodes.filter((node) => node.width > 0)
  const minX = Math.min(...all.map((node) => node.x), 0)
  const maxX = Math.max(...all.map((node) => node.x + node.width), M.MAIN_W / 2)
  const maxY = Math.max(...all.map((node) => node.y + node.height), 0)

  return {
    run,
    title: list[0]?.kind === 'run.started' ? list[0].title.replace(/^run #\d+ · /, '') : `run #${run}`,
    status: reply === undefined ? 'running' : reply.status === 'error' ? 'error' : 'ok',
    nodes,
    edges,
    width: maxX - minX,
    height: maxY,
    truncated
  }
}
