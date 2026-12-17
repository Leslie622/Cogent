/**
 * 对话内的可视化块在回合里的落位（对话内 HTML 可视化）：直播到终态是同一批实例、页面只装载一次；
 * 块排在最终答复之前，多次发布按调用顺序；只有页面的回合（停止、没有文字）也保留；工具失败没有页面。
 * 真实 TurnGroup，块的展示授权用替身（真实 iframe 的装载另由 Electron 阅读检查验证）。
 * 子会话过程页走同一条渲染链：块按根会话身份申请授权。
 */
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, HtmlRenderReference } from '@/env.d'
import type { HtmlRenderView } from '@shared/ipc'
import { ConversationStream } from '@/features/home/ConversationStream'
import { TurnGroup, type ChatTurn } from '@/features/home/TurnGroup'
import { emptyBucket, useChatStore, type ToolItem } from '@/stores/chat'
import { useAppearanceStore } from '@/stores/appearance'

// 滚动几何归 scroller 的集成回归；这里只看回合里的落位与身份
vi.mock('@/components/agent/message-scroller', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/agent/message-scroller')>(),
  MessageScroller: ({ children, className }: { children?: React.ReactNode; className?: string }) => <div data-slot="message-scroller" className={className}>{children}</div>,
  MessageScrollerViewport: ({ children, className }: { children?: React.ReactNode; className?: string }) => <div className={className}>{children}</div>,
  MessageScrollerContent: ({ children, className }: { children?: React.ReactNode; className?: string }) => <div className={className}>{children}</div>,
  MessageScrollerButton: () => null,
  MessageScrollerPinnedRow: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  MessageScrollerItem: ({ children, messageId }: { children: React.ReactNode; messageId?: string }) => (
    <div data-slot="message-scroller-item" data-message-id={messageId}>{children}</div>
  ),
}))
vi.mock('@/features/home/MessageRow', () => ({
  MessageRow: ({ message }: { message: ChatMessage }) => <div data-testid={`msg-${message.id}`}>{message.content}</div>,
  UsageLine: () => <div data-testid="usage-line" />
}))
// 对话索引轨道挂在滚动壳的上下文上；这里只看回合里的块
vi.mock('@/features/home/ConversationIndex', () => ({ ConversationIndex: () => null }))

const published = (index: number): HtmlRenderReference => ({
  version: 1,
  renderId: `0f0e0d0c-0b0a-0908-0706-${String(index).padStart(12, '0')}`,
  title: `销量 ${index}`,
  sha256: 'a'.repeat(64),
  height: 480
})
const renderTool = (callId: string, index: number, status: ToolItem['status'] = 'ok'): ToolItem => ({
  id: callId, type: 'tool', name: 'html_render', toolKind: 'read', summary: 'html_render()',
  status, resultSummary: status === 'ok' ? '已发布' : '可视化未发布：页面用了视口单位',
  ...(status === 'ok' && { htmlRender: published(index) })
})
const text = (id: string, content: string, placeholder = false): ChatMessage =>
  ({ id, role: 'assistant', content, timestamp: Number(id.replace(/\D/g, '')) || 2_000, placeholder })
const user: ChatMessage = { id: 'u1', role: 'user', content: '请画一张图', timestamp: 1_000 }

const acquire = vi.fn<(params: unknown) => Promise<HtmlRenderView>>()
const release = vi.fn<(params: { leaseId: string }) => Promise<{ ok: true }>>()

beforeEach(() => {
  useAppearanceStore.setState({ outputVerbosity: 'high' })
  acquire.mockReset().mockImplementation((params) => {
    const renderId = (params as { renderId: string }).renderId
    const leaseId = `lease-${renderId.slice(-1)}`
    return Promise.resolve({ leaseId, url: `cogent-html://${renderId.slice(-12)}/page.html`, title: '销量', sha256: 'a'.repeat(64), height: 480, imageUrlBase: `cogent-html://${renderId.slice(-12)}/image/` })
  })
  release.mockReset().mockResolvedValue({ ok: true })
  vi.stubGlobal('cogent', { htmlRender: { acquire, release, setTheme: vi.fn(() => Promise.resolve({ ok: true })), onLost: vi.fn(() => () => {}) } })
  // jsdom 没有布局：块按正文列的宽度参与帧高计算，页面入文档即有尺寸
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 728, height: 480, top: 0, left: 0, right: 728, bottom: 480, x: 0, y: 0, toJSON: () => ({}) })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const settle = async (): Promise<void> => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
}
function blocks(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-html-render]'))
}
/** 文档次序里 a 是否排在 b 之前 */
function before(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

describe('回合里的可视化块', () => {
  it('直播到终态：块是同一批实例，页面只装载一次；末段正文与块的 DOM 都不换', async () => {
    const tool = renderTool('call-1', 1)
    const tail = text('streaming', '如图所示，三季度最高', true)
    const { container, rerender } = render(<TurnGroup turn={{ user, items: [tool, tail] }} phase="live" sessionId="s1" />)
    await settle()
    const [block] = blocks(container)
    const frame = container.querySelector('iframe')
    expect(frame).not.toBeNull()
    const tailNode = container.querySelector('[data-testid="msg-streaming"]')
    // 直播态：工具行 → 块 → 正在流式的末段正文
    expect(before(container.querySelector('[data-message-id="call-1"]')!, block)).toBe(true)
    expect(before(block, tailNode!)).toBe(true)
    expect(acquire).toHaveBeenCalledTimes(1)
    // 终态整份替换：工具项与终答都是新对象
    const answer = { ...tail, id: 'answer-1', placeholder: false, durationMs: 100 }
    rerender(<TurnGroup turn={{ user, items: [{ ...tool }, answer] }} phase="done" sessionId="s1" />)
    await settle()
    expect(blocks(container)).toEqual([block])
    expect(container.querySelector('iframe')).toBe(frame)
    expect(container.querySelector('[data-testid="msg-answer-1"]')).toBe(tailNode)
    // 终态：过程在上方收起（块的正上方是「用时」头条），块在终答之前
    expect(block.previousElementSibling?.textContent).toMatch(/用时|已停止|出错了/)
    expect(before(block, tailNode!)).toBe(true)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
  })

  it('多次发布按调用顺序排列；工具并发完成的先后不改变次序', async () => {
    const turn: ChatTurn = { user, items: [renderTool('call-1', 1), renderTool('call-2', 2), text('a1', '结论')] }
    const { container } = render(<TurnGroup turn={turn} phase="done" sessionId="s1" />)
    await settle()
    const [first, second] = blocks(container)
    expect(first).toHaveAttribute('data-html-render', published(1).renderId)
    expect(second).toHaveAttribute('data-html-render', published(2).renderId)
    expect(before(first, second)).toBe(true)
    expect(before(second, container.querySelector('[data-testid="msg-a1"]')!)).toBe(true)
    expect(acquire).toHaveBeenCalledTimes(2)
  })

  it('只有页面、没有文字的回合（随后停止）：已发布的页面保留', async () => {
    const turn: ChatTurn = { user, items: [renderTool('call-1', 1)] }
    const { container } = render(<TurnGroup turn={turn} phase="stopped" sessionId="s1" />)
    await settle()
    expect(container.querySelector('iframe')).not.toBeNull()
    // 没有任何助手正文（只剩提问）
    expect(Array.from(container.querySelectorAll('[data-testid^="msg-"]')).filter((node) => node.getAttribute('data-testid') !== 'msg-u1')).toHaveLength(0)
    expect(acquire).toHaveBeenCalledTimes(1)
  })

  it('工具失败只有过程里的真实失败原因，没有页面', async () => {
    const turn: ChatTurn = { user, items: [renderTool('call-1', 1, 'error'), text('a1', '这次没能发布')] }
    const { container } = render(<TurnGroup turn={turn} phase="failed" sessionId="s1" />)
    await settle()
    expect(blocks(container)).toHaveLength(0)
    expect(container.querySelector('iframe')).toBeNull()
    expect(acquire).not.toHaveBeenCalled()
    expect(container.textContent).toContain('可视化未发布：页面用了视口单位')
  })

  it('简洁档把过程藏起来，页面照常显示', async () => {
    useAppearanceStore.setState({ outputVerbosity: 'low' })
    const turn: ChatTurn = { user, items: [renderTool('call-1', 1), text('a1', '结论')] }
    const { container } = render(<TurnGroup turn={turn} phase="done" sessionId="s1" />)
    await settle()
    expect(container.querySelector('iframe')).not.toBeNull()
  })

  it('离开回合就释放全部授权', async () => {
    const turn: ChatTurn = { user, items: [renderTool('call-1', 1), renderTool('call-2', 2)] }
    const { unmount } = render(<TurnGroup turn={turn} phase="done" sessionId="s1" />)
    await settle()
    unmount()
    expect(release).toHaveBeenCalledTimes(2)
  })

  it('子会话过程页：块读子会话自己的桶，授权按根会话身份申请（子会话 id 不是查看身份）', async () => {
    useChatStore.setState({ bySession: { child: { ...emptyBucket(), messages: [user, renderTool('call-1', 1), text('a1', '子会话的结论')] } } })
    const { container } = render(<ConversationStream sessionId="child" catalogSessionId="root" running={false} stopping={false} lastRunOutcome={null} />)
    await settle()
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(acquire.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'root', renderId: published(1).renderId })
  })
})
