/**
 * 结算与消息队列（docs/计划/子会话座实现.md §3.6）：一条有序队列、合批、投递路由与时效核对。
 * 端口是假的：这里只钉队列自己的决定，投递到父会话之后的语义在服务与运行时测试里。
 */
import { describe, expect, it, vi } from 'vitest'
import type { SubagentTurnOrigin, SubagentUsageSummary } from '../../../../src/protocol'
import type { Delivery, HostMessageOrigin, SubagentServicePorts, SubagentUsageSource } from '../../../../src/host/runtime/subagents/types'
import { SettlementQueue } from '../../../../src/host/runtime/subagents/settlement'

function setup(overrides: Partial<SubagentServicePorts> = {}) {
  const state = { parent: 'active' as 'active' | 'archived' | 'missing', busy: false, delivery: 'started' as Delivery }
  const calls = {
    deliver: vi.fn<(sessionId: string, text: string, origin: SubagentTurnOrigin, usage: SubagentUsageSummary | undefined) => Delivery>(() => state.delivery),
    steer: vi.fn<(sessionId: string, text: string, origin: HostMessageOrigin) => Promise<boolean>>(() => Promise.resolve(true)),
    noteUsage: vi.fn<(sessionId: string, usage: SubagentUsageSummary, source: SubagentUsageSource) => void>()
  }
  const ports = {
    parentState: () => state.parent,
    parentBusy: () => state.busy,
    deliver: calls.deliver,
    steerParent: calls.steer,
    noteUsage: calls.noteUsage,
    ...overrides
  } as unknown as SubagentServicePorts
  const queue = new SettlementQueue('parent-1', ports)
  return { queue, state, ...calls }
}

const item = (text: string, overrides: { names?: string[]; usage?: SubagentUsageSummary; valid?: () => boolean; prefixOnly?: boolean } = {}) => ({
  kind: 'settlement' as const,
  text,
  names: overrides.names ?? ['reviewer'],
  usage: overrides.usage,
  ...(overrides.valid !== undefined && { valid: overrides.valid }),
  ...(overrides.prefixOnly !== undefined && { prefixOnly: overrides.prefixOnly })
})

describe('路由 · 父会话空闲：起合成回合', () => {
  it('空闲时一条入队即送达；来源名与原样用量随行', () => {
    const { queue, deliver } = setup()
    const usage: SubagentUsageSummary = { calls: 1, input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11 }
    expect(queue.enqueue(item('通知', { names: ['planner', 'reviewer'], usage }))).toBe('started')
    const [sessionId, text, origin, sent] = deliver.mock.calls[0]
    expect(sessionId).toBe('parent-1')
    expect(text).toBe('通知')
    expect(origin).toEqual({ kind: 'subagent', names: ['planner', 'reviewer'] })
    expect(sent).toEqual(usage)
    expect(queue.pending).toBe(0)
  })

  it('挂起期间积压的条目恢复后合成一条送达（合批）：正文按序拼接，来源去重、用量与次数相加', () => {
    const { queue, state, deliver } = setup()
    state.parent = 'archived'
    queue.enqueue(item('通知一', { usage: { calls: 1, input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11 } }))
    queue.enqueue(item('通知二', { names: ['planner'], usage: { calls: 2, input: 20, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 22 } }))
    expect(deliver).not.toHaveBeenCalled()
    state.parent = 'active'
    queue.flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    const [, text, origin, usage] = deliver.mock.calls[0]
    expect(text).toBe('通知一\n\n通知二')
    expect(origin).toEqual({ kind: 'subagent', names: ['reviewer', 'planner'] })
    expect(usage).toMatchObject({ calls: 3, input: 30, totalTokens: 33 })
    expect(queue.pending).toBe(0)
  })

  it('父会话在忙：先留在队列不抢先 steer；纯文本收尾后经 flush 另起合成回合', () => {
    const { queue, state, deliver, steer } = setup()
    state.busy = true
    const usage: SubagentUsageSummary = { calls: 1, input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7 }
    expect(queue.enqueue(item('通知一', { usage }))).toBe('busy')
    expect(queue.enqueue(item('通知二'))).toBe('busy')
    // 纯文本回合进行中不会主动 steer，避免打断正在收尾的用户回复
    expect(steer).not.toHaveBeenCalled()
    expect(deliver).not.toHaveBeenCalled()
    expect(queue.pending).toBe(2)

    state.busy = false
    queue.flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver.mock.calls[0][1]).toBe('通知一\n\n通知二')
    expect(queue.pending).toBe(0)
  })

  it('父会话工具批次边界：drainForActiveToolBatch 合批经 steer 合流并补记用量；投不进去就放回队首保序', async () => {
    const { queue, state, steer, noteUsage, deliver } = setup()
    state.busy = true
    const usage: SubagentUsageSummary = { calls: 1, input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7 }
    expect(queue.enqueue(item('通知一', { usage }))).toBe('busy')
    await queue.drainForActiveToolBatch()
    expect(steer).toHaveBeenCalledTimes(1)
    expect(steer.mock.calls[0][1]).toBe('通知一')
    // 来源随消息同行：父会话落盘这条时写来源条目，历史投影据它还原这一回合的子会话用量
    expect(steer.mock.calls[0][2]).toEqual({ names: ['reviewer'], usage })
    expect(noteUsage).toHaveBeenCalledWith('parent-1', expect.objectContaining({ calls: 1, totalTokens: 7 }), 'host')
    expect(queue.pending).toBe(0)

    // 工具批次排空被拒（回合中止/收尾中）：放回队首，后到的不插队，回合结束后按序经合成回合补送
    steer.mockResolvedValueOnce(false)
    expect(queue.enqueue(item('一'))).toBe('busy')
    await queue.drainForActiveToolBatch()
    expect(queue.enqueue(item('二'))).toBe('busy')
    state.busy = false
    queue.flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver.mock.calls[0][1]).toBe('一\n\n二')
    expect(queue.pending).toBe(0)
  })

  it('工具批次排空在途又到新结算：同一批次内串行续推进 steer，不漏在下一轮', async () => {
    const { queue, state, steer } = setup()
    state.busy = true
    let releaseFirstSteer!: () => void
    steer.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          releaseFirstSteer = () => resolve(true)
        })
    )
    queue.enqueue(item('先到'))
    const draining = queue.drainForActiveToolBatch()
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1))
    // 第一批 steer 还在 await：后到的留在队列里，等第一批落地后同一边界继续送进 steer
    expect(queue.enqueue(item('后到'))).toBe('busy')
    releaseFirstSteer()
    await draining
    expect(steer.mock.calls.map((call) => call[1])).toEqual(['先到', '后到'])
    expect(queue.pending).toBe(0)
  })
})

describe('路由 · 不可送达的父会话', () => {
  it('归档：挂起，恢复（flush）后再送', () => {
    const { queue, state, deliver } = setup()
    state.parent = 'archived'
    expect(queue.enqueue(item('通知'))).toBe('held')
    expect(queue.pending).toBe(1)
    expect(deliver).not.toHaveBeenCalled()
    state.parent = 'active'
    queue.flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(queue.pending).toBe(0)
  })

  it('已删除：丢弃，不留待发', () => {
    const { queue, state, deliver } = setup()
    state.parent = 'missing'
    queue.enqueue(item('一'))
    queue.enqueue(item('二'))
    expect(deliver).not.toHaveBeenCalled()
    expect(queue.pending).toBe(0)
  })

  it('出队核时效：valid() 为假的不送（停滞提醒在挂起期间已过时）', () => {
    const { queue, deliver } = setup()
    queue.enqueue(item('过时的提醒', { valid: () => false }))
    expect(deliver).not.toHaveBeenCalled()
    expect(queue.pending).toBe(0)
  })
})

describe('代送与等待', () => {
  it('prefixOnly 与 requeue 的条目不经合成回合，由下一回合首次模型请求前按序交出', () => {
    const { queue, deliver } = setup()
    queue.enqueue(item('只走前缀的通知', { prefixOnly: true }))
    queue.requeue(item('失败交还的通知'))
    expect(deliver).not.toHaveBeenCalled()
    const taken = queue.takePrefix()
    expect(taken.map((entry) => entry.text)).toEqual(['只走前缀的通知', '失败交还的通知'])
    expect(queue.pending).toBe(0)
  })

  it('交还消息保留原始投递顺序，不被后到的普通通知插到前面', () => {
    const { queue, state } = setup()
    state.parent = 'archived'
    queue.enqueue(item('完成通知'))
    queue.requeue(item('进度消息-1'))
    queue.requeue(item('进度消息-2'))
    expect(queue.takePrefix().map((entry) => entry.text)).toEqual(['进度消息-1', '进度消息-2', '完成通知'])
    expect(queue.pending).toBe(0)
  })

  it('snapshot 与 hydrate 过滤临时 stall 提醒，防止过期提醒在重启后复活', () => {
    const { queue, state } = setup()
    state.parent = 'archived'
    queue.enqueue({ kind: 'stall', text: '旧停滞提醒', names: ['worker'], usage: undefined })
    queue.enqueue(item('正式结算'))
    expect(queue.snapshot().map((entry) => entry.text)).toEqual(['正式结算'])

    queue.hydrate(true, [
      { kind: 'stall', text: '磁盘旧停滞提醒', names: ['worker'], prefixOnly: false },
      { kind: 'settlement', text: '磁盘正式结算', names: ['worker'], prefixOnly: false }
    ])
    expect(queue.takePrefix().map((entry) => entry.text)).toEqual(['磁盘正式结算'])
  })

  it('takePrefix 也核对时效；交出的条目不再留在队列里', () => {
    const { queue } = setup()
    queue.enqueue(item('作废', { prefixOnly: true, valid: () => false }))
    queue.enqueue(item('有效', { prefixOnly: true }))
    expect(queue.takePrefix().map((entry) => entry.text)).toEqual(['有效'])
  })

  it('waitForInput：入队即唤醒返回 true；超时与中止返回 false；等待不消费输入', async () => {
    const { queue, state } = setup()
    // 归档态：条目入队但送不出去，才能验证「等待不消费输入」
    state.parent = 'archived'
    const waiting = queue.waitForInput(60_000, undefined)
    queue.enqueue(item('新输入'))
    await expect(waiting).resolves.toBe(true)
    expect(queue.pending).toBe(1)
    await expect(queue.waitForInput(5, undefined)).resolves.toBe(false)
    const controller = new AbortController()
    const aborted = queue.waitForInput(60_000, controller.signal)
    controller.abort()
    await expect(aborted).resolves.toBe(false)
  })

  it('已删除父会话：dropAll 清空全部待发', () => {
    const { queue, state } = setup()
    state.parent = 'archived'
    queue.enqueue(item('一'))
    queue.dropAll()
    expect(queue.pending).toBe(0)
  })

  it('父会话回退：只丢被移除子会话的待发，保留其他来源', () => {
    const { queue, state, deliver } = setup()
    state.parent = 'archived'
    queue.enqueue(item('被移除', { names: ['agent-1'] }))
    queue.enqueue(item('保留', { names: ['agent-2'] }))
    queue.enqueue(item('混合来源', { names: ['agent-1', 'agent-3'] }))
    queue.dropFor(new Set(['agent-1']))
    expect(queue.pending).toBe(1)
    state.parent = 'active'
    queue.flush()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver.mock.calls[0][1]).toBe('保留')
  })
})
