/** 主界面真实状态动作：显式选择顺序、部分失败、冲突和会话隔离。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/env.d'
import { useEngineStore } from '@/stores/engine'
import { emptyBucket, useChatStore } from '@/stores/chat/store'
import { chooseSelection, mergeSelection, resetSelectionActions, useSelectionActions } from '@/stores/chat/selection/actions'
import type { SessionSelection } from '@shared/models/selection'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
const initialChat = useChatStore.getState()
const initialEngine = useEngineStore.getState()
const previous = window.cogent
const a: SessionSelection = { model: { provider: 'provider-a', id: 'a' }, thinkingLevel: 'high' }
const b: SessionSelection = { model: { provider: 'provider-b', id: 'b' }, thinkingLevel: 'low' }
const summary = (id: string, selection = a): SessionSummary => ({ id, title: id, createdAt: 0, updatedAt: 0, selection, selectionRevision: 1 })
const request = vi.fn()
const save = vi.fn<typeof window.cogent.saveSettings>()
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
beforeEach(() => {
  resetSelectionActions()
  request.mockReset(); save.mockReset().mockResolvedValue({ ok: true })
  useChatStore.setState({ ...initialChat, sessions: [summary('one'), summary('two')], bySession: {
    one: { ...emptyBucket(), historyLoaded: true }, two: { ...emptyBucket(), historyLoaded: true } } }, true)
  useEngineStore.setState({ ...initialEngine, defaultModelId: a.model.id, defaultProviderId: a.model.provider, defaultThinkingLevel: a.thinkingLevel }, true)
  window.cogent = { ...previous, engineRequest: request, saveSettings: save }
})
afterEach(() => { resetSelectionActions(); useChatStore.setState(initialChat, true); useEngineStore.setState(initialEngine, true); window.cogent = previous })

describe('会话模型显式选择', () => {
  it.each(['permission', 'pin', 'plan'] as const)('迟到的 %s 摘要回包保留期间保存的新选择', async kind => {
    const response = deferred<{ summary: SessionSummary }>()
    request.mockReturnValue(response.promise)
    const state = useChatStore.getState()
    const task = kind === 'permission' ? state.setPermission('one', 'auto')
      : kind === 'pin' ? state.setPinned('one', true) : state.setPlanMode('one', true)
    useChatStore.setState({ sessions: [{ ...summary('one', b), selectionRevision: 2 }] })
    response.resolve({ summary: { ...summary('one'), permissionMode: 'auto', planEnabled: true } })
    await task
    expect(useChatStore.getState().sessions[0]).toMatchObject({
      selection: b, selectionRevision: 2, permissionMode: 'auto', planEnabled: true
    })
  })

  it('历史水合恢复已应用模型与待更新用量，不套用旧模型的实报', async () => {
    request.mockResolvedValue({ messages: [], summary: summary('one', b),
      appliedSelection: { selection: b, contextWindow: 128_000, compactionThresholdRatio: 0.8 },
      runtime: { running: true, runId: 'new-model', contextPending: true } })
    useChatStore.setState(state => ({ bySession: { ...state.bySession, one: emptyBucket() } }))
    await useChatStore.getState().hydrateSession('one')
    expect(useChatStore.getState().bySession.one?.runtime).toMatchObject({
      contextPending: true, appliedSelection: { selection: b, contextWindow: 128_000 }
    })
  })

  it('跨会话按点击顺序更新默认，慢回包不能覆盖最后选择', async () => {
    const first = deferred<{ summary: SessionSummary }>()
    request.mockImplementationOnce(() => first.promise).mockResolvedValueOnce({ summary: { ...summary('two', a), selectionRevision: 2 } })
    const one = chooseSelection({ kind: 'chat', chatId: 'one' }, () => b)
    const two = chooseSelection({ kind: 'chat', chatId: 'two' }, () => a)
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1)
    first.resolve({ summary: { ...summary('one', b), selectionRevision: 2 } })
    await Promise.all([one, two])
    expect(save.mock.calls.map(([patch]) => patch.activeModelId)).toEqual(['b', 'a'])
    expect(useChatStore.getState().sessions.map(item => item.selection)).toEqual([b, a])
    expect(useEngineStore.getState().defaultModelId).toBe('a')
  })

  it('同一会话连续局部修改保留前一次排队意图，使用前次确认的修订号', async () => {
    request.mockResolvedValueOnce({ summary: { ...summary('one', b), selectionRevision: 2 } })
      .mockResolvedValueOnce({ summary: { ...summary('one', { ...b, thinkingLevel: 'high' }), selectionRevision: 3 } })
    const first = chooseSelection({ kind: 'chat', chatId: 'one' }, () => b)
    const second = chooseSelection({ kind: 'chat', chatId: 'one' }, value => ({ ...value!, thinkingLevel: 'high' }))
    await Promise.all([first, second])
    expect(request.mock.calls[1][1]).toMatchObject({ expectedSelectionRevision: 2, selection: { model: b.model, thinkingLevel: 'high' } })
  })

  it('会话成功、默认失败分别反馈，失败后下一次选择仍可保存', async () => {
    request.mockResolvedValue({ summary: { ...summary('one', b), selectionRevision: 2 } })
    save.mockRejectedValueOnce(new Error('磁盘故障')).mockResolvedValue({ ok: true })
    await expect(chooseSelection({ kind: 'chat', chatId: 'one' }, () => b)).rejects.toThrow('磁盘故障')
    expect(useChatStore.getState().sessions[0].selection).toEqual(b)
    expect(useEngineStore.getState().defaultModelId).toBe('a')
    expect(useSelectionActions.getState().errors['chat:one']).toContain('本会话已保存')
    await chooseSelection({ kind: 'chat', chatId: 'one' }, () => b)
    expect(useEngineStore.getState().defaultModelId).toBe('b')
  })

  it('删除或 Host 代次失效后的回包不更新默认或复活会话', async () => {
    const pending = deferred<{ summary: SessionSummary }>()
    request.mockReturnValue(pending.promise)
    const action = chooseSelection({ kind: 'chat', chatId: 'one' }, () => b)
    await Promise.resolve()
    useChatStore.setState({ sessions: [summary('two')], bySession: { two: emptyBucket() } })
    pending.resolve({ summary: { ...summary('one', b), selectionRevision: 2 } })
    await action
    expect(save).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions).toHaveLength(1)
  })

  it('旧选择回包不撤销新值，也不覆盖较新的标题', () => {
    const current = { ...summary('one', b), title: '刚改的标题', selectionRevision: 4 }
    expect(mergeSelection(current, summary('one', a))).toBe(current)
    expect(mergeSelection(current, { ...summary('one', a), selectionRevision: 5 })).toMatchObject({ title: '刚改的标题', selection: a })
  })
})
