/**
 * SessionInspector 审批审计对单测（钩子座 4d，docs/模块/钩子座.md）。
 * 钉三件事：裁决词呈现映射（VERDICT_LABELS，缺词回退不炸）、asked/decided
 * 的 requestId 详情块可配对、reason/概览的形状。判定路径的接线（哪条分支落
 * 哪个词、read 域外零条目）由 tests/integration/approval-upgrade.test.ts S8
 * 黑盒断言 —— 两层互补（同 session.test.ts / 集成的分层惯例）。
 */
import { describe, expect, it } from 'vitest'
import { SessionInspector } from '../../../src/host/runtime/inspector'
import type { SubagentOrigin } from '../../../src/protocol'

const newInspector = (): SessionInspector => new SessionInspector(() => {})

const asked = (over?: Partial<Parameters<SessionInspector['approvalAsked']>[0]>) => ({
  requestId: 'appr-test-1',
  toolName: 'write',
  kind: 'write',
  summary: 'write("a.txt")',
  mode: 'ask',
  outsideRoots: false,
  ...over
})

describe('SessionInspector 审批审计对', () => {
  it('请求媒体观测附在对应轮终，原始投影和最终载荷分开且不虚报历史编辑', () => {
    const insp = newInspector()
    const metrics = { sessionRetainedImages: 7, sessionRetainedMediaBase64Bytes: 700,
      requestSentImages: 2, requestSentMediaBase64Bytes: 200, temporarilyOmittedImages: 5,
      omittedReasons: ['max-per-request' as const], firstOmittedMessageIndex: 0, imageEligible: true,
      receiptOmissions: [], verifiedReceiptIds: [], unverifiablePayloadImages: 0,
      finalPayloadImages: 1, finalPayloadMatchesProjection: false }
    const message = { model: 'image', provider: 'mock', api: 'openai-completions', stopReason: 'stop',
      usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { total: 0 } } }
    insp.mediaProjected(metrics)
    expect(insp.entries()).toEqual([])
    insp.turnCompleted(message)
    const turn = insp.entries().at(-1)!
    expect(turn.kind).toBe('turn.completed')
    expect(turn.overview).toEqual(expect.arrayContaining([
      { label: '会话保留图片', value: '7' }, { label: '请求投影图片', value: '2' }, { label: '最终载荷图片', value: '1' }
    ]))
    expect(JSON.parse(insp.detail(turn.seq)!.blocks[1].content)).toEqual(metrics)
    insp.turnCompleted(message)
    expect(insp.detail(insp.entries().at(-1)!.seq)!.blocks).toHaveLength(1)
    expect(insp.entries().some(entry => entry.kind === 'context.edited')).toBe(false)
  })

  it('主会话与两个子会话交错收尾不串媒体观测，已结束子会话清理残留', () => {
    const insp = newInspector()
    const origin = (id: string): SubagentOrigin => ({ kind: 'subagent', name: id, type: 'test', childSessionId: id,
      parentSessionId: 'parent', parentCallId: `spawn-${id}`, activationSeq: 1 })
    const metrics = (count: number) => ({ sessionRetainedImages: count, sessionRetainedMediaBase64Bytes: count * 10,
      requestSentImages: count, requestSentMediaBase64Bytes: count * 10, temporarilyOmittedImages: 0,
      omittedReasons: [], firstOmittedMessageIndex: undefined, imageEligible: true, receiptOmissions: [],
      verifiedReceiptIds: [], unverifiablePayloadImages: 0, finalPayloadImages: count, finalPayloadMatchesProjection: true })
    const message = { model: 'image', provider: 'mock', api: 'openai-completions', stopReason: 'stop',
      usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { total: 0 } } }
    insp.mediaProjected(metrics(1))
    insp.mediaProjected({ ...metrics(2), childSessionId: 'a' })
    insp.mediaProjected({ ...metrics(3), childSessionId: 'b' })
    insp.subagentTurn(origin('b'), message)
    insp.turnCompleted(message)
    insp.subagentTurn(origin('a'), message)
    expect(insp.entries().map(entry => (JSON.parse(insp.detail(entry.seq)!.blocks[1].content) as { finalPayloadImages: number }).finalPayloadImages)).toEqual([3, 1, 2])
    insp.mediaProjected({ ...metrics(9), childSessionId: 'a' })
    insp.subagentSettled(origin('a'), { status: 'completed', turns: 1, durationMs: 1 })
    insp.subagentTurn(origin('a'), message)
    expect(insp.detail(insp.entries().at(-1)!.seq)!.blocks).toHaveLength(1)
  })

  it('标题记录不冲刷或混入主请求分片，迟到结果保持触发 run', () => {
    const insp = newInspector()
    insp.runStarted('首句', '系统', 'off')
    insp.apiRequest({ messages: ['主请求'] }, { provider: 'main', id: 'chat', api: 'openai-completions' })
    insp.apiStreamChunk({ text: '主片一' })
    const trace = insp.titleStarted({ provider: 'title', id: 'small' }, '首句', false)
    insp.apiStreamChunk({ text: '主片二' })
    expect(insp.entries().filter((entry) => entry.kind === 'api.stream')).toEqual([])
    insp.runCompleted({ text: '完成', thinking: '' })
    insp.runStarted('次句', '系统', 'off')
    insp.titleFinished(trace, 'completed', '首句标题')
    const result = insp.entries().at(-1)!
    expect(result.run).toBe(1)
    const stream = insp.entries().find((entry) => entry.kind === 'api.stream')!
    expect(insp.detail(stream.seq)?.blocks[0].content).toBe('{"text":"主片一"}\n{"text":"主片二"}')
  })
  it('详情环淘汰后明确报缺失，不能伪装成空详情；无详情条目仍可读取', () => {
    const insp = newInspector()
    insp.toolStarted('read', { path: 'first' })
    const first = insp.entries()[0]
    for (let i = 0; i < 150; i += 1) insp.toolStarted('read', { path: String(i) })
    expect(insp.entries()).toContain(first)
    expect(first.hasDetail).toBe(true)
    expect(insp.detail(first.seq)).toBeUndefined()
    insp.turnStarted()
    expect(insp.detail(insp.entries().at(-1)!.seq)).toEqual({ seq: 152, blocks: [] })
  })

  it('approvalAsked：kind/标题/概览齐全，根外仅在标记时出现，requestId 进详情块', () => {
    const insp = newInspector()
    insp.approvalAsked(asked())
    const entry = insp.entries().at(-1)
    expect(entry?.kind).toBe('approval.asked')
    expect(entry?.title).toContain('write')
    expect(entry?.overview).toEqual(
      expect.arrayContaining([
        { label: '类别', value: 'write' },
        { label: '摘要', value: 'write("a.txt")' },
        { label: '权限档', value: 'ask' }
      ])
    )
    expect(entry?.overview?.some((o) => o.label === '根外')).toBe(false)
    expect(insp.detail(entry!.seq)?.blocks[0]?.content).toBe('appr-test-1')

    insp.approvalAsked(asked({ outsideRoots: true }))
    expect(insp.entries().at(-1)?.overview).toEqual(expect.arrayContaining([{ label: '根外', value: '是' }]))
  })

  it('approvalDecided：九个裁决词全映射成呈现文案，未知词回退原词', () => {
    const insp = newInspector()
    const words: Array<[string, string]> = [
      ['plan', '拦截（计划模式）'],
      ['auto', '放行（auto 档）'],
      ['autonomous', '放行（自主档）'],
      ['always-workspace', '放行（工作区规则）'],
      ['user-allow', '用户允许'],
      ['user-deny', '用户拒绝'],
      ['always-workspace-user', '用户允许并记工作区规则'],
      ['aborted', '中止'],
      ['settled', '收尾']
    ]
    for (const [verdict, label] of words) {
      insp.approvalDecided({ toolName: 'bash', verdict })
      const entry = insp.entries().at(-1)
      expect(entry?.kind).toBe('approval.decided')
      expect(entry?.title).toContain(label)
      expect(entry?.overview).toEqual(expect.arrayContaining([{ label: '裁决', value: label }]))
    }
    insp.approvalDecided({ toolName: 'bash', verdict: 'future-word' })
    expect(insp.entries().at(-1)?.title).toContain('future-word')
  })

  it('配对与 reason：asked→decided 同 requestId 可在详情块对账；reason 截 120；快路无 requestId 无详情', () => {
    const insp = newInspector()
    insp.approvalAsked(asked({ requestId: 'appr-pair-9' }))
    insp.approvalDecided({ toolName: 'write', verdict: 'user-deny', requestId: 'appr-pair-9', reason: '用户拒绝了本次操作' })
    const [askedEntry, decidedEntry] = insp.entries().slice(-2)
    expect(insp.detail(askedEntry.seq)?.blocks[0]?.content).toBe('appr-pair-9')
    expect(insp.detail(decidedEntry.seq)?.blocks[0]?.content).toBe('appr-pair-9')
    expect(decidedEntry.overview).toEqual(expect.arrayContaining([{ label: '原因', value: '用户拒绝了本次操作' }]))

    insp.approvalDecided({ toolName: 'write', verdict: 'auto' })
    const fast = insp.entries().at(-1)
    expect(fast?.hasDetail).toBe(false)
    expect(insp.detail(fast!.seq)?.blocks).toEqual([])

    insp.approvalDecided({ toolName: 'write', verdict: 'user-deny', reason: 'x'.repeat(200) })
    expect(insp.entries().at(-1)?.overview?.find((o) => o.label === '原因')?.value.length).toBe(120)
  })
})

describe('SessionInspector 轨迹图字段', () => {
  it('工具条目带调用标识与参数摘要：并行同名工具可由 callId 区分，标签位不外溢', () => {
    const insp = newInspector()
    insp.toolStarted('read', { path: 'a.ts' }, { callId: 'call-1', summary: 'read(a.ts)' })
    const entry = insp.entries().at(-1)!
    expect(entry.overview).toEqual([
      { label: '调用', value: 'read(a.ts)' },
      { label: '调用标识', value: 'call-1' }
    ])
    // 老调用方（不带 info）保持原来的无概览形状，不写空键
    insp.toolStarted('read', { path: 'b.ts' })
    expect(insp.entries().at(-1)?.overview).toBeUndefined()
  })

  it('轮终概览带思考/正文/工具调用规模，供轨迹图节点副标题直接读', () => {
    const insp = newInspector()
    insp.turnCompleted({
      model: 'm',
      provider: 'p',
      api: 'openai-completions',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: '想了一下' },
        { type: 'text', text: '先说一句' },
        { type: 'toolCall' },
        { type: 'toolCall' }
      ],
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0 } }
    })
    const overview = insp.entries().at(-1)!.overview ?? []
    expect(overview).toEqual(
      expect.arrayContaining([
        { label: '思考', value: '4 字符' },
        { label: '正文', value: '4 字符' },
        { label: '工具调用', value: '2' }
      ])
    )
  })
})
