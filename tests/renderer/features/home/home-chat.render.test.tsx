/** HomeChat 保留流内工作状态业务源；滚动跟随不能决定它的生命周期。 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, EngineEvent } from '@/env.d'
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical'
import { bindEngineEvents, emptyBucket, useChatStore } from '@/stores/chat'
import { useEngineStore } from '@/stores/engine'
import { useHomeStore } from '@/stores/home'
import { useProjectStore } from '@/stores/project'
import { HomeChat } from '@/features/home/HomeChat'
import { useAttachmentStore, EMPTY_DRAFT } from '@/stores/attachments'

// 回合用例只验证 store 和视图，声音由通知专项覆盖。
vi.mock('@/lib/notify', async (load) => ({
  ...await load<typeof import('@/lib/notify')>(),
  notifyEvent: vi.fn()
}))

vi.mock('@/lib/theme/content-theme', () => ({ useContentTheme: () => ({}) }))
vi.mock('@/features/home/ConversationIndex', () => ({ ConversationIndex: () => null }))
vi.mock('@/features/home/ContextIndicator', () => ({ ContextIndicator: () => null }))
vi.mock('@/features/home/ModelMenu', () => ({ ModelMenu: () => null }))
vi.mock('@/features/home/PermissionMenu', () => ({ PermissionMenu: () => null }))
vi.mock('@/features/home/composer/PlanToggle', () => ({ PlanToggle: () => null }))
vi.mock('@/features/home/ProjectPicker', () => ({ ProjectPicker: () => null }))
vi.mock('@/features/home/panels/ApprovalPanel', () => ({ ApprovalPanel: () => null }))
vi.mock('@/features/home/panels/QuestionPanel', () => ({ QuestionPanel: () => null }))
vi.mock('@/features/home/panels/PlanPanel', () => ({ PlanPanel: () => null }))

const SID = 'slot-session'
const initialChat = { ...useChatStore.getState() }
const initialHome = { ...useHomeStore.getState() }
const initialProject = { ...useProjectStore.getState() }
const initialEngine = { ...useEngineStore.getState() }

const user: ChatMessage = { id: 'u1', role: 'user', content: '问题', timestamp: 1_000 }
const streaming: ChatMessage = { id: 'streaming', placeholder: true, role: 'assistant', content: '回答中', timestamp: 1_100 }
const completed: ChatMessage = { id: 'a1', role: 'assistant', content: '回答完成', timestamp: 1_100 }
const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element>; disconnected: boolean }> = []
const handlers = new Set<(event: EngineEvent) => void>()
const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>()
const previousCogent = window.cogent
let unbind: () => void
const emit = (event: EngineEvent): void => { for (const handler of handlers) handler(event) }

beforeEach(() => {
  useAttachmentStore.setState({ drafts: { [`chat-${SID}`]: { ...EMPTY_DRAFT, loaded: true } } })
  observers.length = 0
  engineRequest.mockReset().mockImplementation((method) => Promise.resolve(method === 'agent.abort' ? { aborted: true } : []))
  window.cogent = {
    ...previousCogent,
    engineRequest,
    onEngineEvent: (handler) => { handlers.add(handler); return () => { handlers.delete(handler) } }
  } as typeof window.cogent
  vi.stubGlobal('ResizeObserver', class {
    entry: (typeof observers)[number]
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: new Set(), disconnected: false }
      observers.push(this.entry)
    }
    observe(target: Element) { this.entry.targets.add(target) }
    unobserve(target: Element) { this.entry.targets.delete(target) }
    disconnect() { this.entry.disconnected = true }
  })
  useChatStore.setState(initialChat, true)
  useHomeStore.setState(initialHome, true)
  useProjectStore.setState(initialProject, true)
  useEngineStore.setState(initialEngine, true)
  useEngineStore.setState({ loaded: true, defaultModelId: 'test', defaultProviderId: 'custom/test',
    models: [{ id: 'test', provider: 'custom/test', name: 'test', reasoning: false, thinkingLevels: ['off'], contextWindow: 128000, maxTokens: 4096 }],
    keyConfigured: { 'custom/test': true } })
  useHomeStore.setState({ session: { kind: 'chat', chatId: SID } })
  useChatStore.setState({
    activeSessionId: SID,
    sessions: [{ id: SID, title: '工作槽', createdAt: 1_000, updatedAt: 1_100, selectionRevision: 1,
      selection: { model: { id: 'test', provider: 'custom/test' }, thinkingLevel: 'off' } }],
    bySession: {
      [SID]: {
        ...emptyBucket(), historyLoaded: true,
        messages: [user, streaming],
        runtime: { ...emptyBucket().runtime, running: true }
      }
    }
  })
  unbind = bindEngineEvents()
})
afterEach(() => {
  unbind()
  handlers.clear()
  window.cogent = previousCogent
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** 保留真实组件与 observer 接线，只注入 jsdom 缺失的溢出几何。
 *  几何注入的是库的内容槽：跟随控制器观察并量它的下沿；role=log 的消息列
 *  是它的内层（输入卡停靠在两者之间之后），不是同一个节点。 */
function overflowWorkingLine(container: HTMLElement) {
  const root = container.querySelector<HTMLElement>('[data-slot="message-scroller"]')!
  const viewport = screen.getByRole('region')
  const content = container.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')!
  const source = container.querySelector<HTMLElement>('[data-slot="live-working-line-source"]')!
  let scrollTop = 400
  Object.defineProperties(viewport, {
    scrollHeight: { configurable: true, get: () => 1_000 },
    clientHeight: { configurable: true, get: () => 600 },
    scrollTop: { configurable: true, get: () => scrollTop, set: (next: number) => { scrollTop = Math.max(0, Math.min(next, 400)) } },
  })
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600))
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600))
  vi.spyOn(content, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -400, 800, 1_000))
  vi.spyOn(source, 'getBoundingClientRect').mockReturnValue(new DOMRect(64, 556, 712, 20))
  // 跟随定位量的是工作行与它的占位槽（都在 live 源的内层）：尾距 = 内容槽下沿 −
  // 槽下沿，行高取工作行自身。只给源注入矩形时行高为 0，恒走短内容分支。
  const row = source.querySelector<HTMLElement>('[data-slot="message-scroller-pinned-row"]')!
  vi.spyOn(row.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(64, 576, 712, 0))
  vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(64, 556, 712, 20))
  act(() => {
    for (const observer of observers.filter((entry) => !entry.disconnected && entry.targets.has(content))) {
      observer.callback([], {} as ResizeObserver)
    }
  })
  // 几何必须真的把工作行推入跟随定位；否则下面各项在短内容路径上也会空过。
  expect(row.style.position).toBe('fixed')
  expect(root.querySelector('[data-slot="message-scroller-decoration"]')).toBeNull()
  expect(source.style.opacity).toBe('')
  expect(screen.getAllByText('工作中')).toHaveLength(1)
  expect(source.closest('[aria-hidden="true"]')).toBeNull()
  expect(screen.getAllByText('工作中').filter((node) => node.closest('[aria-hidden="true"]') === null)).toHaveLength(1)
  return { source }
}

describe('带附件的用户消息', () => {
  it('与上一回合多留一档垂直间距（2026-12-08 用户反馈）', () => {
    const attached: ChatMessage = {
      id: 'u-att', role: 'user', content: '分析发票', timestamp: 1_200,
      attachments: [{ id: 'att-1', name: '发票.pdf', size: 1024, mime: 'application/pdf', sha256: 'x' }]
    }
    useChatStore.setState((state) => ({ bySession: { ...state.bySession, [SID]: {
      ...state.bySession[SID]!, historyLoaded: true, messages: [completed, attached], runtime: { ...emptyBucket().runtime }
    } } }))
    const { container } = render(<HomeChat />)
    expect(container.querySelector('[data-search-message="u-att"]')).toHaveClass('mt-3')
  })
})

describe('HomeChat 挂起交互终态恢复', () => {
  it.each(['completed', 'aborted', 'error'] as const)('%s 后解除提问/计划面板对输入框的占用', (outcome) => {
    useChatStore.setState(state => ({ bySession: { ...state.bySession, [SID]: {
      ...state.bySession[SID]!,
      pendingQuestions: [{ requestId: 'question', questions: [{ question: '继续吗', options: [{ label: '继续' }] }] }],
      pendingPlans: [{ requestId: 'plan', plan: '执行计划' }],
      runtime: { ...state.bySession[SID]!.runtime, runId: 'pending-run' }
    } } }))
    render(<HomeChat />)
    expect(screen.queryByRole('textbox', { name: '聊天输入框' })).toBeNull()
    act(() => {
      if (outcome === 'completed') emit({ method: 'run.completed', params: { sessionId: SID, runId: 'pending-run', messages: [] } })
      else emit({ method: 'run.failed', params: { sessionId: SID, runId: 'pending-run', reason: outcome, message: '结束', messages: [] } })
    })
    expect(screen.getByRole('textbox', { name: '聊天输入框' })).toBeInTheDocument()
  })
})

describe('HomeChat 输入卡停靠', () => {
  const slots = (container: HTMLElement) => ({
    root: container.querySelector<HTMLElement>('[data-slot="message-scroller"]')!,
    viewport: container.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')!,
    dock: container.querySelector<HTMLElement>('[data-slot="chat-dock"]'),
    button: container.querySelector<HTMLElement>('[data-slot="message-scroller-button"]')!,
  })

  it('输入卡停在滚动内容末尾、视口退出底部渐隐，回底圆钮随停靠层', () => {
    const { container } = render(<HomeChat />)
    const { viewport, dock, button } = slots(container)
    const textbox = screen.getByRole('textbox', { name: '聊天输入框' })
    expect(dock).not.toBeNull()
    expect(viewport.contains(textbox)).toBe(true)
    expect(dock!.contains(textbox)).toBe(true)
    // 停靠层是内容流里的最后一个布局节点，其后只剩库的隐藏 spacer
    const next = dock!.nextElementSibling
    expect(next === null || next.hasAttribute('hidden')).toBe(true)
    expect(dock!.contains(button)).toBe(true)
    expect(viewport.hasAttribute('data-chat-dock')).toBe(true)
  })

  it('面板占位时输入卡卸载、停靠与视口标记撤销，回底圆钮回到滚动根', () => {
    useChatStore.setState(state => ({ bySession: { ...state.bySession, [SID]: {
      ...state.bySession[SID]!,
      pendingQuestions: [{ requestId: 'question', questions: [{ question: '继续吗', options: [{ label: '继续' }] }] }],
    } } }))
    const { container } = render(<HomeChat />)
    const { root, viewport, dock, button } = slots(container)
    expect(screen.queryByRole('textbox', { name: '聊天输入框' })).toBeNull()
    expect(dock).toBeNull()
    expect(viewport.hasAttribute('data-chat-dock')).toBe(false)
    expect(viewport.contains(button)).toBe(false)
    expect(root.contains(button)).toBe(true)
  })
})

describe('HomeChat 流内 live 工作状态', () => {
  it('短内容的工作状态在正文末尾保留唯一可访问源，不装配 root sibling', () => {
    const { container } = render(<HomeChat />)
    expect(screen.getAllByText('工作中')).toHaveLength(1)
    const source = container.querySelector('[data-slot="live-working-line-source"]')!
    expect(source).not.toBeNull()
    // log 语义只到消息列：工作行在列内，停靠的输入卡不落进 live region。
    const log = screen.getByRole('log')
    expect(log.contains(source)).toBe(true)
    expect(log.closest('[data-slot="message-scroller-content"]')).not.toBeNull()
    expect(screen.getByRole('textbox', { name: '聊天输入框' }).closest('[role="log"]')).toBeNull()
    expect(source.parentElement?.lastElementChild).toBe(source)
    expect(source.closest('[aria-hidden="true"]')).toBeNull()
    expect(source.querySelector('[data-slot="trace-title"]')?.textContent).toBe('工作中')
    expect(container.querySelector('[data-slot="live-working-slot"]')).toBeNull()
  })

  it('上翻和回底不卸载流内源，阅读意图不改 scrollTop', () => {
    const { container } = render(<HomeChat />)
    const viewport = screen.getByRole('region')
    const source = container.querySelector('[data-slot="live-working-line-source"]')!
    let top = 120
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, get: () => 1_000 },
      clientHeight: { configurable: true, get: () => 600 },
      scrollTop: { configurable: true, get: () => top, set: (next: number) => { top = next } },
    })
    fireEvent.wheel(viewport, { deltaY: -10 })
    expect(container.querySelector('[data-slot="live-working-line-source"]')).toBe(source)
    expect(source.closest('[aria-hidden="true"]')).toBeNull()
    expect(viewport.scrollTop).toBe(120)
    act(() => {
      viewport.scrollTop = 400
      fireEvent.scroll(viewport)
    })
    expect(container.querySelector('[data-slot="live-working-line-source"]')).toBe(source)
    expect(screen.getAllByText('工作中')).toHaveLength(1)
  })

  it.each([
    ['done', { running: false, lastRunOutcome: 'completed' }, 'completed', '用时 0.10 秒'],
    ['stopped', { running: false, stopping: false, lastRunOutcome: 'stopped' }, 'stopped', '已停止'],
    ['failed', { running: false, lastRunOutcome: 'failed', lastError: '请求失败' }, 'failed', '出错了'],
  ] as const)('live → %s 同批终态只由流内 RunTrace 接棒', (_phase, runtime, outcome, terminalText) => {
    const { container } = render(<HomeChat />)
    const live = overflowWorkingLine(container)
    act(() => { useChatStore.setState({
      bySession: {
        [SID]: {
          ...emptyBucket(), historyLoaded: true,
          messages: [user, completed],
          turnOutcomes: { [user.id]: outcome },
          runtime: { ...emptyBucket().runtime, ...runtime }
        }
      }
    }) })
    expect(container.querySelector('[data-slot="live-working-line-source"]')).toBeNull()
    expect(container.querySelector('[data-slot="message-scroller-decoration"]')).toBeNull()
    expect(live.source.isConnected).toBe(false)
    expect(live.source.style.opacity).toBe('')
    expect(screen.queryByText('工作中')).not.toBeInTheDocument()
    expect(screen.getByText(terminalText)).toBeInTheDocument()
  })

  it('切换活动会话时清理旧源，切回运行会话重新建立流内源', () => {
    const { container } = render(<HomeChat />)
    const source = container.querySelector('[data-slot="live-working-line-source"]')!
    const live = overflowWorkingLine(container)
    act(() => { useChatStore.setState({
      activeSessionId: 'other',
      sessions: [
        { id: SID, title: '工作槽', createdAt: 1_000, updatedAt: 1_100 },
        { id: 'other', title: '另一会话', createdAt: 2_000, updatedAt: 2_000 }
      ],
      bySession: {
        [SID]: useChatStore.getState().bySession[SID]!,
        other: { ...emptyBucket() }
      }
    }) })
    expect(container.querySelector('[data-slot="live-working-line-source"]')).toBeNull()
    expect(source.isConnected).toBe(false)
    expect(container.querySelector('[data-slot="message-scroller-decoration"]')).toBeNull()
    expect(live.source.style.opacity).toBe('')
    expect(screen.queryByText('工作中')).not.toBeInTheDocument()
    act(() => { useChatStore.setState({ activeSessionId: SID }) })
    const restored = container.querySelector('[data-slot="live-working-line-source"]')!
    expect(restored).not.toBeNull()
    expect(restored).not.toBe(source)
    expect(screen.getByRole('log').contains(restored)).toBe(true)
    const nextLive = overflowWorkingLine(container)
    expect(nextLive.source).not.toBe(live.source)
    expect(container.querySelectorAll('[data-slot="message-scroller-decoration"]')).toHaveLength(0)
  })
})

describe('HomeChat 的真实停止终态接线', () => {
  it('停止请求在途时唯一工作行显示正在停止，DOM 持续存在', async () => {
    const { container } = render(<HomeChat />)
    const live = overflowWorkingLine(container)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止' })); await Promise.resolve() })
    expect(container.querySelector('[data-slot="live-working-line-source"]')).toBe(live.source)
    expect(container.querySelector('[data-slot="message-scroller-decoration"]')).toBeNull()
    expect(screen.getAllByText('正在停止')).toHaveLength(1)
    expect(screen.getAllByText('正在停止').filter((node) => node.closest('[aria-hidden="true"]') === null)).toHaveLength(1)
    expect(screen.queryByText('工作中')).not.toBeInTheDocument()
    expect(useChatStore.getState().bySession[SID]!.runtime.running).toBe(true)
  })

  it('点击停止 → 未发布尾字 → 权威快照：清停止位后仍显示已停止，尾正文恰一份', async () => {
    const { container } = render(<HomeChat />)
    overflowWorkingLine(container)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止' })); await Promise.resolve() })
    expect(engineRequest).toHaveBeenCalledWith('agent.abort', { sessionId: SID })
    expect(useChatStore.getState().bySession[SID]!.runtime).toMatchObject({ running: true, stopping: true })
    act(() => {
      emit({ method: 'message.delta', params: { sessionId: SID, messageId: 'm', kind: 'text', delta: '尾' } })
      emit({ method: 'run.failed', params: {
        sessionId: SID, reason: 'aborted', message: '已停止',
        messages: [{ ...completed, content: '回答中尾' }]
      } })
    })
    expect(useChatStore.getState().bySession[SID]!.runtime).toMatchObject({
      running: false, stopping: false, lastRunOutcome: 'stopped', lastError: null
    })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    expect(screen.getAllByText('回答中尾')).toHaveLength(1)
    expect(screen.queryByText('工作中')).not.toBeInTheDocument()
    expect(container.querySelector('[data-slot="message-scroller-decoration"]')).toBeNull()
  })

  it('其他入口的中止无需本窗停止前置位，仍按引擎结果显示已停止', () => {
    render(<HomeChat />)
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [completed]
    } }) })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    expect(screen.getByText('回答完成')).toBeInTheDocument()
  })

  it('工具封段前后正文行同一 DOM 节点（组 key/段 key 双稳定，计划/正文衔接连续性修复）', () => {
    const { container } = render(<HomeChat />)
    const findRow = () =>
      [...container.querySelectorAll('[data-slot="message-scroller-item"]')].find((el) => el.textContent.includes('回答中'))!
    const el1 = findRow()
    // 封段 = 原项翻 placeholder 留在原位 + 工具卡随其后：正文行 DOM 不换，
    // 选区/渐显状态不丢（jsdom 下 React 重挂必换节点，同一引用即零重挂）
    act(() => { emit({ method: 'tool.started', params: { sessionId: SID, callId: 'c1', name: 'read', kind: 'read' } }) })
    expect(findRow()).toBe(el1)
    expect(el1.isConnected).toBe(true)
  })

  it('点过停止但收到真实 error，头条显示出错了并展开错误详情', async () => {
    render(<HomeChat />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止' })); await Promise.resolve() })
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'error', message: '真实连接故障', messages: [completed]
    } }) })
    expect(screen.getByText('出错了')).toBeInTheDocument()
    // 失败详情进回合头条折叠体（默认展开），不再只靠 toast
    expect(screen.getByText('真实连接故障')).toBeInTheDocument()
    expect(screen.queryByText('已停止')).not.toBeInTheDocument()
  })

  it('完成后操作报错不改成功回合，详情不进对话区（App 层 toast 呈现）', async () => {
    render(<HomeChat />)
    await act(async () => { emit({ method: 'run.completed', params: { sessionId: SID, messages: [completed] } }); await Promise.resolve() })
    engineRequest.mockRejectedValueOnce(new Error('手动压缩失败'))
    await act(async () => { await useChatStore.getState().compactNow() })
    expect(screen.getByText('用时 0.10 秒')).toBeInTheDocument()
    expect(screen.queryByText('手动压缩失败')).not.toBeInTheDocument()
    expect(screen.queryByText('出错了')).not.toBeInTheDocument()
  })

  it('A 在后台中止不改 B 的工作中，切回 A 才显示其停止结果', async () => {
    render(<HomeChat />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止' })); await Promise.resolve() })
    act(() => { useChatStore.setState((state) => ({
      activeSessionId: 'other',
      bySession: { ...state.bySession, other: {
        ...emptyBucket(), historyLoaded: true, messages: [{ ...user, id: 'other-u', content: 'B问题' }],
        runtime: { ...emptyBucket().runtime, running: true }
      } }
    })) })
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [completed]
    } }) })
    expect(screen.getByText('B问题')).toBeInTheDocument()
    expect(screen.getByText('工作中')).toBeInTheDocument()
    expect(screen.queryByText('已停止')).not.toBeInTheDocument()
    await act(async () => { await useChatStore.getState().selectSession(SID) })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    expect(screen.getByText('回答完成')).toBeInTheDocument()
    expect(screen.queryByText('工作中')).not.toBeInTheDocument()
  })
})

describe('HomeChat 回合结果跨后续消息保留', () => {
  it('首片前停止后发送你好并完成，原空回合仍显示已停止', async () => {
    useChatStore.setState((state) => ({
      bySession: { ...state.bySession, [SID]: { ...state.bySession[SID]!, messages: [user] } }
    }))
    render(<HomeChat />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止' })); await Promise.resolve() })
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: []
    } }) })
    expect(screen.getByText('已停止')).toBeInTheDocument()

    await act(async () => { await useChatStore.getState().submit('你好') })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    expect(screen.getByText('工作中')).toBeInTheDocument()
    act(() => { emit({ method: 'run.completed', params: {
      sessionId: SID, messages: [{ ...completed, id: 'next-answer', content: '你好，继续聊', timestamp: Date.now() }]
    } }) })
    expect(screen.getAllByText('已停止')).toHaveLength(1)
    expect(screen.getByText('你好，继续聊')).toBeInTheDocument()
    expect(screen.getAllByText(/^用时/)).toHaveLength(1)
  })

  it('半截文章停止后发送稍等一下，旧头不变用时且正文不重复', async () => {
    render(<HomeChat />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止' })); await Promise.resolve() })
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [{ ...completed, content: '半截文章，这不是' }]
    } }) })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    await act(async () => { await useChatStore.getState().submit('稍等一下') })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    expect(screen.queryByText(/^用时/)).not.toBeInTheDocument()
    expect(screen.getAllByText('半截文章，这不是')).toHaveLength(1)
    act(() => { emit({ method: 'run.completed', params: {
      sessionId: SID, messages: [{ ...completed, id: 'waiting-answer', content: '好，我等你', timestamp: Date.now() }]
    } }) })
    expect(screen.getAllByText('已停止')).toHaveLength(1)
    expect(screen.getAllByText('半截文章，这不是')).toHaveLength(1)
    expect(screen.getAllByText(/^用时/)).toHaveLength(1)
  })

  it('失败回合在下一条消息正常完成后仍保留出错了', async () => {
    render(<HomeChat />)
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'error', message: '真实故障', messages: []
    } }) })
    expect(screen.getByText('出错了')).toBeInTheDocument()
    await act(async () => { await useChatStore.getState().submit('再试一次') })
    expect(screen.getByText('出错了')).toBeInTheDocument()
    act(() => { emit({ method: 'run.completed', params: {
      sessionId: SID, messages: [{ ...completed, id: 'retry-answer', content: '新回答', timestamp: Date.now() }]
    } }) })
    expect(screen.getByText('出错了')).toBeInTheDocument()
    expect(screen.getByText('新回答')).toBeInTheDocument()
    expect(screen.getAllByText(/^用时/)).toHaveLength(1)
  })

  it('continue沿用同一user回合，live优先并由新终态更新结果', async () => {
    render(<HomeChat />)
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [{ ...completed, content: '旧前缀' }]
    } }) })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    await act(async () => { await useChatStore.getState().continueGeneration() })
    expect(screen.queryByText('已停止')).not.toBeInTheDocument()
    expect(screen.getByText('工作中')).toBeInTheDocument()
    act(() => { emit({ method: 'run.completed', params: {
      sessionId: SID, messages: [{ ...completed, content: '旧前缀与新尾部' }]
    } }) })
    expect(screen.queryByText('已停止')).not.toBeInTheDocument()
    expect(screen.getByText('旧前缀与新尾部')).toBeInTheDocument()
    expect(screen.getAllByText(/^用时/)).toHaveLength(1)
    await act(async () => { await useChatStore.getState().submit('下一问') })
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: []
    } }) })
    expect(screen.getAllByText('已停止')).toHaveLength(1)
    expect(screen.getAllByText(/^用时/)).toHaveLength(1)
    expect(screen.getByText('旧前缀与新尾部')).toBeInTheDocument()
  })

  it('未知历史回合不因新submit被拒绝而伪标失败', async () => {
    useChatStore.setState((state) => ({
      bySession: { ...state.bySession, [SID]: {
        ...emptyBucket(), historyLoaded: true, messages: [user, completed]
      } }
    }))
    render(<HomeChat />)
    expect(screen.getByText('用时 0.10 秒')).toBeInTheDocument()
    engineRequest.mockRejectedValueOnce(new Error('本次提交被拒绝'))
    await act(async () => {
      await expect(useChatStore.getState().submit('没有受理的新问题')).rejects.toThrow('本次提交被拒绝')
    })
    expect(screen.getByText('用时 0.10 秒')).toBeInTheDocument()
    expect(screen.queryByText('出错了')).not.toBeInTheDocument()
    expect(screen.queryByText('没有受理的新问题')).not.toBeInTheDocument()
    expect(screen.queryByText('本次提交被拒绝')).not.toBeInTheDocument()
  })

  it('相同提问文本的两个user回合分别保留自己的停止和完成结果', async () => {
    render(<HomeChat />)
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: []
    } }) })
    await act(async () => { await useChatStore.getState().submit(user.content) })
    act(() => { emit({ method: 'run.completed', params: {
      sessionId: SID, messages: [{ ...completed, id: 'same-question-answer', content: '第二次回答', timestamp: Date.now() }]
    } }) })
    expect(screen.getAllByText(user.content)).toHaveLength(2)
    expect(screen.getAllByText('已停止')).toHaveLength(1)
    expect(screen.getAllByText(/^用时/)).toHaveLength(1)
    expect(screen.getByText('第二次回答')).toBeInTheDocument()
  })

  it('同user的continue请求被拒绝后以本次失败更新回合结果', async () => {
    render(<HomeChat />)
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [{ ...completed, content: '保留的旧前缀' }]
    } }) })
    expect(screen.getByText('已停止')).toBeInTheDocument()
    engineRequest.mockRejectedValueOnce(new Error('本次续写被拒绝'))
    await act(async () => { await useChatStore.getState().continueGeneration() })
    expect(screen.queryByText('已停止')).not.toBeInTheDocument()
    expect(screen.getByText('出错了')).toBeInTheDocument()
    expect(screen.getByText('本次续写被拒绝')).toBeInTheDocument()
    expect(screen.getByText('保留的旧前缀')).toBeInTheDocument()
  })

  it('前导无user旧组不继承当前用户回合的停止结果', () => {
    useChatStore.setState((state) => ({
      bySession: { ...state.bySession, [SID]: {
        ...state.bySession[SID]!,
        messages: [{ ...completed, id: 'leading-answer', content: '前导历史回答' }, user, streaming]
      } }
    }))
    render(<HomeChat />)
    act(() => { emit({ method: 'run.failed', params: {
      sessionId: SID, reason: 'aborted', message: '已停止', messages: [completed]
    } }) })
    expect(screen.getAllByText('已停止')).toHaveLength(1)
    expect(screen.getByText('用时')).toBeInTheDocument()
    expect(screen.getByText('前导历史回答')).toBeInTheDocument()
  })
})

describe('HomeChat 提交回包与输入区身份', () => {
  const activeDraftId = (): string => {
    const current = useHomeStore.getState().session
    return current.kind === 'chat'
      ? (localStorage.getItem(`cogent.chat-draft.${current.chatId}`) ?? `chat-${current.chatId}`)
      : `new-${current.draftId ?? 'default'}`
  }
  const typeText = (text: string): void => {
    act(() => {
      useAttachmentStore.getState().setContent(activeDraftId(), text, [])
    })
  }
  const clickSend = (): void => {
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
  }
  const composerInput = (): HTMLElement => screen.getByRole('textbox', { name: '聊天输入框' })

  it('新聊天物化后沿用原草稿，受理期间继续输入也不丢字', async () => {
    settleInitialRun()
    const draftId = 'new-materializing'
    useHomeStore.setState({ session: { kind: 'new', draftId: 'materializing' } })
    useAttachmentStore.setState({ drafts: { [draftId]: { ...EMPTY_DRAFT, loaded: true } } })
    let finish!: (value: string | false) => void
    const pending = new Promise<string | false>((resolve) => { finish = resolve })
    useChatStore.setState({ submitInput: () => { useChatStore.setState({ activeSessionId: 'materialized' }); return pending } })
    render(<HomeChat />)
    typeText('第一次发送')
    clickSend()
    typeText('发送后继续写')
    await act(async () => { finish('materialized'); await Promise.resolve() })
    expect(useHomeStore.getState().session).toEqual({ kind: 'chat', chatId: 'materialized' })
    expect(composerInput().textContent).toBe('发送后继续写')
    expect(localStorage.getItem('cogent.chat-draft.materialized')).toBe(draftId)
  })
  function pendingSubmission() {
    let resolve!: (value: unknown) => void
    let reject!: (reason: Error) => void
    const promise = new Promise<unknown>((done, fail) => { resolve = done; reject = fail })
    engineRequest.mockImplementationOnce(() => promise)
    return { resolve, reject }
  }

  function settleInitialRun(): void {
    useChatStore.setState((state) => ({
      bySession: { ...state.bySession, [SID]: {
        ...state.bySession[SID]!, runtime: { ...emptyBucket().runtime }
      } }
    }))
  }

  it.each(['resolved', 'rejected'] as const)('停止后旧submit %s 不清掉用户后来重新编辑的同文草稿', async (settlement) => {
    settleInitialRun()
    render(<HomeChat />)
    typeText('本次问题')
    const old = pendingSubmission()
    clickSend()
    expect(engineRequest).toHaveBeenCalledWith('agent.submit', expect.objectContaining({ text: '本次问题' }))
    act(() => { emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } }) })
    typeText('另一个草稿')
    typeText('本次问题')
    await act(async () => {
      if (settlement === 'resolved') old.resolve({ accepted: true })
      else old.reject(new Error('过期提交拒绝'))
      await Promise.resolve()
    })
    expect(composerInput().textContent).toBe('本次问题')
    expect(screen.getByText('已停止')).toBeInTheDocument()
  })

  it('旧submit成功不能把用户已切换的新聊天视图翻回旧会话', async () => {
    settleInitialRun()
    render(<HomeChat />)
    typeText('旧会话问题')
    const old = pendingSubmission()
    clickSend()
    act(() => {
      emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } })
      useHomeStore.setState({ session: { kind: 'new' } })
    })
    await act(async () => { old.resolve({ accepted: true }); await Promise.resolve() })
    expect(useHomeStore.getState().session.kind).toBe('new')
    expect(composerInput().textContent).toBe('')
  })

  it('同文重发的新请求仍在途时，旧成功回包不能提前清新请求草稿', async () => {
    settleInitialRun()
    render(<HomeChat />)
    typeText('同一个问题')
    const first = pendingSubmission()
    clickSend()
    act(() => { emit({ method: 'run.failed', params: { sessionId: SID, reason: 'aborted', message: '已停止' } }) })
    const second = pendingSubmission()
    clickSend()
    await act(async () => { first.resolve({ accepted: true }); await Promise.resolve() })
    expect(composerInput().textContent).toBe('同一个问题')
    await act(async () => { second.resolve({ accepted: true }); await Promise.resolve() })
    expect(composerInput().textContent).toBe('')
  })

  it('当次submit受理会清原草稿，当次拒绝保留原文供重试', async () => {
    settleInitialRun()
    render(<HomeChat />)
    typeText('可重试问题')
    engineRequest.mockRejectedValueOnce(new Error('本次提交失败'))
    await act(async () => { clickSend(); await Promise.resolve() })
    expect(composerInput().textContent).toBe('可重试问题')
    await act(async () => { clickSend(); await Promise.resolve() })
    expect(composerInput().textContent).toBe('')
  })
})

describe('HomeChat /new 命令视图切换', () => {
  /** 真实 Lexical 键盘流：输入 / 唤出面板、选中 /new，视图与消息必须同时离开旧会话。 */
  it('/new 选中后清 activeSessionId，对话不再读旧会话', async () => {
    // 环境补丁：Lexical 选区提交需要 Range 布局方法，浮层键盘导航需要 matchMedia/scrollTo
    // （空态的 useIsDarkMode 会订阅系统明暗，桩要带 addEventListener/removeEventListener）
    const rect = { bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) }
    Range.prototype.getBoundingClientRect = (): DOMRect => rect
    Range.prototype.getClientRects = (): DOMRectList =>
      ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] })
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    Element.prototype.scrollTo = () => {}
    // 面板打开会拉 skills.list，缺省 mock 回 [] 会让 result.skills 为 undefined
    engineRequest.mockImplementation((method) =>
      Promise.resolve(method === 'skills.list' ? { skills: [] } : []))

    // 复位运行位但保留旧会话消息（与 settleInitialRun 同款，跨 describe 不可见故内联）
    useChatStore.setState((state) => ({
      bySession: { ...state.bySession, [SID]: {
        ...state.bySession[SID]!, runtime: { ...emptyBucket().runtime }
      } }
    }))
    render(<HomeChat />)
    expect(screen.getByText('问题')).toBeInTheDocument()

    const el = screen.getByRole('textbox', { name: '聊天输入框' })
    type Editorish = { update: (fn: () => void) => void }
    const editor = (el as HTMLElement & { __lexicalEditor?: Editorish }).__lexicalEditor
    if (editor === undefined) throw new Error('lexical editor not attached')
    // 冲刷挂载水合，避免与输入合并成一次 cogent-hydrate 提交
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    act(() => {
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const paragraph = $createParagraphNode()
        paragraph.append($createTextNode('/'))
        root.append(paragraph)
        paragraph.selectEnd()
      })
    })
    await act(async () => { await Promise.resolve() })
    expect(document.querySelector('[data-composer-suggestion-panel]')).not.toBeNull()
    // 候选面板自身带毛玻璃，不能渲染在同样带毛玻璃的输入卡内部（卡片成了模糊的采样边界，
    // 面板采不到卡片外面的消息）；应 portal 到卡片外侧的停靠槽，并挂上共享的浮层毛玻璃配方。
    const suggestionPanel = document.querySelector('[data-composer-suggestion-panel]') as HTMLElement
    expect(document.querySelector('[data-slot=input-group][data-variant=composer]')!.contains(suggestionPanel)).toBe(false)
    expect(document.querySelector('[data-slot=composer-suggestion-slot]')!.contains(suggestionPanel)).toBe(true)
    expect(suggestionPanel.classList.contains('popover-glass')).toBe(true)

    const newRow = screen.getByText('/new').closest('button') as HTMLElement
    fireEvent.mouseDown(newRow)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

    // 视图态与消息源同步离开旧会话：只翻 home 视图态不清 activeSessionId 会裂脑
    expect(useHomeStore.getState().session.kind).toBe('new')
    expect(useChatStore.getState().activeSessionId).toBeNull()
    expect(screen.queryByText('问题')).not.toBeInTheDocument()
    // 动作型命令删除触发词后草稿归零，不留 '/' 残字
    expect(el.textContent).toBe('')
  })
})

describe('HomeChat 悬停滑动装配（输入区工具行 / 截断动作条）', () => {
  const setRuntime = (runtime: Partial<ReturnType<typeof emptyBucket>['runtime']>) => {
    useChatStore.setState((state) => {
      const bucket = state.bySession[SID] ?? emptyBucket()
      return { bySession: { ...state.bySession, [SID]: { ...bucket, runtime: { ...bucket.runtime, ...runtime } } } }
    })
  }

  it('工具行左右两簇各一组：左簇胶囊挂在插件条上、附件钮是行；右簇挂在 composer-actions 上、发送钮是行', () => {
    setRuntime({ running: false })
    const { container } = render(<HomeChat />)
    // 权限钮 / 计划 chip / 上下文 / 模型在本文件被替身掉，各簇只剩一个真实行；结构接线照常可验
    const toolbar = container.querySelector<HTMLElement>('[data-slot="input-group-addon"][data-align="block-end"]')!
    expect(toolbar).toHaveClass('relative', 'isolate')
    expect(toolbar.firstElementChild).toHaveClass('hover-slide-pill')
    // 右簇嵌在插件条里：发送钮带 data-hover-slide 但归右簇容器（最近的 data-hover-slide-container）
    const ownRows = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-hover-slide]')].filter((row) => row.closest('[data-hover-slide-container]') === el)
    expect(ownRows(toolbar)).toHaveLength(1)
    expect(screen.getByRole('button', { name: '添加附件' })).toHaveAttribute('data-hover-slide')
    const actions = container.querySelector<HTMLElement>('.composer-actions')!
    expect(actions).toHaveClass('relative', 'isolate')
    expect(actions.firstElementChild).toHaveClass('hover-slide-pill')
    const send = ownRows(actions)
    expect(send).toHaveLength(1)
    expect(send[0]).toHaveAccessibleName(/发送/)
    expect(send[0]).toHaveClass('bg-foreground/85', 'hover:bg-foreground')
  })

  it('截断动作条：继续生成 / 立即压缩两钮一组，说明文字不是行', () => {
    setRuntime({ running: false, truncated: true })
    render(<HomeChat />)
    const group = screen.getByRole('button', { name: '继续生成' }).parentElement!
    expect(group).toHaveClass('relative', 'isolate')
    expect(group.firstElementChild).toHaveClass('hover-slide-pill')
    expect(group.querySelectorAll('[data-hover-slide]')).toHaveLength(2)
    expect(screen.getByRole('button', { name: '立即压缩' })).toHaveClass('hover:bg-warning/10', 'hover:text-warning')
  })

  it('手动压缩重试中主按钮切为停止并显示重试文案', () => {
    setRuntime({
      running: false,
      compacting: true,
      compactionRetry: {
        sessionId: 's1',
        itemId: 'retry:cmp-1:r1',
        operationId: 'cmp-1',
        requestId: 'r1',
        revision: 1,
        scope: 'compaction',
        reason: 'manual',
        retryIndex: 1,
        maxRetries: 2,
        retryDelayMs: 2000,
        category: 'server_error',
        status: 'waiting',
        canRetryNow: false,
        updatedAt: 100
      }
    })
    render(<HomeChat />)
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
    expect(screen.getByText(/正在压缩上下文 · 正在重试（1\/2）· 服务异常/)).toBeInTheDocument()
  })
})
