/** 截图回执超时后，仍要等待底层截图结束才能接受下一笔。 */
import type { BrowserWindow, NativeImage, WebContents } from 'electron'
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { captureReferenceRect } from '../../../../src/electron/main/application/reference-capture'

afterEach(() => vi.useRealTimers())

const area = { x: 1, y: 1, width: 10, height: 10 }
const image = { getSize: () => ({ width: 10, height: 10 }), isEmpty: () => false,
  toPNG: () => Buffer.from('test-png') } as unknown as NativeImage

function captureWindow() {
  const events = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    isFocused: () => true, getContentSize: () => [640, 480]
  })
  return { events, window: events as unknown as BrowserWindow }
}

it('同一主窗截图只允许一笔，超时旧回执结束后可立即重试', async () => {
  vi.useFakeTimers()
  let deliver!: (image: NativeImage) => void
  const pending = new Promise<NativeImage>(resolve => { deliver = resolve })
  const capturePage = vi.fn(() => pending)
  const contents = { capturePage, getZoomFactor: () => 1 } as unknown as WebContents
  const { window, events } = captureWindow()
  const validate = vi.fn()
  const timedOut = expect(captureReferenceRect(contents, window, area, validate)).rejects.toThrow('截图超时')
  await vi.advanceTimersByTimeAsync(4500)
  await timedOut
  expect(events.eventNames()).toEqual([])
  await expect(captureReferenceRect(contents, window, area, validate)).rejects.toThrow('上一笔截图尚未结束')
  expect(capturePage).toHaveBeenCalledTimes(1)
  deliver(image)
  await vi.advanceTimersByTimeAsync(0)
  await expect(captureReferenceRect(contents, window, area, validate)).resolves.toEqual({
    data: Buffer.from('test-png').toString('base64'), mimeType: 'image/png'
  })
  expect(capturePage).toHaveBeenCalledTimes(2)
  expect(validate).toHaveBeenCalledTimes(3)
})

it('窗口短暂失焦后恢复仍丢弃旧图，完成后释放监听器和截图占用', async () => {
  let deliver!: (image: NativeImage) => void
  const reply = new Promise<NativeImage>(resolve => { deliver = resolve })
  const capturePage = vi.fn().mockReturnValueOnce(reply).mockResolvedValue(image)
  const contents = { capturePage, getZoomFactor: () => 1 } as unknown as WebContents
  const { window, events } = captureWindow()
  const discarded = expect(captureReferenceRect(contents, window, area, vi.fn())).rejects.toThrow('窗口布局已变化')
  await Promise.resolve()
  expect(capturePage).toHaveBeenCalledTimes(1)
  events.emit('blur')
  events.emit('focus')
  deliver(image)
  await discarded
  expect(events.eventNames()).toEqual([])
  await expect(captureReferenceRect(contents, window, area, vi.fn())).resolves.toHaveProperty('mimeType', 'image/png')
  expect(events.eventNames()).toEqual([])
})
