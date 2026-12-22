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
