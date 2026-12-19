/** 使用真实主文档守卫，核对工作区查询归属和监听释放。 */
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { IPC } from '../../../../src/shared/ipc'
import type { RpcEvent } from '../../../../src/protocol'
import type { IpcDeps } from '../../../../src/electron/main/ipc/context'
import { registerTrustedContents } from '../../../../src/electron/main/ipc/trusted'
import { registerWorkspaceContextIpc } from '../../../../src/electron/main/ipc/workspace-context'

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>())
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: never) => handlers.set(channel, handler) } }))
afterEach(() => { handlers.clear(); vi.useRealTimers() })

function page() {
  const url = 'https://workspace.test/index.html'
  const frame = { url, isDestroyed: () => false }
  const contents = Object.assign(new EventEmitter(), { getURL: () => url, mainFrame: frame, isDestroyed: () => false, send: vi.fn() })
  registerTrustedContents(contents as unknown as WebContents, 'main', url)
  return { contents, event: { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent }
}

function setup() {
  let sink: ((event: RpcEvent, generation: number) => void) | undefined
  let deliver: ((event: RpcEvent) => void) | undefined
  const generation = 2
  const lifecycle = new AbortController()
  type Submit = { input: { sessionId: string; inputId: string }; workspace: { bindingId: string } }
  const request = vi.fn((method: string, value: unknown, requestGeneration: number) => {
    expect(requestGeneration).toBe(generation)
    if (method !== 'agent.submitDesktop') return Promise.resolve({ ok: true })
    const { input: { sessionId, inputId } } = value as Submit
    const runId = 'run-' + inputId
    deliver?.({ jsonrpc: '2.0', method: 'run.started', params: { sessionId, turnId: inputId, runId } })
    return Promise.resolve({ runId, turnId: inputId })
  })
  const unsubscribe = vi.fn()
  registerWorkspaceContextIpc({ getWindow: () => null, host: {
    getGeneration: () => generation, getStatus: () => ({ workspaceContextVersion: 1 }), requestAtGeneration: request,
    setWorkspaceStatusSink: (next: typeof sink) => { sink = next ?? undefined },
    subscribeEvents: (listener: typeof deliver) => { deliver = listener; return unsubscribe }
  } } as unknown as IpcDeps, lifecycle.signal)
  const submit = async (event: IpcMainInvokeEvent, sessionId: string) => {
    await handlers.get(IPC.desktopSubmit)!(event, { input: { sessionId, inputId: 'input-' + sessionId, text: '问题' },
      snapshot: { status: 'unavailable' } })
    const [, payload] = request.mock.calls.findLast(([method, payload]) =>
      method === 'agent.submitDesktop' && (payload as Submit).input.sessionId === sessionId)!
    return (payload as Submit).workspace.bindingId
  }
  const query = (sessionId: string, bindingId: string, requestId: string) =>
    sink?.({ jsonrpc: '2.0', method: 'workspace.status.request', params: { sessionId, bindingId, requestId, offset: 0 } }, generation)
  return { lifecycle, request, submit, query, unsubscribe, generation }
}

it('并行运行共享同一组文档监听，导航只撤销所属文档的运行，并清掉在途计时器', async () => {
  vi.useFakeTimers()
  const a = page(), b = page()
  const listenerCount = a.contents.listenerCount('did-start-navigation')
  const ctx = setup()
  try {
    const bindings = await Promise.all(Array.from({ length: 12 }, (_, i) => ctx.submit(a.event, 'a-' + i)))
    const other = await ctx.submit(b.event, 'b')
    expect(a.contents.listenerCount('did-start-navigation')).toBe(listenerCount + 1)
    // 请求侧给每个绑定唯一关联；提交顺序不影响导航释放数量。
    ctx.query('a-11', bindings[11], 'query-a')
    ctx.query('b', other, 'query-b')
    expect(a.contents.send).toHaveBeenCalledWith(IPC.workspaceStatusRequest, expect.objectContaining({ requestId: 'query-a' }), 'unknown')
    expect(b.contents.send).toHaveBeenCalledWith(IPC.workspaceStatusRequest, expect.objectContaining({ requestId: 'query-b' }), 'unknown')
    expect(vi.getTimerCount()).toBe(2)
    a.contents.emit('did-start-navigation', {}, 'https://workspace.test/index.html', false, true)
    expect(a.contents.listenerCount('did-start-navigation')).toBe(listenerCount)
    const revoked = ctx.request.mock.calls.filter(([method]) => method === 'workspace.status.revoke')
    expect(revoked).toHaveLength(12)
    expect(revoked.some(([, params]) => (params as { bindingId: string }).bindingId === other)).toBe(false)
    expect(vi.getTimerCount()).toBe(1)
    await handlers.get(IPC.workspaceStatusResult)!(b.event, { requestId: 'query-b', value: { status: 'disabled' } })
    expect(ctx.request).toHaveBeenCalledWith('workspace.status.result', { requestId: 'query-b', value: { status: 'disabled' } }, ctx.generation)
    expect(vi.getTimerCount()).toBe(0)
  } finally { ctx.lifecycle.abort() }
  expect(ctx.unsubscribe).toHaveBeenCalledOnce()
})

it('100 个桌面文档逐一销毁后，工作区查询计时器与订阅回到基线', async () => {
  vi.useFakeTimers()
  const ctx = setup()
  const events = ['did-start-navigation', 'render-process-gone', 'destroyed']
  try {
    for (let index = 0; index < 100; index++) {
      const { contents, event } = page()
      const baseline = events.map(event => contents.listenerCount(event))
      const sessionId = `lifecycle-${index}`
      const binding = await ctx.submit(event, sessionId)
      ctx.query(sessionId, binding, `query-${index}`)
      expect(vi.getTimerCount()).toBe(1)
      contents.emit('destroyed')
      expect(vi.getTimerCount()).toBe(0)
      expect(events.map(event => contents.listenerCount(event))).toEqual([...baseline.slice(0, -1), 0])
    }
    expect(ctx.request.mock.calls.filter(([method]) => method === 'workspace.status.revoke')).toHaveLength(100)
  } finally { ctx.lifecycle.abort() }
  expect(ctx.unsubscribe).toHaveBeenCalledOnce()
})
