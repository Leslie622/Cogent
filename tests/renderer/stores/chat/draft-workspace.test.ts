/** 草稿创建与提交分别失败时，创建身份和已收到的会话数据不能丢失。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineEvent } from '@/env.d'
import { useHomeStore } from '@/stores/home'
import { emptyBucket, useChatStore } from '@/stores/chat/store'
import { bindEngineEvents } from '@/stores/chat/events'
import { chatDraftId, useAttachmentStore } from '@/stores/attachments'
import { clearWorkspaceStatusRevision } from '@/stores/workspace-context'

vi.mock('@/lib/notify', async load => ({ ...await load<typeof import('@/lib/notify')>(), notifyEvent: vi.fn() }))

const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>()
const chat = useChatStore.getState()
const home = useHomeStore.getState()
const summary = { id: 'created', title: '新会话', createdAt: 1, updatedAt: 1,
  cwd: 'C:/data/workspace/draft-stable', managedWorkspace: true }
const response = (method: string): unknown => method === 'session.create' ? summary
  : method === 'session.messages' ? { messages: [], eventWatermark: 0 }
    : method === 'agent.submit' ? { accepted: true } : []
let emit: (event: EngineEvent) => void
let unbind: () => void

beforeEach(() => {
  localStorage.clear()
  useAttachmentStore.setState({ drafts: {}, chatDrafts: {}, hostDraftSessions: {} })
  useChatStore.setState(chat, true)
  const draft = { kind: 'new' as const, draftId: 'stable', permissionMode: 'autonomous' as const, planEnabled: true }
  useHomeStore.setState({ ...home, session: draft, newDraft: draft }, true)
  window.cogent = { engineRequest, onEngineEvent: (handler: typeof emit) => { emit = handler; return () => {} } } as unknown as typeof window.cogent
  unbind = bindEngineEvents()
  engineRequest.mockReset().mockImplementation(method => Promise.resolve(response(method)))
})
afterEach(() => { unbind(); clearWorkspaceStatusRevision('draft:stable'); clearWorkspaceStatusRevision(summary.id) })

describe('草稿会话列表同步', () => {
  it('初载把 Host 草稿会话同步到侧栏标记数据源；草稿查询失败不拖垮列表并保留旧值', async () => {
    const listed = { id: 'with-draft', title: '有草稿', createdAt: 1, updatedAt: 1 }
    engineRequest.mockImplementation(method => method === 'session.list' ? Promise.resolve([listed])
      : method === 'session.drafts' ? Promise.resolve([listed.id]) : Promise.resolve(response(method)))
    await useChatStore.getState().load()
    expect(useChatStore.getState().sessions).toEqual([listed])
    expect(useAttachmentStore.getState().hostDraftSessions).toEqual({ [listed.id]: true })

    engineRequest.mockImplementation(method => method === 'session.list' ? Promise.resolve([])
      : method === 'session.drafts' ? Promise.reject(new Error('旧宿主')) : Promise.resolve(response(method)))
    await useChatStore.getState().load()
    expect(useChatStore.getState().sessions).toEqual([])
    expect(useAttachmentStore.getState().hostDraftSessions).toEqual({ [listed.id]: true })
  })
})

describe('草稿默认工作目录与首发回执', () => {
  it('先等待发送记录落盘，再发出工作区请求', async () => {
    let complete!: () => void
    const beforeDispatch = vi.fn(() => new Promise<void>(resolve => { complete = resolve }))
    const submit = vi.fn().mockResolvedValue({ accepted: true })
    window.cogent = { ...window.cogent, workspaceContext: { submit } } as unknown as typeof window.cogent
    const pending = useChatStore.getState().submitInput({ text: '冻结的输入', desktop: { inputId: 'durable-input', beforeDispatch } })
    await vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalledExactlyOnceWith(summary.id))
    expect(submit).not.toHaveBeenCalled()
    complete()
    await expect(pending).resolves.toBe(summary.id)
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('本机映射没有写成时，从桌面会话快照找回晋升前的草稿', async () => {
    engineRequest.mockImplementation(method => Promise.resolve(method === 'session.messages'
      ? { messages: [], eventWatermark: 0, desktopDraftId: 'new-stable' } : response(method)))
    await useChatStore.getState().selectSession(summary.id)
    expect(chatDraftId(summary.id)).toBe('new-stable')
  })

  it('核对请求在途时到达的受理事件优先，迟到的未受理结果不回滚', async () => {
    let finish!: (result: { status: 'missing' }) => void
    const submission = vi.fn(() => new Promise<{ status: 'missing' }>(resolve => { finish = resolve }))
    const submit = vi.fn().mockRejectedValue(new Error('提交回包丢失'))
    window.cogent = { ...window.cogent, workspaceContext: { submit, submission } } as unknown as typeof window.cogent
    const onRejected = vi.fn()
    const inputId = 'accepted-before-query'
    const pending = useChatStore.getState().submitInput({ text: '保留已接纳的输入', desktop: { inputId, onRejected } })
    await vi.waitFor(() => expect(submission).toHaveBeenCalledExactlyOnceWith({ sessionId: summary.id, inputId }))
    emit({ method: 'run.started', params: { sessionId: summary.id, runId: 'new-run', turnId: inputId, input: { text: '保留已接纳的输入', timestamp: 1 } } })
    finish({ status: 'missing' })
    await expect(pending).resolves.toBe(summary.id)
    expect(onRejected).not.toHaveBeenCalled()
    expect(useChatStore.getState().bySession[summary.id]?.messages).toMatchObject([{ id: inputId, turnId: inputId }])
  })

  it('创建失败或回包丢失后，重试仍提交原草稿身份，不提前轮换入口', async () => {
    engineRequest.mockRejectedValueOnce(new Error('创建回包丢失'))
    await expect(useChatStore.getState().submit('首次消息')).rejects.toThrow('创建回包丢失')
    expect(useChatStore.getState().sessions).toEqual([])
    expect(useHomeStore.getState().session).toMatchObject({ kind: 'new', draftId: 'stable' })
    await expect(useChatStore.getState().submit('首次消息')).resolves.toBe(summary.id)
    const creates = engineRequest.mock.calls.filter(([method]) => method === 'session.create')
    expect(creates).toHaveLength(2)
    for (const [, params] of creates) expect(params).toEqual({ draftId: 'stable', permissionMode: 'autonomous', planEnabled: true })
    expect(engineRequest).not.toHaveBeenCalledWith('session.prepareDraft', expect.anything())
  })

  it('create 成功但 submit 失败后复用回执，保留原桶并去重列表', async () => {
    let submissions = 0
    engineRequest.mockImplementation(method => {
      if (method !== 'agent.submit') return Promise.resolve(response(method))
      return ++submissions === 1 ? Promise.reject(new Error('提交失败')) : Promise.resolve({ accepted: true })
    })
    await expect(useChatStore.getState().submit('可重试的消息')).rejects.toThrow('提交失败')
    expect(useHomeStore.getState().session).toMatchObject({ kind: 'new', draftId: 'stable' })
    expect(useChatStore.getState().bySession[summary.id]!.messages).toEqual([])
    const owner = useChatStore.getState().bySession[summary.id]!.owner
    // create 回包前到达的历史/事件仍由原桶拥有，重试不能再次初始化。
    const previous = { id: 'previous', role: 'assistant' as const, content: '已到达的数据', timestamp: 1 }
    useChatStore.setState(state => ({ bySession: { ...state.bySession,
      [summary.id]: { ...state.bySession[summary.id]!, messages: [previous] }
    } }))
    await expect(useChatStore.getState().submit('可重试的消息')).resolves.toBe(summary.id)
    expect(useChatStore.getState().sessions.map(session => session.id)).toEqual([summary.id])
    const bucket = useChatStore.getState().bySession[summary.id]!
    expect(bucket.owner).toBe(owner)
    expect(bucket.messages[0]).toBe(previous)
    expect(bucket.messages.filter(message => message.type === undefined && message.role === 'user')).toHaveLength(1)
    expect(engineRequest.mock.calls.filter(([method]) => method === 'session.create').map(([, params]) => params))
      .toEqual(Array(2).fill({ draftId: 'stable', permissionMode: 'autonomous', planEnabled: true }))
  })

  it('有项目的首发同样携带稳定身份，显式权限和计划选择保持原样', async () => {
    useHomeStore.getState().updateNewChat({ projectId: 'project' })
    engineRequest.mockImplementation(method => Promise.resolve(method === 'session.create' ? { ...summary, projectId: 'project' } : response(method)))
    await useChatStore.getState().submit('项目消息')
    expect(engineRequest).toHaveBeenCalledWith('session.create', {
      draftId: 'stable', projectId: 'project', permissionMode: 'autonomous', planEnabled: true
    })
  })

  it('创建期间的重复发送被合并；迟到结果不抢用户已切换的聊天', async () => {
    let resolve!: (value: typeof summary) => void
    engineRequest.mockImplementation(method => method === 'session.create'
      ? new Promise(done => { resolve = done }) : Promise.resolve(response(method)))
    const first = useChatStore.getState().submit('消息')
    await expect(useChatStore.getState().submit('消息')).resolves.toBe(false)
    useHomeStore.getState().openChat('other')
    useChatStore.setState({ activeSessionId: 'other', bySession: { other: emptyBucket() } })
    resolve(summary)
    await expect(first).resolves.toBe(summary.id)
    expect(engineRequest.mock.calls.filter(([method]) => method === 'session.create')).toHaveLength(1)
    expect(useChatStore.getState().activeSessionId).toBe('other')
    expect(useHomeStore.getState().session).toEqual({ kind: 'chat', chatId: 'other' })
  })

  it.each([false, true])('已观察到精确受理后 RPC 拒绝不撤回首条消息（断开=%s）', async disconnected => {
    engineRequest.mockImplementation((method, params) => {
      if (method !== 'agent.submit') return Promise.resolve(response(method))
      const { inputId } = params as { inputId: string }
      emit({ method: 'run.started', params: { sessionId: summary.id, runId: 'accepted', turnId: inputId, input: { text: '消息', timestamp: 1 } } })
      if (disconnected) emit({ method: 'host.disconnected', params: { message: '连接中断' } })
      return Promise.reject(new Error('响应丢失'))
    })
    await expect(useChatStore.getState().submit('消息')).resolves.toBe(summary.id)
    const bucket = useChatStore.getState().bySession[summary.id]!
    expect(bucket.messages).toHaveLength(1)
    expect(bucket.messages[0]).toMatchObject({ role: 'user', content: '消息' })
    expect(bucket.runtime.lastRunOutcome).toBeNull()
  })

  it('重载后复用已有首发回执先读历史，保留当前草稿且不重复发送', async () => {
    engineRequest.mockImplementation(method => Promise.resolve(method === 'session.messages'
      ? { messages: [{ id: 'accepted-input', role: 'user', content: '原问题', timestamp: 1 }], eventWatermark: 0,
        runtime: { running: true, runId: 'existing', turnId: 'accepted-input' } } : response(method)))
    await expect(useChatStore.getState().submit('后来编辑的问题')).resolves.toBe(false)
    expect(engineRequest).not.toHaveBeenCalledWith('agent.submit', expect.anything())
    expect(useChatStore.getState().bySession[summary.id]!.messages[0]).toMatchObject({ content: '原问题' })
    expect(useHomeStore.getState().session).toEqual({ kind: 'chat', chatId: summary.id })
    expect(localStorage.getItem(`cogent.chat-draft.${summary.id}`)).toBe('new-stable')
  })

  it('create 回执的项目已落定时恢复原会话，后来的选择不会静默改写首发归属', async () => {
    engineRequest.mockImplementation(method => Promise.resolve(method === 'session.create'
      ? { ...summary, projectId: 'original' } : response(method)))
    useHomeStore.getState().updateNewChat({ projectId: 'later-selection' })
    await expect(useChatStore.getState().submit('保留草稿')).resolves.toBe(false)
    expect(engineRequest).not.toHaveBeenCalledWith('agent.submit', expect.anything())
    expect(useHomeStore.getState().session).toEqual({ kind: 'chat', chatId: summary.id })
    expect(useChatStore.getState().sessions[0].projectId).toBe('original')
  })

  it('首发在途时会话被删除，迟到成功不消费草稿或跳到已删除会话', async () => {
    let finish!: (value: unknown) => void
    engineRequest.mockImplementation(method => method === 'agent.submit'
      ? new Promise(done => { finish = done }) : Promise.resolve(response(method)))
    const submitting = useChatStore.getState().submit('待发送内容')
    await vi.waitFor(() => { expect(finish).toBeTypeOf('function') })
    useChatStore.setState({ sessions: [], bySession: {}, activeSessionId: null })
    finish({ accepted: true })
    await expect(submitting).resolves.toBe(false)
    expect(useChatStore.getState().bySession).toEqual({})
    expect(useHomeStore.getState().session).toMatchObject({ kind: 'new', draftId: 'stable' })
  })
})
