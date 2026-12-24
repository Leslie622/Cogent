/**
 * 对话回退的渲染层：铅笔钮资格、确认框、失败提示与输入区回填。
 * 消息流/回合分组走真实组件；引擎边界用 window.cogent 替身，只断言本功能的读写。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/env.d'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { useEngineStore } from '@/stores/engine'
import { useHomeStore } from '@/stores/home'
import { useProjectStore } from '@/stores/project'
import { HomeChat } from '@/features/home/HomeChat'
import { EMPTY_DRAFT, useAttachmentStore } from '@/stores/attachments'

const showErrorToast = vi.fn()
vi.mock('@/components/ui/sonner', async (load) => ({
  ...await load<typeof import('@/components/ui/sonner')>(),
  showErrorToast: (message: string) => { showErrorToast(message) }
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
vi.mock('@/features/home/panels/ElicitationPanel', () => ({ ElicitationPanel: () => null }))

const SID = 'rewind-render-session'
const DRAFT_ID = `chat-${SID}`
const ENTRY = 'entry-u1'
const REF = { id: '00000000-0000-4000-8000-000000000001', name: '提示词.txt', mime: 'text/plain', size: 12, sha256: 'a'.repeat(64) }
const initialChat = { ...useChatStore.getState() }
const initialHome = { ...useHomeStore.getState() }
const initialProject = { ...useProjectStore.getState() }
const initialEngine = { ...useEngineStore.getState() }
const previousCogent = window.cogent
const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>()

const user: ChatMessage = {
  id: 'u1', role: 'user', content: '改一下', timestamp: 1_000,
  sources: [{ id: ENTRY, start: 0, end: 3 }],
  attachments: [REF]
}
const answer: ChatMessage = { id: 'a1', role: 'assistant', content: '好的', timestamp: 1_100 }
const retained: ChatMessage[] = [
  { id: 'u0', role: 'user', content: '第一问', timestamp: 500, sources: [{ id: 'entry-u0', start: 0, end: 3 }] },
  { id: 'a0', role: 'assistant', content: '第一答', timestamp: 600 }
]

function seed(messages: ChatMessage[] = [user, answer], running = false): void {
  useChatStore.setState({
    activeSessionId: SID,
    sessions: [{ id: SID, title: '回退测试', createdAt: 1_000, updatedAt: 1_100, selectionRevision: 1,
      selection: { model: { id: 'test', provider: 'custom/test' }, thinkingLevel: 'off' } }],
    bySession: {
      [SID]: { ...emptyBucket(), historyLoaded: true, messages, runtime: { ...emptyBucket().runtime, running } }
    }
  })
}

beforeEach(() => {
  showErrorToast.mockReset()
  engineRequest.mockReset().mockImplementation((method) => {
    if (method === 'session.rewind') {
      return Promise.resolve({
        messages: retained,
        restore: { text: '改一下', attachments: [REF] },
        runtime: { running: false },
        summary: { id: SID, title: '回退测试', createdAt: 1_000, updatedAt: 2_000 }
      })
    }
    return Promise.resolve([])
  })
  window.cogent = { ...previousCogent, engineRequest, onEngineEvent: () => () => {} } as typeof window.cogent
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  useChatStore.setState(initialChat, true)
  useHomeStore.setState(initialHome, true)
  useProjectStore.setState(initialProject, true)
  useEngineStore.setState(initialEngine, true)
  useEngineStore.setState({ loaded: true, defaultModelId: 'test', defaultProviderId: 'custom/test',
    models: [{ id: 'test', provider: 'custom/test', name: 'test', reasoning: false, thinkingLevels: ['off'], contextWindow: 128000, maxTokens: 4096 }],
    keyConfigured: { 'custom/test': true } })
  useHomeStore.setState({ session: { kind: 'chat', chatId: SID } })
  useAttachmentStore.setState({ drafts: { [DRAFT_ID]: { ...EMPTY_DRAFT, loaded: true, text: '已有草稿' } } })
  seed()
})

afterEach(() => {
  window.cogent = previousCogent
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('从这里重新开始', () => {
  it('只有带真实 pi 条目锚点的用户消息出现铅笔钮', () => {
    render(<HomeChat />)
    expect(screen.getByRole('button', { name: '从这里重新开始' })).toBeTruthy()
  })

  it('旧数据合成锚点与无锚点消息不出现入口', () => {
    seed([
      { id: 'u-legacy', role: 'user', content: '旧消息', timestamp: 500, sources: [{ id: 'legacy:abc:1', start: 0, end: 3 }] },
      { id: 'u-no-source', role: 'user', content: '没有锚点', timestamp: 600 }
    ])
    render(<HomeChat />)
    expect(screen.queryByRole('button', { name: '从这里重新开始' })).toBeNull()
  })

  it('运行中禁用；取消不发 RPC', async () => {
    seed([user, answer], true)
    render(<HomeChat />)
    const pencil = screen.getByRole('button', { name: '从这里重新开始' })
    expect(pencil).toBeDisabled()
    act(() => { useChatStore.setState((state) => ({ bySession: { ...state.bySession, [SID]: { ...state.bySession[SID]!, runtime: { ...state.bySession[SID]!.runtime, running: false } } } })) })
    await waitFor(() => expect(screen.getByRole('button', { name: '从这里重新开始' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: '从这里重新开始' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(engineRequest).not.toHaveBeenCalledWith('session.rewind', expect.anything())
  })

  it('确认后回退、替换桶并把正文/附件回填到输入区', async () => {
    render(<HomeChat />)
    fireEvent.click(screen.getByRole('button', { name: '从这里重新开始' }))
    expect(screen.getByText('从这里重新开始？')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '回退并保留文件改动' }))
    await waitFor(() => expect(engineRequest).toHaveBeenCalledWith('session.rewind', { sessionId: SID, entryId: ENTRY }))
    await waitFor(() => expect(useAttachmentStore.getState().drafts[DRAFT_ID]?.text).toBe('已有草稿\n\n改一下'))
    const draft = useAttachmentStore.getState().drafts[DRAFT_ID]!
    expect(draft.items).toHaveLength(1)
    expect(draft.items[0]).toMatchObject({ ref: REF, status: 'ready' })
    const bucket = useChatStore.getState().bySession[SID]!
    expect(bucket.messages.map((item) => item.id)).toEqual(['u0', 'a0'])
    expect(bucket.runtime.rewinding).toBe(false)
    expect(bucket.runtime.running).toBe(false)
    expect(useChatStore.getState().sessions[0]?.updatedAt).toBe(2_000)
  })

  it('回退失败：提示错误，消息与草稿不动，回退位复位', async () => {
    engineRequest.mockImplementation((method) => method === 'session.rewind'
      ? Promise.reject(new Error('目标消息已不在当前对话'))
      : Promise.resolve([]))
    render(<HomeChat />)
    fireEvent.click(screen.getByRole('button', { name: '从这里重新开始' }))
    fireEvent.click(screen.getByRole('button', { name: '回退并保留文件改动' }))
    await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(expect.stringContaining('目标消息已不在当前对话')))
    const bucket = useChatStore.getState().bySession[SID]!
    expect(bucket.messages.map((item) => item.id)).toEqual(['u1', 'a1'])
    expect(bucket.runtime.rewinding).toBe(false)
    expect(useAttachmentStore.getState().drafts[DRAFT_ID]?.text).toBe('已有草稿')
  })
})
