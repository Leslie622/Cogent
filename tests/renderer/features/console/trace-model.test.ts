/**
 * 轨迹图数据模型（trace-model）单测：钉折叠规则，不钉像素。
 * 覆盖：ReAct 链的形状（用户 → 轮次 → 工具波 → 轮次 → 收尾）、并行同名工具
 * 按 callId 配对、子会话落进自己的泳道并带回程边、尾部截断标记、run 列表状态。
 */
import { describe, expect, it } from 'vitest'
import { buildTraceGraph, listTraceRuns } from '@/features/console/trace-model'
import type { InspectEntrySummary } from '@/env.d'

let seq = 0
const e = (
  kind: InspectEntrySummary['kind'],
  title: string,
  overview?: Array<{ label: string; value: string }>,
  run = 1
): InspectEntrySummary => ({ seq: (seq += 1), kind, ts: 1000 + seq, run, title, overview, hasDetail: false })

/** 一跑典型的多轮工具循环：用户 → turn1 → 3 个并行工具 → turn2 → 1 个工具 → turn3 → 收尾 */
function sampleRun(): InspectEntrySummary[] {
  seq = 0
  const entries: InspectEntrySummary[] = [
    e('run.started', 'run #1 · “给 backoff 加重试”'),
    e('system.prompt', '系统提示词 · 1,024 字符', [{ label: '长度', value: '1,024 字符' }]),
    e('turn.started', 'turn 1 开始'),
    e('tool.started', '工具 · read', [{ label: '调用', value: 'read(backoff.ts)' }, { label: '调用标识', value: 'call-a' }]),
    e('tool.started', '工具 · bash', [{ label: '调用', value: 'bash(rg retry)' }, { label: '调用标识', value: 'call-b' }]),
    e('tool.started', '工具 · read', [{ label: '调用', value: 'read(retry.ts)' }, { label: '调用标识', value: 'call-c' }]),
    e('tool.completed', '工具 完成 · bash', [{ label: '结果', value: '正常' }, { label: '耗时', value: '380 ms' }, { label: '调用标识', value: 'call-b' }]),
    e('tool.completed', '工具 完成 · read', [{ label: '结果', value: '正常' }, { label: '耗时', value: '120 ms' }, { label: '调用标识', value: 'call-a' }]),
    e('tool.completed', '工具 完成 · read', [{ label: '结果', value: '正常' }, { label: '耗时', value: '95 ms' }, { label: '调用标识', value: 'call-c' }]),
    e('turn.completed', 'turn 1 · toolUse', [
      { label: '模型', value: 'deepseek-chat' },
      { label: '停止原因', value: 'toolUse' },
      { label: '思考', value: '1,100 字符' },
      { label: '正文', value: '0 字符' },
      { label: '工具调用', value: '3' }
    ]),
    e('turn.started', 'turn 2 开始'),
    e('tool.started', '工具 · edit', [{ label: '调用', value: 'edit(backoff.ts)' }, { label: '调用标识', value: 'call-d' }]),
    e('approval.asked', '审批询问 · edit', [{ label: '类别', value: 'write' }]),
    e('approval.decided', '审批用户允许 · edit', [{ label: '裁决', value: '用户允许' }]),
    e('tool.completed', '工具 完成 · edit', [{ label: '结果', value: '正常' }, { label: '耗时', value: '410 ms' }, { label: '调用标识', value: 'call-d' }]),
    e('turn.completed', 'turn 2 · stop', [{ label: '模型', value: 'deepseek-chat' }, { label: '停止原因', value: 'stop' }]),
    e('turn.started', 'turn 3 开始'),
    e('turn.completed', 'turn 3 · stop', [{ label: '模型', value: 'deepseek-chat' }, { label: '停止原因', value: 'stop' }, { label: '正文', value: '180 字符' }]),
    e('run.completed', 'run 完成 · 3 轮', [
      { label: '轮次', value: '3' },
      { label: '总 tokens', value: '15,000' },
      { label: '总成本', value: '≈ $0.0021' }
    ])
  ]
  return entries
}

describe('轨迹图数据模型', () => {
  it('把一跑折叠成 ReAct 链：用户 → 三轮 → 收尾，接口层与提示词不占节点', () => {
    const doc = buildTraceGraph(sampleRun(), 1)
    expect(doc.nodes.map((node) => node.kind)).toEqual(['user', 'turn', 'tool', 'tool', 'tool', 'turn', 'tool', 'turn', 'reply'])
    expect(doc.nodes.filter((node) => node.kind === 'turn')).toHaveLength(3)
    expect(doc.nodes.find((node) => node.id === 'turn-1')?.subtitle).toBe('deepseek-chat · toolUse')
    expect(doc.nodes.find((node) => node.id === 'turn-1')?.badges).toEqual(
      expect.arrayContaining(['思考 1,100 字符', '工具 ×3'])
    )
    expect(doc.status).toBe('ok')
    expect(doc.truncated).toBe(false)
  })

  it('工具按 callId 配对：乱序返回的完成记录各自落回自己的节点，耗时不串', () => {
    const doc = buildTraceGraph(sampleRun(), 1)
    const tools = doc.nodes.filter((node) => node.kind === 'tool')
    expect(tools.map((node) => [node.title, node.subtitle, node.duration])).toEqual([
      ['read', 'read(backoff.ts)', '120 ms'],
      ['bash', 'bash(rg retry)', '380 ms'],
      ['read', 'read(retry.ts)', '95 ms'],
      ['edit', 'edit(backoff.ts)', '410 ms']
    ])
    expect(tools.every((node) => node.status === 'ok')).toBe(true)
  })

  it('边：轮次扇出到本轮工具、工具汇合进下一轮，收尾接在最后一步', () => {
    const doc = buildTraceGraph(sampleRun(), 1)
    const from = (id: string) => doc.edges.filter((edge) => edge.from === id).map((edge) => edge.to)
    const turn1 = doc.nodes.find((node) => node.title === 'turn 1')!
    const turn2 = doc.nodes.find((node) => node.title === 'turn 2')!
    const turn3 = doc.nodes.find((node) => node.title === 'turn 3')!
    const tools = doc.nodes.filter((node) => node.kind === 'tool')
    const [readA, bashB, readC, editD] = tools
    expect(from(turn1.id)).toEqual([readA.id, bashB.id, readC.id])
    // 三个并行工具全部汇合进下一轮，而不是只连一条
    expect(from(readA.id)).toEqual([turn2.id])
    expect(from(bashB.id)).toEqual([turn2.id])
    expect(from(readC.id)).toEqual([turn2.id])
    expect(from(turn2.id)).toEqual([editD.id])
    expect(from(editD.id)).toEqual([turn3.id])
    // 纯推理轮没有工具，直接接收尾
    expect(from(turn3.id)).toEqual(['reply'])
  })

  it('逐轮工具波压缩：轮次与工具、工具与工具之间不重叠，后续轮次排在本轮工具之后', () => {
    const doc = buildTraceGraph(sampleRun(), 1)
    const main = doc.nodes.filter((node) => node.kind !== 'lane' && node.lane === 'main')
    const overlaps = (a: typeof main[number], b: typeof main[number]): boolean =>
      a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
    for (let i = 0; i < main.length; i += 1) {
      for (let j = i + 1; j < main.length; j += 1) {
        expect(overlaps(main[i], main[j]), `${main[i].id} 与 ${main[j].id} 重叠`).toBe(false)
      }
    }
    const turn2 = doc.nodes.find((node) => node.title === 'turn 2')!
    const turn1Tools = doc.nodes.filter((node) => node.kind === 'tool' && node.y < turn2.y)
    expect(turn1Tools.map((node) => node.title)).toEqual(['read', 'bash', 'read'])
    expect(turn1Tools.every((node) => node.y + node.height <= turn2.y)).toBe(true)
  })

  it('审批不单独成节点，挂到当下工具上', () => {
    const doc = buildTraceGraph(sampleRun(), 1)
    const edit = doc.nodes.find((node) => node.title === 'edit')
    expect(edit?.badges).toEqual(expect.arrayContaining(['审批询问 · edit']))
    expect(doc.nodes.some((node) => node.kind === 'tool' && node.title.includes('审批'))).toBe(false)
  })

  it('子会话：轮次进侧泳道，出发边是 spawn、收尾边是 return', () => {
    seq = 0
    const entries: InspectEntrySummary[] = [
      e('run.started', 'run #1 · “跑一下评审”'),
      e('turn.started', 'turn 1 开始'),
      e('tool.started', '工具 · subagent', [{ label: '调用', value: 'subagent(reviewer)' }, { label: '调用标识', value: 'call-s' }]),
      // 子会话的激活与轮次：来源行由 host 的 subagentSource 写入
      e('turn.completed', '子会话 reviewer · stop', [
        { label: '来源', value: '子智能体 reviewer（plan）' },
        { label: '激活', value: '#1' },
        { label: '模型', value: 'gpt-5' }
      ]),
      e('turn.completed', '子会话 reviewer · 激活 #1 结束', [
        { label: '来源', value: '子智能体 reviewer（plan）' },
        { label: '激活', value: '#1' },
        { label: '状态', value: 'completed' }
      ]),
      e('tool.completed', '工具 完成 · subagent', [{ label: '结果', value: '正常' }, { label: '耗时', value: '1,200 ms' }, { label: '调用标识', value: 'call-s' }]),
      e('turn.completed', 'turn 1 · stop', [{ label: '模型', value: 'deepseek-chat' }, { label: '停止原因', value: 'stop' }]),
      e('run.completed', 'run 完成 · 1 轮', [{ label: '轮次', value: '1' }])
    ]
    const doc = buildTraceGraph(entries, 1)
    const lane = doc.nodes.find((node) => node.kind === 'lane')
    expect(lane?.title).toBe('子智能体 reviewer')
    expect(doc.nodes.filter((node) => node.lane === 'child' && node.kind === 'turn')).toHaveLength(2)
    const spawn = doc.edges.find((edge) => edge.kind === 'spawn')
    expect(spawn?.from).toBe(doc.nodes.find((node) => node.kind === 'tool')?.id)
    expect(spawn?.to).toBe(lane?.id)
    // 回程边：最后一个子轮次回到主泳道的收尾
    expect(doc.edges.find((edge) => edge.kind === 'return')?.to).toBe('reply')
  })

  it('尾部截断：没有 run.started 的留存段被标出来，不伪造起点', () => {
    const full = sampleRun()
    const doc = buildTraceGraph(full.slice(2), 1)
    expect(doc.truncated).toBe(true)
    expect(doc.nodes[0].kind).toBe('turn')
  })

  it('run 列表剔除标题旁路请求，状态按最后一条判', () => {
    seq = 0
    const entries = [
      e('run.started', 'run #1 · “一”'),
      e('title.started', '生成会话标题 · small'),
      e('run.completed', 'run 完成 · 1 轮'),
      e('run.started', 'run #2 · “二”', undefined, 2),
      e('run.failed', 'run 失败', [{ label: '原因', value: '请求超时' }], 2)
    ]
    expect(listTraceRuns(entries)).toEqual([
      expect.objectContaining({ run: 1, preview: '“一”', status: 'ok', count: 2 }),
      expect.objectContaining({ run: 2, preview: '“二”', status: 'error', count: 2 })
    ])
  })
})
