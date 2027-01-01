/** 请求取消包装的契约回归：保留pi准备结果/错误，阻止已取消或等待中被取消的后续请求。 */
import type { PrepareRequestContext } from '@earendil-works/pi-agent-core'
import { describe, expect, it, vi } from 'vitest'
import { createCogentHooks, wrapRequestCancellation } from '../../../src/host/runtime/hook-seat'

const request: PrepareRequestContext = {
  context: { messages: [] },
  thinkingLevel: 'off',
  model: {
    id: 'test', name: 'test', api: 'openai-completions', provider: 'test',
    baseUrl: 'http://127.0.0.1', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000, maxTokens: 100
  }
}

describe('请求准备的取消接力', () => {
  it('已取消时不运行原准备钩子', async () => {
    const abort = new AbortController()
    const reason = new Error('已停止')
    abort.abort(reason)
    const original = vi.fn()
    await expect(wrapRequestCancellation(original)(request, abort.signal)).rejects.toBe(reason)
    expect(original).not.toHaveBeenCalled()
  })

  it('等待原钩子期间停止，返回结果不能继续交付', async () => {
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const abort = new AbortController()
    const original = vi.fn(() => blocked)
    const running = wrapRequestCancellation(original)(request, abort.signal)
    expect(original).toHaveBeenCalledWith(request, abort.signal)
    const reason = new Error('等待期间已停止')
    abort.abort(reason)
    release()
    await expect(running).rejects.toBe(reason)
  })

  it('未取消时原准备结果与对象身份保持', async () => {
    const update = { context: { messages: [] } }
    const original = vi.fn(() => update)
    await expect(wrapRequestCancellation(original)(request)).resolves.toBe(update)
    expect(original).toHaveBeenCalledOnce()
  })

  it('原钩子的真实错误不被包装成取消', async () => {
    const error = new Error('上下文准备失败')
    await expect(wrapRequestCancellation(() => Promise.reject<undefined>(error))(request)).rejects.toBe(error)
    await expect(wrapRequestCancellation(undefined)(request)).resolves.toBeUndefined()
  })
})

describe('createCogentHooks 浏览器工具协商裁剪', () => {
  it('按 availableToolNames 精确注入 3 或 4 个浏览器工具，不整组泄露未协商工具', () => {
    const handlers = new Map<string, (event: unknown) => void>()
    let allowed: readonly string[] = ['browser_observe', 'browser_act', 'browser_verify']
    const ext = createCogentHooks({ browserToolsAvailable: () => allowed })
    const register = (name: string, fn: (event: unknown) => void) => { handlers.set(name, fn) }
    if (typeof ext === 'function') void ext({ on: register } as never)
    else void ext.factory({ on: register } as never)
    const beforeStart = handlers.get('before_agent_start')!

    const event1 = { systemPrompt: '', systemPromptOptions: { selectedTools: ['read', 'browser_evaluate', 'browser_observe'], sections: {} } }
    beforeStart(event1)
    expect(event1.systemPromptOptions.selectedTools).toEqual(['read', 'browser_observe', 'browser_act', 'browser_verify'])

    allowed = ['browser_observe', 'browser_act', 'browser_verify', 'browser_evaluate']
    const event2 = { systemPrompt: '', systemPromptOptions: { selectedTools: ['read'], sections: {} } }
    beforeStart(event2)
    expect(event2.systemPromptOptions.selectedTools).toEqual(['read', 'browser_observe', 'browser_act', 'browser_verify', 'browser_evaluate'])

    allowed = []
    const event3 = { systemPrompt: '', systemPromptOptions: { selectedTools: ['read', 'browser_observe', 'browser_evaluate'], sections: {} } }
    beforeStart(event3)
    expect(event3.systemPromptOptions.selectedTools).toEqual(['read'])
  })
})

describe('createCogentHooks 回合内权限与计划切换同步', () => {
  it('状态未变零开销；回合内切换按原始锚点 append-only 注入简短状态覆盖，不重播旧计划且不反复触发', async () => {
    const handlers = new Map<string, (event: unknown) => unknown>()
    let state: {
      role: 'main'
      permissionMode: 'auto' | 'ask'
      planEnabled: boolean
    } = { role: 'main', permissionMode: 'auto', planEnabled: false }
    let injectObsAfterLast = false

    const ext = createCogentHooks({
      permissionState: () => state,
      context: (messages) => {
        if (!injectObsAfterLast) return undefined
        return [...messages, { role: 'custom', customType: 'cogent-workspace-observation', content: 'obs', display: false, timestamp: 0 }]
      }
    })
    const register = (name: string, fn: (event: unknown) => unknown) => { handlers.set(name, fn) }
    if (typeof ext === 'function') void ext({ on: register } as never)
    else void ext.factory({ on: register } as never)

    const beforeStart = handlers.get('before_agent_start')!
    const onContext = handlers.get('context')!

    const u1 = { role: 'user', content: '先做规划再执行', timestamp: 1 }
    const a1 = { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'enter_plan', arguments: {} }], timestamp: 2 }
    const tr1 = { role: 'toolResult', toolCallId: 'c1', toolName: 'enter_plan', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 3 }
    const a2 = { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: {} }], timestamp: 4 }
    const tr2 = { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 5 }
    const a3 = { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'submit_plan', arguments: {} }], timestamp: 6 }
    const tr3 = { role: 'toolResult', toolCallId: 'c3', toolName: 'submit_plan', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 7 }

    // 回合开始记基线（auto, plan=false）
    beforeStart({ systemPrompt: '', systemPromptOptions: { selectedTools: [], sections: {} } })
    expect(await onContext({ messages: [u1] })).toBeUndefined()

    // 调用 enter_plan 后状态切为 plan=true，且测试紧跟工具结果的观察不被拆分
    state = { role: 'main', permissionMode: 'auto', planEnabled: true }
    injectObsAfterLast = true
    const afterEnter = (await onContext({ messages: [u1, a1, tr1] })) as { messages: Array<{ role: string; customType?: string; content?: unknown }> }
    expect(afterEnter.messages.map((m) => m.role === 'custom' ? m.customType : m.role))
      .toEqual(['user', 'assistant', 'toolResult', 'cogent-workspace-observation', 'cogent-state-update'])
    expect(String(afterEnter.messages[4].content)).toContain('<system-reminder>')
    expect(String(afterEnter.messages[4].content)).toContain('只读限制')
    expect(String(afterEnter.messages[4].content)).not.toContain('所有工具调用直接执行')

    // 下一工具轮状态不变：state-update 稳固留在原锚点（索引 3），保持 append-only 前缀缓存
    injectObsAfterLast = false
    const afterRead = (await onContext({ messages: [u1, a1, tr1, a2, tr2] })) as { messages: Array<{ role: string; customType?: string }> }
    expect(afterRead.messages.map((m) => m.role === 'custom' ? m.customType : m.role))
      .toEqual(['user', 'assistant', 'toolResult', 'cogent-state-update', 'assistant', 'toolResult'])

    // 同回合 submit_plan 获批退出：在末尾追加第二条简短覆盖提醒（不重播完整旧计划），第一条位置不动
    state = { role: 'main', permissionMode: 'auto', planEnabled: false }
    const afterApprove = (await onContext({ messages: [u1, a1, tr1, a2, tr2, a3, tr3] })) as { messages: Array<{ role: string; customType?: string; content?: unknown }> }
    expect(afterApprove.messages.map((m) => m.role === 'custom' ? m.customType : m.role))
      .toEqual(['user', 'assistant', 'toolResult', 'cogent-state-update', 'assistant', 'toolResult', 'assistant', 'toolResult', 'cogent-state-update'])
    expect(afterApprove.messages.slice(0, 6)).toEqual(afterRead.messages)
    expect(String(afterApprove.messages[8].content)).toContain('所有工具调用直接执行')
    expect(String(afterApprove.messages[8].content)).toContain('勿将无关旧计划当作当前任务')

    // 回合内压缩缩短消息数组：若当前状态与基线（auto, plan=false）一致，不再冗余重插提醒；若不同于基线才补一次
    expect(await onContext({ messages: [u1, a1] })).toBeUndefined()
    state = { role: 'main', permissionMode: 'auto', planEnabled: true }
    const afterCompactChanged = (await onContext({ messages: [u1] })) as { messages: Array<{ role: string; customType?: string; content?: unknown }> }
    expect(afterCompactChanged.messages.map((m) => m.role === 'custom' ? m.customType : m.role))
      .toEqual(['user', 'cogent-state-update'])

    // 紧邻上一轮 submit_plan 获批退出后立即重开计划模式：仅在紧接这一轮补一次简短覆盖提醒
    state = { role: 'main', permissionMode: 'auto', planEnabled: true }
    beforeStart({ systemPrompt: '', systemPromptOptions: { selectedTools: [], sections: {} } })
    const trApproved = {
      role: 'toolResult', toolCallId: 'c3', toolName: 'submit_plan',
      content: [{ type: 'text', text: '用户已批准你的计划，已退出计划模式' }],
      details: { approved: true }, isError: false, timestamp: 7
    }
    const u2 = { role: 'user', content: '改一下文件', timestamp: 8 }
    const a4 = { role: 'assistant', content: [{ type: 'text', text: '收到' }], timestamp: 9 }
    const u3 = { role: 'user', content: '只输出 123', timestamp: 10 }
    const reopened = (await onContext({ messages: [u1, a3, trApproved, u2] })) as { messages: Array<{ role: string; customType?: string; content?: unknown }> }
    expect(reopened.messages.map((m) => m.role === 'custom' ? m.customType : m.role))
      .toEqual(['user', 'assistant', 'toolResult', 'user', 'cogent-state-update'])
    expect(String(reopened.messages[4].content)).toContain('只读限制')

    // 再过一轮无关对话：上一轮已无相反计划回执，绝不再重复触发状态提醒
    beforeStart({ systemPrompt: '', systemPromptOptions: { selectedTools: [], sections: {} } })
    expect(await onContext({ messages: [u1, a3, trApproved, u2, a4, u3] })).toBeUndefined()

    // 上一轮在 submit_plan 获批后被 length 截断并经自动续写完成：续写消息属同一回合，重开计划仍补一次覆盖提醒
    state = { role: 'main', permissionMode: 'auto', planEnabled: true }
    beforeStart({ systemPrompt: '', systemPromptOptions: { selectedTools: [], sections: {} } })
    const aTrunc = { role: 'assistant', content: [{ type: 'text', text: '前半段' }], timestamp: 8 }
    const uCont = {
      role: 'user', content: '[cogent:continue]\n<system-reminder>续写</system-reminder>', timestamp: 9,
      cogentHostOrigin: { version: 1 as const, kind: 'continue' as const }
    }
    const aCont = { role: 'assistant', content: [{ type: 'text', text: '后半段' }], timestamp: 10 }
    const uAfterCont = { role: 'user', content: '新任务', timestamp: 11 }
    const reopenedAfterCont = (await onContext({ messages: [u1, a3, trApproved, aTrunc, uCont, aCont, uAfterCont] })) as {
      messages: Array<{ role: string; customType?: string; content?: unknown }>
    }
    expect(reopenedAfterCont.messages.at(-1)).toMatchObject({ role: 'custom', customType: 'cogent-state-update' })
    expect(String(reopenedAfterCont.messages.at(-1)?.content)).toContain('只读限制')

    // 若中间隔了一个独立合成回合（turn: true），则不再跨过该回合边界误触发旧计划回执覆盖
    beforeStart({ systemPrompt: '', systemPromptOptions: { selectedTools: [], sections: {} } })
    const uSyntheticTurn = {
      role: 'user', content: '[cogent:subagent] done', timestamp: 10,
      cogentHostOrigin: { version: 1 as const, kind: 'subagent' as const, turn: true as const, names: ['worker'] }
    }
    expect(await onContext({ messages: [u1, a3, trApproved, uSyntheticTurn, a4, uAfterCont] })).toBeUndefined()
  })
})
