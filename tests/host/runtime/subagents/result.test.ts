/**
 * 结果回传的纯逻辑（docs/计划/子会话座实现.md §3.7）：字节上限截断、报告选取、结算通知正文。
 * 进入父上下文的每条路径都套框架——这里钉住四道防线里的框架、缩进、说明句与用量块。
 */
import { describe, expect, it } from 'vitest'
import type { SubagentUsage } from '../../../../src/protocol'
import type { ActivationOutcome } from '../../../../src/host/runtime/subagents/activation'
import {
  lostNames,
  MAX_RESULT_BYTES,
  resolveReport,
  settlementBody,
  toSummary,
  truncateToBytes
} from '../../../../src/host/runtime/subagents/result'

const SOURCE = { name: 'reviewer', type: 'general', childSessionId: 'child-1' }

function outcome(overrides: Partial<ActivationOutcome> = {}): ActivationOutcome {
  return {
    stopReason: 'completed',
    text: '做完了，改动在 src/a.ts。',
    truncated: false,
    turns: 2,
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, totalCost: 0.001, totalCostFromProvider: true },
    durationMs: 4_000,
    error: undefined,
    endedWithMessage: false,
    ...overrides
  }
}

describe('truncateToBytes · 字节上限', () => {
  it('不超限时原样返回', () => {
    expect(truncateToBytes('短文本', 100)).toEqual({ text: '短文本', truncated: false })
  })

  it('超限时中部截断：头部按份额保留，结尾保住路径与建议，结果字节数不超上限', () => {
    const head = 'HEAD-'.repeat(2000)
    const tail = '-TAIL 结论与路径 src/x.ts'
    const { text, truncated } = truncateToBytes(`${head}${tail}`, 4_000)
    expect(truncated).toBe(true)
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4_000)
    expect(text.startsWith('HEAD-')).toBe(true)
    expect(text.endsWith(tail)).toBe(true)
    expect(text).toContain('报告过长')
  })

  it('切点落在码点边界：多字节与代理对不被劈开', () => {
    // 每个 emoji 占 4 字节（一对代理项）：预算切在中间时不能留下半个代理对
    const text = '😀'.repeat(5_000)
    const { text: cut } = truncateToBytes(text, 1_001)
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(1_001)
    // 逐码点遍历不遇到孤立代理项；转回字符串再编码，字节数一致
    expect([...cut].every((code) => !/^[\uD800-\uDFFF]$/.test(code))).toBe(true)
    expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut)
  })

  it('缺省上限与通知、续聊回执同值（120,000 字节）', () => {
    expect(MAX_RESULT_BYTES).toBe(120_000)
    const big = 'x'.repeat(MAX_RESULT_BYTES + 10)
    expect(truncateToBytes(big).truncated).toBe(true)
    expect(Buffer.byteLength(truncateToBytes(big).text, 'utf8')).toBeLessThanOrEqual(MAX_RESULT_BYTES)
  })
})

describe('resolveReport · 一次激活的模型可见报告', () => {
  it('完成态：只给框架与正文，不写「部分输出」说明；带名字指引与用量块', () => {
    const report = resolveReport(outcome(), SOURCE)
    expect(report.text).not.toContain('被停下之前')
    expect(report.text).toContain('[子会话回传]')
    expect(report.text).toContain(' 做完了，改动在 src/a.ts。')
    expect(report.text).toContain('name: reviewer（用 send_message 的 to 填这个名字可以继续指挥它）')
    expect(report.text).toContain('<usage>')
    expect(report.text).toContain('subagent_tokens: 150')
    expect(report.text).toContain('turns: 2')
    expect(report.text).toContain('duration_ms: 4000')
    expect(report.details).toMatchObject({ name: 'reviewer', type: 'general', childSessionId: 'child-1', status: 'completed', turns: 2, truncated: false })
    expect(report.usage).toEqual({ calls: 1, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, totalCost: 0.001, totalCostFromProvider: true })
  })

  it('没做完（失败/中止/超轮数/超时）：先声明是部分输出，状态如实投影', () => {
    for (const [stopReason, status] of [['error', 'failed'], ['cancelled', 'interrupted'], ['max_turns', 'max_turns'], ['inactivity', 'failed'], ['timeout', 'failed']] as const) {
      const report = resolveReport(outcome({ stopReason }), SOURCE)
      expect(report.text.startsWith('以下是被停下之前从子智能体取回的部分输出')).toBe(true)
      expect(report.details.status).toBe(status)
    }
  })

  it('空输出：完成态与未完成态的说明不同，不给空框架', () => {
    expect(resolveReport(outcome({ text: '' }), SOURCE).text).toContain('（子智能体已完成，但没有给出任何输出。）')
    expect(resolveReport(outcome({ text: '', stopReason: 'error' }), SOURCE).text).toContain('（子智能体没有留下任何输出。）')
  })

  it('输出被 token 上限截断时注明不完整（与字节截断分开报告）', () => {
    expect(resolveReport(outcome({ truncated: true }), SOURCE).text).toContain('结尾消息因输出上限被截断')
  })

  it('报告超字节上限：截断并注明，完整过程指回子会话', () => {
    const report = resolveReport(outcome({ text: 'y'.repeat(MAX_RESULT_BYTES + 5) }), SOURCE)
    expect(report.details.truncated).toBe(true)
    expect(report.text).toContain('报告过长')
    expect(Buffer.byteLength(report.details.truncated ? report.text : '', 'utf8')).toBeLessThan(MAX_RESULT_BYTES + 2_000)
  })

  it('失败的说明进 details.error', () => {
    expect(resolveReport(outcome({ stopReason: 'error', error: '鉴权失败' }), SOURCE).details.error).toBe('鉴权失败')
  })
})

describe('settlementBody · 结算通知正文', () => {
  it('正常完成并留下结尾：首行说清状态，随后是套框架的报告', () => {
    const body = settlementBody(outcome(), SOURCE)
    expect(body.startsWith('后台子智能体 reviewer 已完成。')).toBe(true)
    expect(body).toContain('它最后的消息：')
    expect(body).toContain('[子会话回传]')
  })

  it('最后动作是给父会话发消息：省略结尾，不重复', () => {
    expect(settlementBody(outcome({ endedWithMessage: true }), SOURCE)).toContain('它结束前刚给你发过消息，这里不再重复它的结尾。')
  })

  it('没有结尾消息：明说没有', () => {
    expect(settlementBody(outcome({ text: '' }), SOURCE)).toContain('它没有留下结尾消息。')
  })

  it('没启动起来（0 轮且失败）：带上失败原因', () => {
    const body = settlementBody(outcome({ stopReason: 'error', turns: 0, error: '鉴权失败' }), SOURCE)
    expect(body).toContain('这次激活没有启动起来：鉴权失败')
  })

  it('结尾被截断：注明不完整', () => {
    expect(settlementBody(outcome({ truncated: true }), SOURCE)).toContain('结尾消息不完整')
  })

  it('中止发起方分流：用户主动停止明确禁续跑/禁接管，智能体中止与外部中止措辞区分', () => {
    const byUser = settlementBody(outcome({ stopReason: 'cancelled', stopInitiator: 'user', text: '部分统计结果' }), SOURCE)
    expect(byUser.startsWith('后台子智能体 reviewer 已被用户主动停止，没有做完。')).toBe(true)
    expect(byUser).toContain('不要用 send_message 让它继续或重跑，也不要由你自己接手去执行它未完成的工作')
    expect(byUser).toContain('部分统计结果')

    const byUserEmpty = settlementBody(outcome({ stopReason: 'cancelled', stopInitiator: 'user', text: '' }), SOURCE)
    expect(byUserEmpty.startsWith('后台子智能体 reviewer 已被用户主动停止，没有做完。')).toBe(true)
    expect(byUserEmpty).toContain('不要用 send_message 让它继续或重跑')
    expect(byUserEmpty).toContain('它没有留下结尾消息。')

    const byModel = settlementBody(outcome({ stopReason: 'cancelled', stopInitiator: 'model', text: '' }), SOURCE)
    expect(byModel.startsWith('后台子智能体 reviewer 已被智能体中止，没有做完。')).toBe(true)
    expect(byModel).not.toContain('不要用 send_message 让它继续或重跑')

    const neutral = settlementBody(outcome({ stopReason: 'cancelled', text: '' }), SOURCE)
    expect(neutral.startsWith('后台子智能体 reviewer 被中止，没有做完。')).toBe(true)

    const timeoutBody = settlementBody(outcome({ stopReason: 'timeout', text: '' }), SOURCE)
    expect(timeoutBody.startsWith('后台子智能体 reviewer 已达运行时长上限被停下，没有做完。')).toBe(true)
  })
})

describe('用量与失联名', () => {
  it('toSummary：calls 单列，可选成本项保持缺省（没报告 ≠ 报告了 0）', () => {
    expect(toSummary(undefined, 0)).toEqual({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 })
    const usage: SubagentUsage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 }
    expect(toSummary(usage, 2)).toEqual({ calls: 2, input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 })
  })

  it('lostNames：只点失联的那些', () => {
    expect(lostNames([
      { name: 'a', status: 'lost' },
      { name: 'b', status: 'completed' },
      { name: 'c', status: 'lost' }
    ])).toEqual(['a', 'c'])
  })
})
