/** 通过受控的原生回执验证操作取消与截图收尾。 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, NativeImage, WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Tab } from '../../../../../src/electron/main/browser/state'
import type { FrameSpace } from '../../../../../src/electron/main/browser/web-reference/frames'
import { BrowserReferenceOperations } from '../../../../../src/electron/main/browser/web-reference/operations'
import { captureReferencePicture } from '../../../../../src/electron/main/browser/web-reference/picture'

vi.mock('electron', () => ({ nativeImage: {} }))
afterEach(() => vi.useRealTimers())

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function browser() {
  const connection = Object.assign(new EventEmitter(), {
    attached: false,
    isAttached() { return this.attached },
    attach() { this.attached = true },
    detach: vi.fn(function (this: { attached: boolean }) { this.attached = false }),
    sendCommand: vi.fn((method: string): Promise<unknown> => {
      switch (method) {
        case 'Page.getFrameTree': return Promise.resolve({ frameTree: { frame: { id: 'main' } } })
        case 'Page.createIsolatedWorld': return Promise.resolve({ executionContextId: 1 })
        case 'Runtime.evaluate': return Promise.resolve({ result: { value: { visibleWidth: 800, visibleHeight: 600, offsetX: 0, offsetY: 0 } } })
        default: return Promise.resolve({})
      }
    })
  })
  const guest = Object.assign(new EventEmitter(), {
    debugger: connection, isFocused: () => false, isDestroyed: () => false
  })
  const ownerWindow = new EventEmitter()
  const tab = { state: { lease: 'lease', scopeId: 'session', tabId: 'tab' } } as Tab
  const onEnd = vi.fn()
  const operations = new BrowserReferenceOperations(onEnd)
  const start = (key: string) => operations.start(tab, guest as unknown as WebContents,
    ownerWindow as unknown as BrowserWindow, key, () => {})
  return { connection, guest, ownerWindow, tab, onEnd, operations, start }
}

describe('网页引用结束与在途资源', () => {
  it('失焦撤销准备中的操作，迟到的 CDP 命令和旧清理不影响新选择', async () => {
    const { connection, guest, ownerWindow, tab, onEnd, operations, start } = browser()
    const initializing = deferred<unknown>()
    connection.sendCommand.mockReturnValueOnce(initializing.promise)
    const cancelled = expect(start('old')).rejects.toThrow('操作已结束')
    await Promise.resolve()
    expect(connection.sendCommand).toHaveBeenCalledWith('Page.enable', {}, undefined)
    ownerWindow.emit('blur')
    await cancelled
    expect(onEnd).toHaveBeenCalledWith(tab, expect.objectContaining({ operation: 'old', reason: '窗口已失去焦点' }))
    expect(guest.listenerCount('before-mouse-event')).toBe(0)
    expect(connection.listenerCount('message')).toBe(0)

    await start('new')
    const commands = connection.sendCommand.mock.calls.length
    initializing.resolve({})
    await initializing.promise
    operations.end(tab, 'old')
    expect(connection.sendCommand).toHaveBeenCalledTimes(commands)
    expect(connection.isAttached()).toBe(true)
    expect(operations.ownsInput(tab)).toBe(true)
    operations.end(tab, 'new')
    expect(ownerWindow.listenerCount('blur')).toBe(0)
    expect(connection.detach).toHaveBeenCalledTimes(2)
  })

  it('调试器被占用时只撤销自己的监听，保留已有调试连接', async () => {
    const { connection, guest, ownerWindow, start } = browser()
    connection.attach()
    await expect(start('occupied')).rejects.toThrow('调试器正在使用中')
    expect(connection.detach).not.toHaveBeenCalled()
    expect(guest.listenerCount('before-input-event')).toBe(0)
    expect(ownerWindow.listenerCount('minimize')).toBe(0)
  })

  it('CDP 命令超时即释放连接和整次选择', async () => {
    vi.useFakeTimers()
    const { connection, guest, start, operations, tab } = browser()
    connection.sendCommand.mockReturnValueOnce(new Promise(() => {}))
    const timedOut = expect(start('timeout')).rejects.toThrow('网页响应超时')
    await vi.advanceTimersByTimeAsync(3500)
    await timedOut
    expect(connection.isAttached()).toBe(false)
    expect(operations.ownsInput(tab)).toBe(false)
    expect(guest.listenerCount('before-input-event')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['超时', '取消'])('%s的原生截图未返回时不能堆叠新截图', async outcome => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const pending = deferred<NativeImage>()
    const isEmpty = vi.fn(() => true)
    const frame = { isEmpty } as unknown as NativeImage
    const capturePage = vi.fn(() => pending.promise)
    const guest = { capturePage } as unknown as WebContents
    const root = {} as FrameSpace
    const capture = (signal = new AbortController().signal) => captureReferencePicture(guest, root, [], [], signal)
    const rejected = expect(capture(controller.signal)).rejects.toThrow(outcome === '超时' ? '没有及时更新' : '截图已取消')
    await Promise.resolve()
    if (outcome === '超时') await vi.advanceTimersByTimeAsync(4000)
    else controller.abort()
    await rejected
    await expect(capture()).rejects.toThrow('上一次网页截图仍在结束')
    expect(capturePage).toHaveBeenCalledTimes(1)
    pending.resolve(frame)
    await pending.promise
    await Promise.resolve()
    expect(isEmpty).not.toHaveBeenCalled()
    await expect(capture()).rejects.toThrow('网页画面不可用')
    expect(capturePage).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })
})
