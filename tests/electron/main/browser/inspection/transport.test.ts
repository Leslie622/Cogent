/** P6.1 传输解耦单测：CdpTransport、共享连接不误 detach、事件退订与外部页主帧 CDP 按键路由。 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { GuestInspector } from '../../../../../src/electron/main/browser/inspection/inspector'
import { ElectronCdpTransport, type CdpDetachListener, type CdpEventListener, type CdpTransport } from '../../../../../src/electron/main/browser/inspection/transport'
import { dispatchKeyPress } from '../../../../../src/electron/main/browser/control/keyboard'

function createFakeExternalTransport(initialAttached = true) {
  let attached = initialAttached
  const eventListeners = new Set<CdpEventListener>()
  const detachListeners = new Set<CdpDetachListener>()
  const attach = vi.fn(() => { attached = true })
  const detach = vi.fn(() => { attached = false })
  const send = vi.fn((method: string) => {
    if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame: { id: 'main' } } })
    if (method === 'Page.createIsolatedWorld') return Promise.resolve({ executionContextId: 7 })
    if (method === 'Runtime.evaluate') return Promise.resolve({ result: { value: 'ok' } })
    return Promise.resolve({})
  })
  const transport: CdpTransport = {
    ownsAttachment: false,
    isAlive: () => true,
    isAttached: () => attached,
    attach,
    detach,
    send: send as CdpTransport['send'],
    onEvent: listener => {
      eventListeners.add(listener)
      return () => { eventListeners.delete(listener) }
    },
    onDetach: listener => {
      detachListeners.add(listener)
      return () => { detachListeners.delete(listener) }
    }
  }
  return {
    transport, attach, detach, send, eventListeners, detachListeners,
    emitDetach: (reason?: string) => { for (const fn of [...detachListeners]) fn(reason) }
  }
}

describe('CdpTransport 与 GuestInspector 解耦', () => {
  it('共享外部传输已附加时不重复 attach，close 只退订监听不触发 detach', async () => {
    const fake = createFakeExternalTransport(true)
    const invalidated = vi.fn()
    const inspector = new GuestInspector(fake.transport, invalidated)
    const world = await inspector.start()
    expect(world).toEqual({ id: 'main', session: undefined, contextId: 7 })
    expect(fake.attach).not.toHaveBeenCalled()
    expect(fake.eventListeners.size).toBe(1)
    expect(fake.detachListeners.size).toBe(1)

    const evalRes = await inspector.evaluateScript('1+1', { isolated: false })
    expect(evalRes).toEqual({ value: 'ok', world: 'main' })

    inspector.close()
    expect(fake.detach).not.toHaveBeenCalled()
    expect(fake.eventListeners.size).toBe(0)
    expect(fake.detachListeners.size).toBe(0)
    expect(invalidated).not.toHaveBeenCalled()
  })

  it('外部连接被取消/断开时触发 invalidated 并清理监听', async () => {
    const fake = createFakeExternalTransport(false)
    const invalidated = vi.fn()
    const inspector = new GuestInspector(fake.transport, invalidated)
    await inspector.start()
    expect(fake.attach).toHaveBeenCalledTimes(1)

    fake.emitDetach('canceled_by_user')
    expect(inspector.signal.aborted).toBe(true)
    expect(invalidated).toHaveBeenCalledWith('网页调试连接已断开')
    expect(fake.eventListeners.size).toBe(0)
    expect(fake.detachListeners.size).toBe(0)
    expect(fake.detach).not.toHaveBeenCalled()
  })

  it('ElectronCdpTransport 转发 message/detach 并在 close 时 detach', () => {
    const dbg = Object.assign(new EventEmitter(), {
      attached: false,
      isAttached() { return this.attached },
      attach() { this.attached = true },
      detach() { this.attached = false },
      sendCommand: vi.fn(() => Promise.resolve({ ok: true }))
    })
    const guest = { isDestroyed: () => false, debugger: dbg } as unknown as WebContents
    const transport = new ElectronCdpTransport(guest)
    expect(transport.ownsAttachment).toBe(true)
    transport.attach()
    expect(transport.isAttached()).toBe(true)
    const events: string[] = []
    const offEvent = transport.onEvent(method => events.push(method))
    const offDetach = transport.onDetach(reason => events.push(reason ?? 'detached'))
    dbg.emit('message', {}, 'Page.enable', {})
    dbg.emit('detach', {}, 'target_closed')
    expect(events).toEqual(['Page.enable', 'target_closed'])
    offEvent()
    offDetach()
    expect(dbg.listenerCount('message')).toBe(0)
    expect(dbg.listenerCount('detach')).toBe(0)
    transport.detach()
    expect(transport.isAttached()).toBe(false)
  })

  it('dispatchKeyPress 在无本地 sendKeyEvent 时于主框架直接走 CDP Input.dispatchKeyEvent', async () => {
    const input = vi.fn(() => Promise.resolve({}))
    const inspector = { input, markInput: vi.fn() } as unknown as GuestInspector
    await dispatchKeyPress(inspector, undefined, { id: 'main', contextId: 1 }, 'Enter', undefined, () => {})
    expect(input).toHaveBeenCalledTimes(2)
    expect(input).toHaveBeenNthCalledWith(1, { id: 'main', contextId: 1 }, 'Input.dispatchKeyEvent', expect.objectContaining({ type: 'keyDown', key: 'Enter' }))
    expect(input).toHaveBeenNthCalledWith(2, { id: 'main', contextId: 1 }, 'Input.dispatchKeyEvent', expect.objectContaining({ type: 'keyUp', key: 'Enter' }))
  })
})
