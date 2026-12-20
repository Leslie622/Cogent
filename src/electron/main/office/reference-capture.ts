/** 文件和办公面板共用主窗局部截图预算。底层结束前一直占用主窗。 */
import type { BrowserWindow, WebContents } from 'electron'
import type { EventEmitter } from 'node:events'

interface CaptureRect { x: number; y: number; width: number; height: number }
const pending = new WeakSet<WebContents>()

export async function captureReferenceRect(contents: WebContents, window: BrowserWindow | null,
  area: CaptureRect, validate: () => void) {
  const visible = () => window !== null && !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused()
  if (!visible() || window === null) throw new Error('请在窗口可见且处于前台时截取选区')
  if (pending.has(contents)) throw new Error('上一笔截图尚未结束')
  if (![area.x, area.y, area.width, area.height].every(Number.isSafeInteger)) throw new Error('截图区域非法')
  const zoom = contents.getZoomFactor()
  const x = Math.ceil(area.x * zoom), y = Math.ceil(area.y * zoom)
  const rect = { x, y, width: Math.floor((area.x + area.width) * zoom) - x, height: Math.floor((area.y + area.height) * zoom) - y }
  const [width, height] = window.getContentSize()
  if (x < 0 || y < 0 || rect.width < 1 || rect.height < 1 || x + rect.width > width || y + rect.height > height ||
    rect.width * rect.height > 8_000_000) throw new Error('截图区域超限')
  validate()
  pending.add(contents)
  const layout = new AbortController()
  const invalidate = () => layout.abort()
  const events: EventEmitter = window
  const windowEvents = ['blur', 'hide', 'minimize', 'move', 'resize', 'closed'] as const
  for (const event of windowEvents) events.on(event, invalidate)
  let timer: ReturnType<typeof setTimeout> | undefined
  const capture = Promise.resolve().then(() => contents.capturePage(rect)).finally(() => pending.delete(contents))
  try {
    const image = await Promise.race([capture, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('截图超时，可在画面稳定后重试')), 4500)
    })])
    validate()
    if (layout.signal.aborted || !visible()) throw new Error('截图时窗口布局已变化，请重新截取')
    const [currentWidth, currentHeight] = window.getContentSize()
    const size = image.getSize()
    if (contents.getZoomFactor() !== zoom || currentWidth !== width || currentHeight !== height ||
      image.isEmpty() || size.width * size.height > 8_000_000) throw new Error('截图时窗口布局已变化，请重新截取')
    const bytes = image.toPNG()
    if (bytes.length > 8 * 1024 * 1024) throw new Error('截图超过 8 MiB')
    return { data: bytes.toString('base64'), mimeType: 'image/png' as const }
  } finally {
    clearTimeout(timer)
    for (const event of windowEvents) events.removeListener(event, invalidate)
  }
}
