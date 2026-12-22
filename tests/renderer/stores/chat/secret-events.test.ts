/** 通用凭据事件接线：secret.requested/resolved 驱动挂起桶，respondSecret 成功移除、失败保留。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bindEngineEvents } from '@/stores/chat/events'
import { emptyBucket, useChatStore } from '@/stores/chat/store'

vi.mock('@/lib/notify', async (load) => ({
  ...await load<typeof import('@/lib/notify')>(),
  notifyEvent: vi.fn()
}))

type EventHandler = (event: unknown) => void
const handlers: EventHandler[] = []
const respondSecret = vi.fn().mockResolvedValue({ ok: true })
window.cogent = {
  engineRequest: vi.fn().mockResolvedValue([]),
  respondSecret,
  onEngineEvent: (handler: EventHandler) => {
    handlers.push(handler)
    return () => {}
  }
} as unknown as typeof window.cogent

const emit = (event: Parameters<EventHandler>[0]): void => {
  for (const handler of [...handlers]) handler(event)
}

const SID = 's-secret'
const initialState = { ...useChatStore.getState() }
beforeEach(() => {
  useChatStore.setState(initialState, true)
  respondSecret.mockReset().mockResolvedValue({ ok: true })
  useChatStore.setState({
    activeSessionId: SID,
    bySession: { [SID]: emptyBucket() }
  })
})

bindEngineEvents()

describe('通用凭据事件', () => {
  it('secret.requested 建立挂起卡片（无值），secret.resolved 移除；终态清空', () => {
    emit({
      method: 'secret.requested',
      params: { sessionId: SID, requestId: 'r1', label: '登录', reason: '测试', delivery: 'ref', fields: [{ name: 'password', label: '密码' }] }
    })
    expect(useChatStore.getState().bySession[SID]!.pendingSecrets).toEqual([{
      requestId: 'r1', label: '登录', reason: '测试', delivery: 'ref', fields: [{ name: 'password', label: '密码' }]
    }])
    emit({ method: 'secret.resolved', params: { sessionId: SID, requestId: 'r1', status: 'saved' } })
    expect(useChatStore.getState().bySession[SID]!.pendingSecrets).toEqual([])

    useChatStore.setState((state) => ({
      bySession: { ...state.bySession, [SID]: { ...state.bySession[SID]!, runtime: { ...state.bySession[SID]!.runtime, running: true, runId: 'run-1' } } }
    }))
    emit({ method: 'secret.requested', params: { sessionId: SID, requestId: 'r2', label: '登录', reason: '测试', delivery: 'file' } })
    emit({ method: 'run.completed', params: { sessionId: SID, runId: 'run-1', messages: [] } })
    expect(useChatStore.getState().bySession[SID]!.pendingSecrets).toEqual([])
  })

  it('respondSecret 成功移除挂起，IPC 失败保留卡片供重试', async () => {
    emit({ method: 'secret.requested', params: { sessionId: SID, requestId: 'r3', label: '登录', reason: '测试', delivery: 'ref' } })
    const action = () => useChatStore.getState().respondSecret('r3', { action: 'decline' })
    respondSecret.mockRejectedValueOnce(new Error('保存失败'))
    await expect(action()).rejects.toThrow('保存失败')
    expect(useChatStore.getState().bySession[SID]!.pendingSecrets).toHaveLength(1)
    await action()
    expect(respondSecret).toHaveBeenLastCalledWith('r3', { action: 'decline' })
    expect(useChatStore.getState().bySession[SID]!.pendingSecrets).toEqual([])
  })
})
