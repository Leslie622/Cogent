/** 分区页「回复」的范围与轮次折叠：展开着某一轮取该轮，回放取所选请求，否则取当前上下文的全部回复。 */
import { StrictMode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextPartPage } from '@/components/context/ContextPartPage'
import type { ContextPart, ContextPieceRole, ContextReplyGroup, SessionContextReplyResult } from '@/env.d'

/** 轮条目的名字就是「第 N 轮」，轮序号在 turn 字段上，不带 turn 标签。 */
const part: ContextPart = {
  kind: 'chat',
  tokens: 2000,
  items: [
    { name: '第 1 轮', tokens: 1300, turn: 1 },
    { name: '第 2 轮', tokens: 700, turn: 2 }
  ]
}

const piece = (role: ContextPieceRole, text: string) => ({ role, name: '', tokens: 10, chars: text.length, text })

const firstReply = piece('assistant', '第一轮的回答')
const secondReply = [piece('thinking', '想一想'), piece('assistant', '第二轮的回答')]

const groups: ContextReplyGroup[] = [
  { turn: 1, name: '第 1 轮', prompt: '写个任务管理器', tokens: 10, from: 0, to: 1 },
  { turn: 2, name: '第 2 轮', prompt: '加个枚举', tokens: 20, from: 1, to: 3 }
]
const allReplies: SessionContextReplyResult = { tokens: 30, pieces: [firstReply, ...secondReply], groups }

const turnReply: SessionContextReplyResult = {
  tokens: 20,
  pieces: secondReply,
  groups: [{ turn: 2, name: '第 2 轮', prompt: '加个枚举', tokens: 20, from: 0, to: 2 }]
}

function mockEngine(reply: SessionContextReplyResult) {
  const engineRequest = vi.fn((method: string) =>
    Promise.resolve(method === 'session.contextReply' ? reply : method === 'session.contextItem' ? { pieces: [piece('user', '加个枚举')] } : {})
  )
  Object.defineProperty(window, 'cogent', { configurable: true, value: { engineRequest, onEngineEvent: () => () => {} } })
  return engineRequest
}

function renderPage({ focusItem = null, at = null, requestNo = null }: { focusItem?: string | null; at?: string | null; requestNo?: number | null } = {}) {
  return render(
    <ContextPartPage sessionId="s" at={at} kind="chat" part={part} focusItem={focusItem} requestNo={requestNo} revision="2000/2" onBack={() => {}} onClose={() => {}} />
  )
}

const turnHeader = (turn: number) => screen.getByRole('button', { name: new RegExp(`第 ${turn} 轮`) })

afterEach(() => {
  Reflect.deleteProperty(window, 'cogent')
})

describe('ContextPartPage · 回复', () => {
  it('当前上下文：取全部回复按轮分组，默认全部收起', async () => {
    const engineRequest = mockEngine(allReplies)
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: '回复' }))
    await waitFor(() => expect(screen.getByText('2 轮 · 30 token')).toBeVisible())
    expect(engineRequest).toHaveBeenCalledWith('session.contextReply', { sessionId: 's' })
    expect(screen.getByText('全部回复')).toBeVisible()
    // 分区页不再放说明文案
    expect(screen.queryByText(/即模型实际收到的内容/)).not.toBeInTheDocument()
    expect(screen.getByText('第 1 轮')).toBeVisible()
    expect(screen.getByText('写个任务管理器')).toBeVisible()
    expect(screen.getByText('第 2 轮')).toBeVisible()
    expect(turnHeader(1)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('第一轮的回答')).not.toBeInTheDocument()
    // 轮组头只有折叠箭头、轮号、问题预览和 token，不带色点
    expect(turnHeader(1).querySelector('.rounded-full')).toBeNull()
  })

  it('展开着第 2 轮时只取这一轮的回复', async () => {
    const engineRequest = mockEngine(turnReply)
    renderPage({ focusItem: '第 2 轮' })
    fireEvent.click(screen.getByRole('tab', { name: '回复' }))
    await waitFor(() => expect(screen.getByText('第二轮的回答')).toBeVisible())
    expect(engineRequest).toHaveBeenCalledWith('session.contextReply', { sessionId: 's', turn: 2 })
    expect(screen.getByText('第 2 轮的回复')).toBeVisible()
    expect(screen.getByText('加个枚举')).toBeVisible()
    expect(screen.queryByText('第一轮的回答')).not.toBeInTheDocument()
  })

  it('回放时取所选请求自己的回复', async () => {
    const engineRequest = mockEngine(turnReply)
    renderPage({ at: 'req-3', requestNo: 3 })
    fireEvent.click(screen.getByRole('tab', { name: '回复' }))
    await waitFor(() => expect(screen.getByText('第二轮的回答')).toBeVisible())
    expect(engineRequest).toHaveBeenCalledWith('session.contextReply', { sessionId: 's', at: 'req-3' })
    expect(screen.getByText('第 3 次请求的回复')).toBeVisible()
  })

  it('多轮并列时，没有正文的轮在组头写明', async () => {
    mockEngine({ ...allReplies, pieces: [firstReply], groups: [groups[0], { ...groups[1], tokens: 0, from: 1, to: 1 }] })
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: '回复' }))
    await waitFor(() => expect(screen.getByText('无回复正文')).toBeVisible())
    expect(screen.getByText('第 2 轮')).toBeVisible()
    // 空轮没有可展开的内容，组头不是按钮
    expect(screen.queryByRole('button', { name: /第 2 轮/ })).not.toBeInTheDocument()
  })

  it('点组头展开这一轮，再点收起；不影响其他轮', async () => {
    mockEngine(allReplies)
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: '回复' }))
    await waitFor(() => expect(screen.getByText('2 轮 · 30 token')).toBeVisible())
    fireEvent.click(turnHeader(2))
    expect(turnHeader(2)).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('第二轮的回答')).toBeVisible()
    expect(screen.getByText('想一想')).toBeVisible()
    expect(screen.queryByText('第一轮的回答')).not.toBeInTheDocument()
    fireEvent.click(turnHeader(1))
    expect(screen.getByText('第一轮的回答')).toBeVisible()
    fireEvent.click(turnHeader(2))
    expect(turnHeader(2)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('第二轮的回答')).not.toBeInTheDocument()
    expect(screen.queryByText('想一想')).not.toBeInTheDocument()
    expect(screen.getByText('第一轮的回答')).toBeVisible()
  })

  it('「全部 / 回复」是分段控件，切回「全部」回到条目列表', async () => {
    mockEngine(allReplies)
    renderPage()
    expect(screen.getByRole('tab', { selected: true, name: /全部会话内容 · 2/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '回复' }))
    await waitFor(() => expect(screen.getByText('2 轮 · 30 token')).toBeVisible())
    expect(screen.getByText('全部回复')).toBeVisible()
    expect(screen.getByRole('tab', { selected: true, name: '回复' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: /全部会话内容/ }))
    expect(screen.queryByText('全部回复')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { selected: true, name: /全部会话内容/ })).toBeInTheDocument()
    // 列表里的轮条目显示「第 N 轮」，没有 turn 标签
    const row = screen.getByRole('button', { name: /^第 1 轮/ })
    expect(row).toHaveAttribute('aria-expanded', 'false')
    expect(row.textContent).not.toContain('turn')
  })

  it('开发态 StrictMode 下，进入页面就展开的条目不会卡在「读取中」', async () => {
    mockEngine(allReplies)
    render(
      <StrictMode>
        <ContextPartPage sessionId="s" at={null} kind="chat" part={part} focusItem="第 1 轮" requestNo={null} revision="2000/2" onBack={() => {}} onClose={() => {}} />
      </StrictMode>
    )
    await waitFor(() => expect(screen.getByText('加个枚举')).toBeVisible())
    expect(screen.queryByText('读取中…')).not.toBeInTheDocument()
  })

  it('条目读取失败时写明并可重试，不留白也不再显示读取中', async () => {
    let fail = true
    const engineRequest = vi.fn((method: string) =>
      method === 'session.contextItem'
        ? fail ? Promise.reject(new Error('boom')) : Promise.resolve({ pieces: [piece('user', '加个枚举')] })
        : Promise.resolve({})
    )
    Object.defineProperty(window, 'cogent', { configurable: true, value: { engineRequest, onEngineEvent: () => () => {} } })
    render(<ContextPartPage sessionId="s" at={null} kind="chat" part={part} focusItem="第 1 轮" requestNo={null} revision="2000/2" onBack={() => {}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('读取失败')).toBeVisible())
    expect(screen.queryByText('读取中…')).not.toBeInTheDocument()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('加个枚举')).toBeVisible())
    expect(screen.queryByText('读取失败')).not.toBeInTheDocument()
    expect(engineRequest).toHaveBeenCalledTimes(2)
  })

  it('旧 Host 不回分组时整份平铺显示', async () => {
    mockEngine({ tokens: 30, pieces: [firstReply, ...secondReply] })
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: '回复' }))
    await waitFor(() => expect(screen.getByText('第二轮的回答')).toBeVisible())
    expect(screen.queryByText('第 1 轮')).not.toBeInTheDocument()
  })
})
