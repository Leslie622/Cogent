/**
 * guest-sdk 单测：钉凭证链（票据→token→Bearer）与事件分发行为。
 * fetch/WebSocket 全部注入假实现，不碰真网络 —— 真链路由
 * tests/integration/http-auth.test.ts（Host 侧）与手动 webview 验收覆盖。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGuestSdk, type GuestCredentials } from '../../src/shared/guest-sdk'

const credentials: GuestCredentials = { ticket: 'TICKET', httpPort: 58000, scope: 'write' }

interface FakeWs {
  onopen: (() => void) | null
  onmessage: ((event: { data: string }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

function makeFakeTransport(autoOpen = true) {
  const ws: FakeWs = { onopen: null, onmessage: null, onclose: null, onerror: null }
  let lastWsUrl = ''
  const fetchCalls: Array<{ url: string; init: RequestInit }> = []
  const closed = vi.fn()
  // 默认 fetch 行为：exchange 成功、rpc 回显 result
  let rpcResponder: ((body: string) => unknown) | null = null
  const fetchImpl = vi.fn((url: string | URL, init?: RequestInit): Promise<Response> => {
    const href = String(url)
    fetchCalls.push({ url: href, init: init ?? {} })
    // RequestInit.body 在本测试恒为字符串（SDK 只发 JSON.stringify）
    const bodyText = (init?.body ?? '') as string
    if (href.endsWith('/auth/exchange')) {
      return Promise.resolve(new Response(JSON.stringify({ token: 'TOKEN', scope: 'write' }), { status: 200 }))
    }
    if (href.endsWith('/rpc')) {
      const body = rpcResponder?.(bodyText) ?? { jsonrpc: '2.0', id: 1, result: { ok: true } }
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
    }
    return Promise.resolve(new Response('{}', { status: 404 }))
  })
  // 回调经 getter/setter 转发到共享 ws 对象：SDK 挂在实例上，测试从共享对象触发
  const WebSocketImpl = class {
    constructor(url: string) {
      lastWsUrl = url
      // 构造后异步 open（对齐真实时序）
      if (autoOpen) setTimeout(() => this.onopen?.(), 0)
    }
    close(): void { closed() }
    get onopen(): (() => void) | null { return ws.onopen }
    set onopen(v: (() => void) | null) { ws.onopen = v }
    get onmessage(): ((event: { data: string }) => void) | null { return ws.onmessage }
    set onmessage(v: ((event: { data: string }) => void) | null) { ws.onmessage = v }
    get onclose(): (() => void) | null { return ws.onclose }
    set onclose(v: (() => void) | null) { ws.onclose = v }
    get onerror(): (() => void) | null { return ws.onerror }
    set onerror(v: (() => void) | null) { ws.onerror = v }
  }
  return {
    ws,
    fetchImpl,
    fetchCalls,
    WebSocketImpl,
    closed,
    lastWsUrl: () => lastWsUrl,
    setRpcResponder: (r: (body: string) => unknown) => (rpcResponder = r)
  }
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

function makeSdk(transport = makeFakeTransport()) {
  const sdk = createGuestSdk({
    getCredentials: () => Promise.resolve(credentials),
    fetchImpl: transport.fetchImpl as unknown as typeof fetch,
    WebSocketImpl: transport.WebSocketImpl as unknown as typeof WebSocket
  })
  return { sdk, transport }
}

describe('createGuestSdk', () => {
  it('ready：票据换 token（exchange 调用形状）+ WS 连接用 query token', async () => {
    const { sdk, transport } = makeSdk()
    await expect(sdk.ready()).resolves.toBe('write')
    const exchange = transport.fetchCalls.find((c) => c.url.endsWith('/auth/exchange'))
    expect(exchange?.init.body).toBe(JSON.stringify({ ticket: 'TICKET' }))
    expect(transport.lastWsUrl()).toBe('ws://127.0.0.1:58000/ws?token=TOKEN')
  })

  it('request：首个请求触发初始化，之后 Bearer token + JSON-RPC 帧出、result 返回', async () => {
    const { sdk, transport } = makeSdk()
    const result = await sdk.request('session.list', {})
    expect(result).toEqual({ ok: true })
    const rpc = transport.fetchCalls.find((c) => c.url.endsWith('/rpc'))
    expect(new Headers(rpc?.init.headers).get('authorization')).toBe('Bearer TOKEN')
    expect((JSON.parse((rpc?.init.body ?? '') as string) as { method: string }).method).toBe('session.list')
  })

  it('request 帧内业务错误 reject（error.message 抛出）', async () => {
    const { sdk, transport } = makeSdk()
    transport.setRpcResponder(() => ({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'nope' } }))
    await expect(sdk.request('session.list', {})).rejects.toThrow('nope')
  })

  it('request 传输层拒绝（403 越档）reject', async () => {
    const transport = makeFakeTransport()
    const sdk = createGuestSdk({
      getCredentials: () => Promise.resolve(credentials),
      fetchImpl: () => Promise.resolve(new Response('{"error":"forbidden"}', { status: 403 })),
      WebSocketImpl: transport.WebSocketImpl as unknown as typeof WebSocket
    })
    await expect(sdk.request('session.create', {})).rejects.toThrow('403')
  })

  it('onEvent：事件帧按 method 分发给订阅者，取消订阅后不再收', async () => {
    const { sdk, transport } = makeSdk()
    const received: string[] = []
    const off = sdk.onEvent('message.delta', (p) => received.push(p.delta))
    await sdk.ready()
    transport.ws.onmessage?.({
      data: JSON.stringify({ jsonrpc: '2.0', method: 'message.delta', params: { delta: 'hi' } })
    })
    // 响应帧（有 id）不分发
    transport.ws.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) })
    expect(received).toEqual(['hi'])
    off()
    transport.ws.onmessage?.({
      data: JSON.stringify({ jsonrpc: '2.0', method: 'message.delta', params: { delta: 'again' } })
    })
    expect(received).toEqual(['hi'])
  })

  it('凭证获取失败：ready 与 request 同一错误 reject', async () => {
    const transport = makeFakeTransport()
    const sdk = createGuestSdk({
      getCredentials: () => Promise.reject(new Error('HTTP 门未开')),
      fetchImpl: transport.fetchImpl as unknown as typeof fetch,
      WebSocketImpl: transport.WebSocketImpl as unknown as typeof WebSocket
    })
    await expect(sdk.ready()).rejects.toThrow('HTTP 门未开')
    await expect(sdk.request('session.list', {})).rejects.toThrow('HTTP 门未开')
  })

  it('构造和仅订阅均不取凭据，close后不能启动连接，也没有无人接住的初始化失败', async () => {
    const getCredentials = vi.fn(() => Promise.reject(new Error('不应访问IPC'))), transport = makeFakeTransport()
    const sdk = createGuestSdk({ getCredentials, fetchImpl: transport.fetchImpl as unknown as typeof fetch, WebSocketImpl: transport.WebSocketImpl as unknown as typeof WebSocket })
    sdk.onEvent('message.delta', () => {})
    await Promise.resolve()
    expect(getCredentials).not.toHaveBeenCalled()
    sdk.close(); sdk.close()
    await expect(sdk.ready()).rejects.toThrow('已关闭')
    expect(getCredentials).not.toHaveBeenCalled(); expect(transport.fetchCalls).toEqual([])
  })

  it('并发首请求只初始化一次，同毫秒请求仍有唯一递增ID', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(42)
    const { sdk, transport } = makeSdk()
    await Promise.all(Array.from({ length: 8 }, () => sdk.request('session.list', {})))
    expect(transport.fetchCalls.filter(call => call.url.endsWith('/auth/exchange'))).toHaveLength(1)
    const ids = transport.fetchCalls.filter(call => call.url.endsWith('/rpc')).map(call => (JSON.parse(call.init.body as string) as { id: number }).id)
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8]); sdk.close()
  })

  it('WS在open前close及时拒绝，握手不结束按初始化总期限拒绝并关闭socket', async () => {
    const transport = makeFakeTransport(false), { sdk } = makeSdk(transport)
    const started = sdk.ready(), rejected = expect(started).rejects.toThrow('事件流已断开')
    await vi.waitFor(() => expect(transport.ws.onclose).toBeTypeOf('function'))
    transport.ws.onclose?.(); await rejected
    expect(transport.closed).toHaveBeenCalledOnce()

    vi.useFakeTimers()
    const stalled = makeFakeTransport(false)
    const timed = createGuestSdk({ getCredentials: () => Promise.resolve(credentials), fetchImpl: stalled.fetchImpl as unknown as typeof fetch, WebSocketImpl: stalled.WebSocketImpl as unknown as typeof WebSocket, timeoutMs: 1000 })
    const timeout = expect(timed.ready()).rejects.toThrow('初始化超时')
    await vi.advanceTimersByTimeAsync(1001); await timeout
    expect(stalled.closed).toHaveBeenCalledOnce()
    await expect(timed.request('session.list', {})).rejects.toThrow('初始化超时')
  })

  it('close撤销未回来的凭据与在途HTTP，迟到IPC不重新兑换，订阅和socket被释放', async () => {
    let complete!: (value: GuestCredentials) => void
    const transport = makeFakeTransport()
    const lazy = createGuestSdk({ getCredentials: () => new Promise(resolve => { complete = resolve }), fetchImpl: transport.fetchImpl as unknown as typeof fetch, WebSocketImpl: transport.WebSocketImpl as unknown as typeof WebSocket })
    const rejected = expect(lazy.ready()).rejects.toThrow('已关闭')
    lazy.close(); await rejected; complete(credentials); await Promise.resolve()
    expect(transport.fetchCalls).toEqual([])

    const { sdk } = makeSdk(transport)
    await sdk.ready()
    const received = vi.fn(); sdk.onEvent('message.delta', received)
    transport.fetchImpl.mockImplementation(() => new Promise(() => {}))
    const pending = sdk.request('session.list', {}), stopped = expect(pending).rejects.toThrow('已关闭')
    await Promise.resolve(); await Promise.resolve()
    sdk.close(); await stopped
    expect(transport.closed).toHaveBeenCalledOnce(); expect(transport.ws.onmessage).toBeNull()
    expect(() => sdk.onEvent('message.delta', received)).toThrow('已关闭')
  })

  it('畸形事件不打断下一个合法帧，已连接的WS断开后不继续无事件的RPC', async () => {
    const { sdk, transport } = makeSdk(), received = vi.fn()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    sdk.onEvent('message.delta', received); await sdk.ready()
    expect(() => transport.ws.onmessage?.({ data: '{bad' })).not.toThrow()
    transport.ws.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method: 'message.delta', params: { delta: 'next' } }) })
    expect(received).toHaveBeenCalledOnce()
    transport.ws.onclose?.()
    await expect(sdk.request('session.list', {})).rejects.toThrow('事件流已断开')
    expect(transport.fetchCalls.filter(call => call.url.endsWith('/rpc'))).toHaveLength(0)
  })
})
