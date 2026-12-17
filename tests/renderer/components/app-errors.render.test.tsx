/** 主窗口呈现崩溃期间，事件与关窗 owner 必须保活；恢复只重挂显示，不重发初始化或任务。 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from '@/App'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'
import type { EngineEvent } from '@/env.d'

const viewState = vi.hoisted(() => ({ fail: true }))
vi.mock('@/features/shell/AppShell', () => ({ AppShell: function AppShell() {
  const messages = useChatStore(state => state.bySession.running?.messages)
  if (viewState.fail) throw new Error('主外壳渲染失败')
  return <p>{messages?.filter(message => message.type === undefined).map(message => message.content).join(' ')}</p>
} }))
vi.mock('@/hooks/use-error-toast', () => ({ useErrorToast: () => {} }))
vi.mock('@/hooks/use-scrollbar-auto-hide', () => ({ useScrollbarAutoHide: () => {} }))
vi.mock('@/components/ui/sonner', () => ({ Toaster: () => null }))
vi.mock('@/lib/notify', () => ({ notifyEvent: vi.fn() }))

const initialChat = useChatStore.getState(), initialEngine = useEngineStore.getState(), initialProject = useProjectStore.getState()
const events = new Set<(event: EngineEvent) => void>()
const closeRequests = new Set<() => void>()
const load = vi.fn<() => Promise<void>>()
const confirmClose = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>()
const engineRequest = vi.fn<(...args: unknown[]) => Promise<unknown>>()
const summary = { id: 'running', title: '原有会话', createdAt: 1, updatedAt: 1 }

beforeEach(() => {
  viewState.fail = true
  events.clear(); closeRequests.clear()
  load.mockReset().mockResolvedValue(undefined)
  confirmClose.mockReset().mockResolvedValue({ ok: true })
  engineRequest.mockReset().mockResolvedValue([summary])
  useChatStore.setState({ ...initialChat, load, activeSessionId: 'running', sessions: [summary], bySession: {
    running: { ...emptyBucket(), historyLoaded: true, messages: [{ id: 'input', role: 'user', content: '原始输入', timestamp: 1 }],
      pendingQuestions: [{ requestId: 'question', questions: [] }],
      runtime: { ...emptyBucket().runtime, running: true, runId: 'current' } }
  } }, true)
  useEngineStore.setState({ ...initialEngine, load }, true)
  useProjectStore.setState({ ...initialProject, load }, true)
  vi.stubGlobal('cogent', { engineRequest, onEngineEvent: (listener: (event: EngineEvent) => void) => {
    events.add(listener); return () => { events.delete(listener) }
  }, onAskClose: (listener: () => void) => { closeRequests.add(listener); return () => { closeRequests.delete(listener) } }, confirmClose })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  useChatStore.setState(initialChat, true); useEngineStore.setState(initialEngine, true); useProjectStore.setState(initialProject, true)
  document.documentElement.removeAttribute('data-software-compositing')
  vi.restoreAllMocks(); vi.unstubAllGlobals()
})

it('显示失败期间仍接收回合终态，重试后读取连续的消息与运行状态', async () => {
  const view = render(<App />)
  await act(async () => { await Promise.resolve() })
  expect(screen.getByRole('alert')).toHaveTextContent('应用界面暂时无法显示')
  expect(events.size).toBe(1)
  act(() => { for (const listener of events) listener({ method: 'run.completed', params: { sessionId: 'running', runId: 'current', messages: [
    { id: 'answer', role: 'assistant', content: '故障期间完成的回答', timestamp: 2 }
  ] } }) })
  expect(useChatStore.getState().bySession.running?.runtime.running).toBe(false)
  expect(useChatStore.getState().bySession.running?.pendingQuestions).toEqual([])
  viewState.fail = false
  fireEvent.click(screen.getByRole('button', { name: '重试显示' }))
  expect(screen.getByText(/故障期间完成的回答/)).toBeVisible()
  expect(load).toHaveBeenCalledTimes(3)
  expect(engineRequest.mock.calls.every(([method]) => method === 'session.list')).toBe(true)
  expect(events.size).toBe(1)
  expect(screen.queryByRole('status', { name: '正在初始化引擎' })).toBeNull()
  view.unmount()
  expect(events.size).toBe(0)
})

it('根显示失败期间保留 ask 关窗订阅，退出裁决仍送回 main', async () => {
  const view = render(<App />)
  await act(async () => { await Promise.resolve() })
  expect(closeRequests.size).toBe(1)
  act(() => { for (const listener of closeRequests) listener() })
  expect(screen.getByRole('dialog')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /^退出$/ }))
  expect(confirmClose).toHaveBeenCalledWith({ action: 'quit', remember: false })
  expect(closeRequests.size).toBe(1)
  view.unmount()
  expect(closeRequests.size).toBe(0)
})

it('关闭硬件加速时标记软件合成，供遮罩走无模糊路径', () => {
  render(<App />)
  expect(document.documentElement).not.toHaveAttribute('data-software-compositing')
  act(() => useEngineStore.setState({ hardwareAcceleration: false }))
  expect(document.documentElement).toHaveAttribute('data-software-compositing')
})

it('宿主窗口始终标记软件合成，供遮罩走无模糊路径', () => {
  ;(window.cogent as unknown as { host: unknown }).host = {
    getPresentation: () => ({ mode: 'embedded', migrating: false }), onPresentationChanged: () => () => {},
    detach: vi.fn(), attach: vi.fn()
  }
  render(<App />)
  expect(document.documentElement).toHaveAttribute('data-software-compositing')
})
