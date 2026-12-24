/** OAuth 状态只有在壳确认加密提交后才可见，取消和并发刷新不能挂死。 */
import { describe, expect, it, vi } from 'vitest'
import { McpSecretBridge, type McpOAuthPersistRequest } from '../../../../src/host/runtime/mcp/secrets'

describe('McpSecretBridge', () => {
  it('仅已保存Token算授权，注册元数据、别的服务器与已清空快照不算', () => {
    const bridge = new McpSecretBridge()
    const serverUrl = 'https://mcp.example'
    bridge.sync({ oauthStates: {
      token: { serverUrl, tokens: { access_token: 'saved', token_type: 'Bearer' } },
      refresh: { serverUrl, tokens: { refresh_token: 'refresh', token_type: 'Bearer' } },
      registered: { serverUrl, clientId: 'registered-only' }
    } })
    expect(bridge.isAuthorized('token', serverUrl)).toBe(true)
    expect(bridge.isAuthorized('refresh', serverUrl)).toBe(true)
    expect(bridge.isAuthorized('registered', serverUrl)).toBe(false)
    expect(bridge.isAuthorized('missing', serverUrl)).toBe(false)
    expect(bridge.isAuthorized('token', 'https://other.example')).toBe(false)
    bridge.sync({ oauthStates: {} })
    expect(bridge.isAuthorized('token', serverUrl)).toBe(false)
    bridge.dispose()
  })
  it('等待持久化确认，失败保留旧状态；无壳存储时拒绝保存', async () => {
    const requests: McpOAuthPersistRequest[] = []
    const bridge = new McpSecretBridge({ persist: request => requests.push(request) })
    const url = 'https://mcp.example/server'
    bridge.sync({ oauthStates: { server: { serverUrl: url, oauthState: 'old' } } })
    const store = bridge.stateStore('server', url)
    const pending = store.save({ serverUrl: url, oauthState: 'new' })
    expect(await store.load()).toEqual({ serverUrl: url, oauthState: 'old' })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    bridge.completePersistence({ requestId: requests[0].requestId })
    await pending
    expect(await store.load()).toEqual({ serverUrl: url, oauthState: 'new' })
    const failed = Promise.resolve(store.save({ serverUrl: url, oauthState: 'lost' })).catch((error: unknown) => error)
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    bridge.completePersistence({ requestId: requests[1].requestId, error: '磁盘已满' })
    expect(await failed).toEqual(new Error('MCP OAuth 凭据保存失败：磁盘已满'))
    expect((await store.load())?.oauthState).toBe('new')
    await expect(new McpSecretBridge().stateStore('server', url).save({ serverUrl: url })).rejects.toThrow('安全凭据存储')
    bridge.dispose()
  })

  it('同服务器刷新串行且失败释放锁，关闭拒绝在途写入', async () => {
    const sent = vi.fn()
    const bridge = new McpSecretBridge({ persist: sent })
    const store = bridge.stateStore('server', 'https://mcp.example')
    const order: number[] = []
    let release!: () => void
    const first = store.withRefreshLock(async () => {
      order.push(1)
      await new Promise<void>(resolve => { release = resolve })
      order.push(2)
      throw new Error('刷新失败')
    }).catch((error: unknown) => error)
    const second = store.withRefreshLock(() => { order.push(3); return Promise.resolve() })
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual([1])
    release()
    await first
    await second
    expect(order).toEqual([1, 2, 3])
    const pending = Promise.resolve(store.save({ serverUrl: 'https://mcp.example' })).catch((error: unknown) => error)
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce())
    bridge.dispose()
    expect(await pending).toEqual(new Error('MCP OAuth 凭据保存失败：Host 已关闭'))
    expect(await store.load()).toBeUndefined()
  })

  it('并发save/delete按调用顺序等待壳确认；不同key不互阻，失败后可继续', async () => {
    const requests: McpOAuthPersistRequest[] = []
    const bridge = new McpSecretBridge({ persist: request => requests.push(request) })
    const url = 'https://mcp.example', store = bridge.stateStore('one', url)
    const first = Promise.resolve(store.save({ serverUrl: url, oauthState: 'first' }))
    const removed = bridge.removeState('one')
    const last = Promise.resolve(store.save({ serverUrl: url, oauthState: 'last' }))
    const other = Promise.resolve(bridge.stateStore('two', url).save({ serverUrl: url }))
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      expect(requests.map(request => request.key)).toEqual(['one', 'two'])
      bridge.completePersistence({ requestId: requests[1].requestId }); await other
      bridge.completePersistence({ requestId: requests[0].requestId }); await first
      await vi.waitFor(() => expect(requests).toHaveLength(3))
      expect(requests[2]).not.toHaveProperty('state')
      expect((await store.load())?.oauthState).toBe('first')
      bridge.completePersistence({ requestId: requests[2].requestId }); await removed
      expect(await store.load()).toBeUndefined()
      await vi.waitFor(() => expect(requests).toHaveLength(4))
      expect(requests[3].state).toMatchObject({ oauthState: 'last' })
      const rejected = expect(last).rejects.toThrow('写盘失败')
      bridge.completePersistence({ requestId: requests[3].requestId, error: '写盘失败' }); await rejected
      const retry = Promise.resolve(store.save({ serverUrl: url, oauthState: 'retry' }))
      await vi.waitFor(() => expect(requests).toHaveLength(5))
      bridge.completePersistence({ requestId: requests[4].requestId }); await retry
      expect((await store.load())?.oauthState).toBe('retry')
    } finally { bridge.dispose() }
  })

  it('刷新锁内save不自等，删除等待整个刷新；调用后修改候选不改变发出的字节', async () => {
    const requests: McpOAuthPersistRequest[] = []
    const bridge = new McpSecretBridge({ persist: request => requests.push(request) })
    const url = 'https://mcp.example', store = bridge.stateStore('server', url)
    const candidate = { serverUrl: url, oauthState: 'fixed' }
    let written!: () => void
    const writing = new Promise<void>(resolve => { written = resolve })
    const refresh = store.withRefreshLock(async () => { const save = store.save(candidate); written(); await save })
    await writing
    candidate.oauthState = 'mutated'
    const removed = bridge.removeState('server')
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0].state).toMatchObject({ oauthState: 'fixed' })
    bridge.completePersistence({ requestId: requests[0].requestId }); await refresh
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    bridge.completePersistence({ requestId: requests[1].requestId }); await removed
    expect(await store.load()).toBeUndefined(); bridge.dispose()
  })

  it('确认后dispose发生在await续体之前也不复活内存，排队中的失效登录不发持久化', async () => {
    const requests: McpOAuthPersistRequest[] = []
    const bridge = new McpSecretBridge({ persist: request => requests.push(request) })
    const url = 'https://mcp.example', store = bridge.stateStore('server', url)
    const pending = Promise.resolve(store.save({ serverUrl: url, oauthState: 'late' }))
    const rejected = expect(pending).rejects.toThrow('已关闭')
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    bridge.completePersistence({ requestId: requests[0].requestId }); bridge.dispose(); await rejected
    expect(await store.load()).toBeUndefined()

    const sent = vi.fn(), next = new McpSecretBridge({ persist: sent })
    let release!: () => void
    const gate = next.stateStore('server', url).withRefreshLock(() => new Promise<void>(resolve => { release = resolve }))
    await vi.waitFor(() => expect(release).toBeDefined())
    let valid = true
    const queued = next.stateStore('server', url, () => { if (!valid) throw new Error('登录已失效') }).save({ serverUrl: url })
    const expired = expect(queued).rejects.toThrow('登录已失效')
    valid = false; release(); await gate; await expired
    expect(sent).not.toHaveBeenCalled(); next.dispose()
  })
})
