/** 宿主呈现桥：独立版零请求、初始读与事件竞态、移窗及销毁撤销。 */
import { expect, it, vi } from 'vitest'
import { createHostBridge, type HostBridgeTransport } from '../../../src/electron/preload/host-bridge'
import { createImBridge } from '../../../src/electron/preload/im-bridge'
import { IM_IPC } from '../../../src/shared/im'
import { IM3_HOST_IPC, initialPresentation, STANDALONE_PRESENTATION } from '../../../src/shared/presentation'

function fixture() {
  const listeners = new Map<string, (event: unknown, value: unknown) => void>()
  const transport = {
    invoke: vi.fn<HostBridgeTransport['invoke']>(),
    on: (channel: string, listener: (event: unknown, value: unknown) => void) => { listeners.set(channel, listener) },
    removeListener: (channel: string) => { listeners.delete(channel) }
  }
  return { transport, listeners }
}
it('独立壳不订阅或请求 IM3，呈现快照稳定且宿主能力明确不可用', async () => {
  const { transport, listeners } = fixture()
  const bridge = createHostBridge(transport, STANDALONE_PRESENTATION)
  await bridge.synchronize()
  expect(bridge.api.getPresentation()).toBe(STANDALONE_PRESENTATION)
  await expect(bridge.api.detach()).rejects.toThrow('宿主能力不可用')
  expect(transport.invoke).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})
it('IM 名称变更优先于迟到的初始值，页面关闭后释放监听', async () => {
  const { transport, listeners } = fixture()
  transport.invoke.mockResolvedValue({ status: 'ready', name: '初始值' })
  const bridge = createImBridge(transport, true)
  const updated = vi.fn()
  bridge.api.onAccountChanged(updated)
  const initial = bridge.synchronize()
  const next = { status: 'ready', name: '新名字' }
  listeners.get(IM_IPC.changed)!({}, next)
  await initial
  expect(bridge.api.getAccount()).toEqual(next)
  expect(updated).toHaveBeenCalledExactlyOnceWith(next)
  expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(IM_IPC.account)
  bridge.dispose()
  expect(listeners.size).toBe(0)
  expect(bridge.api.getAccount().name).toBeNull()
})
it('首次同步的迟到结果不能覆盖较新的呈现事件', async () => {
  const { transport, listeners } = fixture()
  let resolve!: (value: unknown) => void
  transport.invoke.mockReturnValue(new Promise(done => { resolve = done }))
  const bridge = createHostBridge(transport, { mode: 'embedded', migrating: false })
  const updates = vi.fn()
  bridge.api.onPresentationChanged(updates)
  const ready = bridge.synchronize()
  listeners.get(IM3_HOST_IPC.changed)!({}, { mode: 'detached', migrating: false })
  resolve({ mode: 'embedded', migrating: false })
  await ready
  expect(bridge.api.getPresentation().mode).toBe('detached')
  expect(updates).toHaveBeenCalledOnce()
})
it('移窗调用只发窄渠道，销毁撤销监听及迟到响应', async () => {
  const { transport, listeners } = fixture()
  const bridge = createHostBridge(transport, { mode: 'embedded', migrating: false })
  transport.invoke.mockResolvedValue({ mode: 'detached', migrating: false })
  await expect(bridge.api.detach()).resolves.toEqual({ mode: 'detached', migrating: false })
  expect(transport.invoke).toHaveBeenLastCalledWith(IM3_HOST_IPC.detach)
  let resolve!: (value: unknown) => void
  transport.invoke.mockReturnValue(new Promise(done => { resolve = done }))
  const pending = bridge.api.attach()
  bridge.dispose(); bridge.dispose()
  resolve({ mode: 'embedded', migrating: false })
  await expect(pending).rejects.toThrow('宿主能力不可用')
  expect(listeners.size).toBe(0)
})
it('argv 初值区分呈现模式，非法值明确拒绝', () => {
  expect(initialPresentation([])).toBe(STANDALONE_PRESENTATION)
  expect(initialPresentation(['--im3-plugin-presentation=embedded']).mode).toBe('embedded')
  expect(() => initialPresentation(['--im3-plugin-presentation=demo'])).toThrow('无效')
})
it('并发移窗与状态推送之后的迟到应答不回滚较新的呈现', async () => {
  const { transport, listeners } = fixture()
  const resolves: Array<(value: unknown) => void> = []
  transport.invoke.mockImplementation(() => new Promise(resolve => { resolves.push(resolve) }))
  const bridge = createHostBridge(transport, { mode: 'embedded', migrating: false })
  const detach = bridge.api.detach()
  const attach = bridge.api.attach()
  resolves[1]({ mode: 'embedded', migrating: false }); await attach
  resolves[0]({ mode: 'detached', migrating: false }); await detach
  expect(bridge.api.getPresentation().mode).toBe('embedded')
  const old = bridge.api.attach()
  listeners.get(IM3_HOST_IPC.changed)!({}, { mode: 'detached', migrating: false })
  resolves[2]({ mode: 'embedded', migrating: false }); await old
  expect(bridge.api.getPresentation().mode).toBe('detached')
})
it('迁移中与最终事件先于应答到达时，最终快照允许下一轮收回', async () => {
  const { transport, listeners } = fixture()
  let resolve!: (value: unknown) => void
  transport.invoke.mockReturnValue(new Promise(done => { resolve = done }))
  const bridge = createHostBridge(transport, { mode: 'embedded', migrating: false })
  const detach = bridge.api.detach()
  listeners.get(IM3_HOST_IPC.changed)!({}, { mode: 'embedded', migrating: true })
  listeners.get(IM3_HOST_IPC.changed)!({}, { mode: 'detached', migrating: false })
  resolve({ mode: 'detached', migrating: false })
  await detach
  expect(bridge.api.getPresentation()).toEqual({ mode: 'detached', migrating: false })
  transport.invoke.mockResolvedValue({ mode: 'embedded', migrating: false })
  await bridge.api.attach()
  expect(bridge.api.getPresentation()).toEqual({ mode: 'embedded', migrating: false })
  bridge.dispose()
})
