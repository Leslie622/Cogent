/** 上下文触发入口的可访问用量标签与详情保持同源；悬浮卡的压缩按钮按预警带显隐。 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextIndicator } from '@/features/home/ContextIndicator'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { useEngineStore } from '@/stores/engine'

const initialChat = useChatStore.getState()
const initialEngine = useEngineStore.getState()
const session = { kind: 'chat' as const, chatId: 'context-usage' }
const contextWindow = 128_000
/** Host 报的压缩触发线 ≈ 0.872，预警带（触发线 − 0.15）起点 ≈ 0.722 */
const threshold = 1 - 16_384 / contextWindow

/** 悬浮卡数据来自 session.context，这里按用例改已用量 */
let tokens: number
let compactNow: ReturnType<typeof vi.fn<() => Promise<void>>>

beforeEach(() => {
  tokens = 40_000
  compactNow = vi.fn<() => Promise<void>>()
  useEngineStore.setState({ loaded: true, models: [{ id: 'model', name: '模型', provider: 'deepseek', reasoning: false, thinkingLevels: ['off'], contextWindow, maxTokens: 8192 }], keyConfigured: { deepseek: true }, defaultModelId: 'model', defaultProviderId: 'deepseek' })
  useChatStore.setState({ activeSessionId: session.chatId, compactNow,
    sessions: [{ id: session.chatId, title: '上下文', createdAt: 0, updatedAt: 0, selectionRevision: 1, selection: { model: { provider: 'deepseek', id: 'model' }, thinkingLevel: 'off' } }], bySession: { [session.chatId]: {
    ...emptyBucket(), runtime: { ...emptyBucket().runtime, appliedSelection: { selection: { model: { provider: 'deepseek', id: 'model' }, thinkingLevel: 'off' }, contextWindow, compactionThresholdRatio: threshold } }, messages: [{ id: 'answer', role: 'assistant', timestamp: 0, content: '回答', usage: { input: 39_000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 40_000 } }],
  } } })
  const context = () => ({
    sessionId: session.chatId, at: null, model: { provider: 'deepseek', id: 'model' }, contextWindow,
    tokens, counted: true, detail: 'live', turns: 1, compactionThreshold: threshold,
    parts: [{ kind: 'chat', tokens, items: [{ name: '第 1 轮', tokens, turn: 1 }] }],
    series: [{ id: 'answer', t: 0, tokens, window: contextWindow }], cache: null, cacheAverage: null
  })
  Object.defineProperty(window, 'cogent', {
    configurable: true,
    value: {
      engineRequest: (method: string) => Promise.resolve(method === 'session.context' ? context() : {}),
      onEngineEvent: () => () => {}
    }
  })
})

afterEach(() => {
  useChatStore.setState(initialChat, true)
  useEngineStore.setState(initialEngine, true)
})

const openCard = async () => {
  render(<ContextIndicator session={session} />)
  fireEvent.click(screen.getByRole('button', { name: '上下文窗口用量：31.25%' }))
  await waitFor(() => expect(screen.getByText('上下文容量')).toBeVisible())
}

describe('上下文用量入口', () => {
  it('菜单的下次模型或全局默认改变，圆环仍按本会话实际窗口计算', () => {
    useEngineStore.setState({ defaultModelId: 'other', models: [] })
    render(<ContextIndicator session={session} />)
    expect(screen.getByRole('button', { name: '上下文窗口用量：31.25%' })).toBeVisible()
  })

  it('实际模型已切换但还没有对应实报时显示待更新', () => {
    useChatStore.setState(state => ({ bySession: { [session.chatId]: { ...state.bySession[session.chatId]!,
      runtime: { ...state.bySession[session.chatId]!.runtime, contextPending: true } } } }))
    render(<ContextIndicator session={session} />)
    expect(screen.getByRole('button', { name: '上下文窗口用量：待更新' })).toBeVisible()
  })
  it('显示末轮占用比例，点击仍打开原用量详情', async () => {
    const { container } = render(<ContextIndicator session={session} />)
    expect(container.querySelector('.context-ring circle[pathLength]')).toHaveAttribute('stroke-dashoffset', '68.75')
    fireEvent.click(screen.getByRole('button', { name: '上下文窗口用量：31.25%' }))
    await waitFor(() => expect(screen.getByText('上下文容量')).toBeVisible())
    expect(screen.getAllByText('40K').length).toBeGreaterThan(0)
    expect(screen.getByText('128K token')).toBeVisible()
    expect(screen.queryByText(/自动压缩上下文/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '立即压缩上下文' })).not.toBeInTheDocument()
  })

  it('超过容量时用量比例止于100%', () => {
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [session.chatId]: {
      ...state.bySession[session.chatId]!, runtime: { ...state.bySession[session.chatId]!.runtime, contextLive: { input: 160_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 160_000 } },
    } } }))
    render(<ContextIndicator session={session} />)
    expect(screen.getByRole('button', { name: '上下文窗口用量：100.00%' })).toBeVisible()
  })

  it('没进预警带时悬浮卡不出「压缩上下文」', async () => {
    await openCard()
    expect(screen.queryByRole('button', { name: '压缩上下文' })).not.toBeInTheDocument()
  })

  it('进入预警带（触发线 − 0.15）才出现，是次级小按钮，点击触发压缩', async () => {
    tokens = Math.round(contextWindow * 0.78)
    await openCard()
    const button = screen.getByRole('button', { name: '压缩上下文' })
    expect(button).toHaveClass('border-border')
    expect(button).not.toHaveClass('bg-primary')
    expect(button).not.toHaveClass('w-full')
    fireEvent.click(button)
    expect(compactNow).toHaveBeenCalledTimes(1)
  })

  it('达到触发线后按钮转为警示色', async () => {
    tokens = Math.round(contextWindow * 0.94)
    await openCard()
    expect(screen.getByRole('button', { name: '压缩上下文' })).toHaveClass('bg-destructive/10')
  })

  it('子智能体用量单列（子会话座）：悬浮卡给全会话合计的次数与 token，不计入上方占用', async () => {
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [session.chatId]: {
      ...state.bySession[session.chatId]!, messages: [
        { id: 'answer', role: 'assistant', timestamp: 0, content: '回答', usage: { input: 39_000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 40_000,
          subagents: { calls: 1, input: 8000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 9000 } } },
        { id: 'answer-2', role: 'assistant', timestamp: 1, content: '后续', usage: { input: 10_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 10_500,
          subagents: { calls: 2, input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 3000 } } }
      ]
    } } }))
    render(<ContextIndicator session={session} />)
    // 占用仍按末条回答自己的 token（10.5K / 128K）：子会话的 12K 不进本会话上下文
    expect(screen.getByRole('button', { name: '上下文窗口用量：8.20%' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /上下文窗口用量/ }))
    await waitFor(() => expect(screen.getByText('上下文容量')).toBeVisible())
    expect(screen.getByText('3 次 · 12K')).toBeVisible()
  })
})
