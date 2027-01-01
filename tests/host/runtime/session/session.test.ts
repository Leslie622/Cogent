/**
 * toChatMessages 单元测试（docs/模块/测试.md）—— pi 转录 → UI
 * ChatMessage 投影。重点钉保留式呈现的**呈现位**：压缩条在转录里插在切点
 * （下标在保留区之前），UI 投影按 timestamp 延迟落位（回归钉：压缩条
 * 不跳位）；另有相邻段合并与工具配对。
 * 与 compaction.test.ts（纯函数层）、tests/integration/compaction.test.ts
 * （重启回查黑盒）三层互补。
 */
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, SystemMessage, ToolResultMessage, Usage, UserMessage } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import type { CompactionBarSource } from '../../../../src/host/kernel/pi-session-factory'
import { toChatMessages } from '../../../../src/host/runtime/session/manager'
import { consumeHostOrigin, noteHostOrigin, type StreamingState, unnoteHostOrigin } from '../../../../src/host/runtime/session/state'

// ———— fixture 工厂 ————

let clock = 1_000
const tick = (): number => (clock += 10)

const usage = (n: number): Usage => ({
  input: n,
  output: n * 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: n * 3,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
})

const sysMsg = (text: string): SystemMessage => ({ role: 'system', content: text, timestamp: tick() })

const userMsg = (text: string, at?: number): UserMessage => ({ role: 'user', content: text, timestamp: at ?? tick() })

const assistantMsg = (text: string, at?: number): AssistantMessage => ({
  role: 'assistant',
  content: text === '' ? [] : [{ type: 'text', text }],
  api: 'openai-completions',
  provider: 'custom/mock',
  model: 'mock',
  usage: usage(1),
  stopReason: 'stop',
  timestamp: at ?? tick()
})

const toolResultMsg = (
  toolCallId: string,
  text: string,
  at: number,
  opts?: { isError?: boolean; durationMs?: number; details?: { diff: string } }
): ToolResultMessage => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'read',
  content: [{ type: 'text', text }],
  isError: opts?.isError ?? false,
  details: opts?.details,
  durationMs: opts?.durationMs,
  timestamp: at
})

/** 压缩条（pi 原生形状：summary / tokensBefore / timestamp） */
const barMsg = (summary: string, at: number): AgentMessage => ({
  role: 'compactionSummary',
  summary,
  tokensBefore: 100,
  timestamp: at
})

describe('toChatMessages 基础投影', () => {
  it('user/assistant 直投 + system/toolResult 不单独成条', () => {
    const messages: AgentMessage[] = [
      sysMsg('lead'),
      userMsg('q'),
      assistantMsg('a'),
      toolResultMsg('t1', 'result', tick())
    ]
    const out = toChatMessages(messages)
    expect(out.map((m) => `${m.role}:${m.content}`)).toEqual(['user:q', 'assistant:a'])
    expect(out[0].id).toBe('u-0')
    expect(out[1].id).toBe('a-1') // 位置式 id（N = result.length）
  })

  it('user 多内容块拼接文本；assistant thinking 块整段挂 thinking', () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'he' }, { type: 'text', text: 'llo' }], timestamp: tick() },
      {
        ...assistantMsg(''),
        content: [
          { type: 'thinking', thinking: 'let me think' },
          { type: 'text', text: 'answer' }
        ],
        timestamp: tick()
      }
    ]
    const out = toChatMessages(messages)
    expect(out[0].content).toBe('hello')
    expect(out[1].thinking).toBe('let me think')
    expect(out[1].content).toBe('answer')
  })

  it('工具调用配对：状态/结果摘要/起止重建/diff，与转录顺序无关（按 callId）', () => {
    const at = tick()
    const messages: AgentMessage[] = [
      userMsg('go'),
      {
        ...assistantMsg(''),
        content: [{ type: 'toolCall', id: 'call-9', name: 'edit', arguments: { path: 'a.ts' } }],
        timestamp: tick()
      },
      // 同名工具两条结果（另一条无主）：只配对 callId 命中的
      toolResultMsg('call-9', 'done', at, { durationMs: 40, details: { diff: '+1' } }),
      toolResultMsg('call-x', 'orphan', tick())
    ]
    const out = toChatMessages(messages)
    const assistant = out.find((m) => m.role === 'assistant')
    const call = assistant?.toolCalls?.[0]
    expect(call).toMatchObject({
      callId: 'call-9',
      name: 'edit',
      kind: 'edit',
      status: 'ok',
      resultSummary: 'done',
      diff: '+1',
      endedAt: at,
      startedAt: at - 40 // durationMs 反推
    })
    expect(assistant?.toolCalls).toHaveLength(1)
    // 工具段无正文无思考 → 消息本体不落（只有卡）
    expect(assistant?.content).toBe('')
  })

  it('isError 结果 → status error', () => {
    const at = tick()
    const messages: AgentMessage[] = [
      userMsg('go'),
      {
        ...assistantMsg(''),
        content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'x' } }],
        timestamp: tick()
      },
      toolResultMsg('c1', 'boom', at, { isError: true })
    ]
    const out = toChatMessages(messages)
    expect(out.find((m) => m.role === 'assistant')?.toolCalls?.[0]?.status).toBe('error')
  })
})

describe('toChatMessages 相邻段合并（R6③ 续写的历史投影形态）', () => {
  it('带结构化 continue 来源的指令泡不单独成条，截断段与续写段并回一条（正文/思考/账目累加）', () => {
    const continueMsg = { ...userMsg('[cogent:continue]', tick()), cogentHostOrigin: { version: 1 as const, kind: 'continue' as const } } as AgentMessage
    const messages: AgentMessage[] = [
      userMsg('写个故事'),
      { ...assistantMsg('前半段'), durationMs: 100, timestamp: tick() },
      continueMsg, // 引擎注入的续写指令（凭结构化来源跳过）
      { ...assistantMsg('后半段', tick()), usage: usage(5), durationMs: 50 }
    ]
    const out = toChatMessages(messages)
    expect(out).toHaveLength(2) // user + 合并后的一条 assistant
    const merged = out[1]
    expect(merged.content).toBe('前半段后半段')
    expect(merged.usage).toMatchObject({ input: 6, output: 12, totalTokens: 18 }) // 1+5
    expect(merged.durationMs).toBe(150)
  })

  it('普通用户输入 [cogent:continue] / [cogent:subagent] / [cogent:shell] / <system-reminder> 不带结构化来源时原样保留成泡', () => {
    const messages: AgentMessage[] = [
      userMsg('[cogent:continue] 这是用户粘贴的示例', tick()),
      assistantMsg('收到 1', tick()),
      userMsg('[cogent:subagent] 这是用户粘贴的子会话前缀', tick()),
      assistantMsg('收到 2', tick()),
      userMsg('[cogent:shell] 这是用户粘贴的 shell 前缀', tick()),
      assistantMsg('收到 3', tick()),
      userMsg('<system-reminder>示例正文</system-reminder>', tick()),
      assistantMsg('收到 4', tick())
    ]
    const out = toChatMessages(messages)
    const users = out.filter((m) => m.role === 'user').map((m) => m.content)
    expect(users).toEqual([
      '[cogent:continue] 这是用户粘贴的示例',
      '[cogent:subagent] 这是用户粘贴的子会话前缀',
      '[cogent:shell] 这是用户粘贴的 shell 前缀',
      '<system-reminder>示例正文</system-reminder>'
    ])
  })

  it('相邻门 = 双方都无工具卡：工具轮前后的文本段不许并', () => {
    const at = tick()
    const messages: AgentMessage[] = [
      userMsg('go'),
      assistantMsg('先说两句'),
      {
        ...assistantMsg(''),
        content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }],
        timestamp: tick()
      },
      toolResultMsg('c1', 'ok', at),
      assistantMsg('工具之后的正文')
    ]
    const out = toChatMessages(messages)
    const assistants = out.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(3) // 各自独立
  })
})

describe('toChatMessages 压缩条时间序落位（呈现位回归钉）', () => {
  it('转录里 bar 插在切点（保留区之前），投影延迟到首条更新消息之前 —— 呈现位 = 压缩发生的地方', () => {
    // 时间线：t1..t4 早于 bar(t100)（保留区被压缩前刚发生），t150/t160 晚于（压缩后新回合）
    const messages: AgentMessage[] = [
      sysMsg('lead'),
      userMsg('q1', 10),
      assistantMsg('a1', 20),
      barMsg('SUMMARY', 100), // 转录位置：切点（q2 之前）
      userMsg('q2', 30),
      assistantMsg('a2', 40),
      userMsg('q3', 150),
      assistantMsg('a3', 160)
    ]
    const out = toChatMessages(messages)
    // 期望 UI 序：q1 a1 q2 a2 [bar] q3 a3 —— bar 不在转录下标处（q2 前），在时间序处
    expect(out.map((m) => m.role + ':' + m.content)).toEqual([
      'user:q1',
      'assistant:a1',
      'user:q2',
      'assistant:a2',
      'compaction:SUMMARY',
      'user:q3',
      'assistant:a3'
    ])
    const bar = out[4]
    expect(bar.compaction).toEqual({ tokensBefore: 100 })
  })

  it('末尾 flush：压缩后无新回合的会话，bar 兜底落尾', () => {
    const messages: AgentMessage[] = [userMsg('q1', 10), assistantMsg('a1', 20), barMsg('S', 100)]
    const out = toChatMessages(messages)
    expect(out).toHaveLength(3)
    expect(out[2].role).toBe('compaction')
  })

  it('两条 bar 间无消息：先落旧保序（防御路径，正常流被刚压完守卫拦下）', () => {
    const messages: AgentMessage[] = [
      userMsg('q1', 10),
      barMsg('V1', 100),
      barMsg('V2', 200)
    ]
    const out = toChatMessages(messages)
    const bars = out.filter((m) => m.role === 'compaction')
    expect(bars.map((b) => b.content)).toEqual(['V1', 'V2'])
  })

  it('带 usage 的 bar（readPiTranscript 自 CompactionEntry 补挂）→ summaryUsage 投影；无 usage 缺省', () => {
    const withUsage: CompactionBarSource = {
      role: 'compactionSummary',
      summary: 'S',
      tokensBefore: 100,
      timestamp: 100,
      usage: usage(7)
    }
    const out = toChatMessages([userMsg('q', 10), withUsage, assistantMsg('a', 150)])
    const bar = out.find((m) => m.role === 'compaction')
    // summaryUsage = pi Usage 投影（与 compaction.completed 事件侧同源）；
    // toMatchObject 只钉有效字段（fixture 未带 reasoning → 投影为缺省键）
    expect(bar?.compaction?.summaryUsage).toMatchObject({ input: 7, output: 14, totalTokens: 21, totalCost: 0 })
    expect(bar?.compaction?.tokensAfter).toBeUndefined()
    // 无 usage（pi 树原生形状）→ summaryUsage 缺省，兼容旧会话
    const plain = toChatMessages([userMsg('q', 10), barMsg('S2', 100), assistantMsg('a', 150)])
    expect(plain.find((m) => m.role === 'compaction')?.compaction).toEqual({ tokensBefore: 100 })
  })

  it('未等出助手回复的合成回合不会把 origin 串到后续普通用户回合，takeHostPrefix 携带的用量不丢失', () => {
    const notice = (text: string, subagentOrigin: Record<string, unknown>, at: number) => ({
      role: 'user' as const,
      content: text,
      timestamp: at,
      subagentOrigin
    }) as AgentMessage
    const out = toChatMessages([
      notice('[cogent:subagent] aborted turn', { version: 1, turn: true, names: ['scout-a'] }, 10),
      notice('[cogent:subagent] prefix usage', { version: 1, names: ['scout-b'], usage: { calls: 1, input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5 } }, 20),
      userMsg('正常提问', 30),
      assistantMsg('正常回答', 40),
      notice('[cogent:subagent] steer usage', { version: 1, names: ['scout-c'], usage: { calls: 1, input: 4, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 5 } }, 50),
      assistantMsg('合流回答', 60)
    ])
    expect(out.map((m) => `${m.role}:${m.content}`)).toEqual(['user:正常提问', 'assistant:正常回答', 'assistant:合流回答'])
    expect(out[1].origin).toBeUndefined()
    expect(out[1].usage?.subagents).toMatchObject({ calls: 1, totalTokens: 5 })
    // 首条 assistant 消费后 pendingUsage 必须清零，第二条只带自己的 scout-c 用量
    expect(out[2].usage?.subagents).toMatchObject({ calls: 1, totalTokens: 5 })
  })

  it('hostOrigins 按正文 FIFO 队列登记与消费：同文消息不互覆盖，拒收仅回滚队尾', () => {
    const run = {} as StreamingState
    const sameText = '[cogent:subagent] 相同提示正文'
    noteHostOrigin(run, sameText, { names: ['worker-a'], status: 'completed' })
    noteHostOrigin(run, sameText, null)
    noteHostOrigin(run, sameText, { names: ['worker-b'], status: 'failed' })
    // 模拟最末一条 steer 被拒：只撤回队尾 worker-b，不伤前面两条
    unnoteHostOrigin(run, sameText)

    expect(consumeHostOrigin(run, sameText)).toEqual({ found: true, origin: { names: ['worker-a'], status: 'completed' } })
    expect(consumeHostOrigin(run, sameText)).toEqual({ found: true })
    expect(consumeHostOrigin(run, sameText)).toEqual({ found: false })
  })
})
