/** 直播与历史消费同一工具结果，截取方向与换行合同各自独立。 */
import { expect, it } from 'vitest'
import { summarizeToolResult, tailToolResult, toChatMessages } from '../../../src/host/runtime/message-projection'

it('工具直播保留最新行，完成摘要仍从开头取单行', () => {
  const text = `开始\n${'中间输出\n'.repeat(501)}最近一行\n最后一行\n`
  const result = { content: [{ type: 'text', text }] }

  const tail = tailToolResult(result)
  expect(tail).toHaveLength(2000)
  expect(tail).toMatch(/最近一行\n最后一行$/)
  expect(tail).not.toContain('开始')

  const summary = summarizeToolResult(result)
  expect(summary).toHaveLength(201)
  expect(summary).toMatch(/^开始 中间输出.*…$/)
  expect(summary).not.toContain('最近一行')
})

it('工具直播左边界跳过被截断的 emoji 并保留能完整容纳的 emoji', () => {
  const tail = '字'.repeat(1999)
  expect(tailToolResult({ content: [{ type: 'text', text: `🙂${tail}` }] })).toBe(tail)
  const fitted = `🙂${tail.slice(1)}`
  expect(tailToolResult({ content: [{ type: 'text', text: `旧${fitted}` }] })).toBe(fitted)
})

it('合成回合途中经 steer 合流的结算通知合并进该回合 origin（首段与跨轮均不丢名字）', () => {
  const projected = toChatMessages([
    {
      role: 'user',
      content: '[cogent:subagent] worker-a',
      timestamp: 10,
      subagentOrigin: { version: 1, userEntryId: 'u-1', turn: true, names: ['worker-a'], status: 'completed', summary: '报告A' }
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      api: 'openai-completions',
      provider: 'test',
      model: 'm',
      stopReason: 'toolUse',
      timestamp: 11
    },
    {
      role: 'user',
      content: '[cogent:subagent] worker-b',
      timestamp: 12,
      subagentOrigin: { version: 1, userEntryId: 'u-2', names: ['worker-b'], status: 'completed', summary: '报告B' }
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '汇总两个子智能体。' }],
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      api: 'openai-completions',
      provider: 'test',
      model: 'm',
      stopReason: 'stop',
      timestamp: 13
    }
  ])
  expect(projected).toHaveLength(2)
  expect(projected[0]?.origin).toEqual({
    kind: 'subagent',
    names: ['worker-a', 'worker-b'],
    status: 'completed',
    summary: '报告A；报告B'
  })
})
