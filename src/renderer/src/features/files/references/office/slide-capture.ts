/** 沙箱报告已绘制的页内范围。可信父页裁到可见像素，并复核前后画面。 */
import type { RegionReferenceTarget } from '@shared/workspace-context'
import { intersection, type Box } from '../region-geometry'
import type { CompositedRegionFrame } from '../region-reference'
import { parseSlideMeasurement, type OfficeReferenceClient } from './channel'

function checkedArea(area: Box, visible: Box, frame: HTMLIFrameElement) {
  const x = Math.ceil(area.x), y = Math.ceil(area.y)
  const right = Math.floor(area.x + area.width), bottom = Math.floor(area.y + area.height)
  if (right <= x || bottom <= y || x < visible.x || y < visible.y ||
    right > visible.x + visible.width || bottom > visible.y + visible.height)
    throw new Error('截图范围超出幻灯片可见位置')
  for (const px of [x + 0.5, (x + right) / 2, right - 0.5]) {
    for (const py of [y + 0.5, (y + bottom) / 2, bottom - 0.5]) {
      if (document.elementFromPoint(px, py) !== frame) throw new Error('请移开遮挡后重新框选')
    }
  }
  return { x, y, width: right - x, height: bottom - y }
}

export async function measureSlideRegion(client: OfficeReferenceClient, frame: HTMLIFrameElement, leaseId: string,
  verify: () => void, signal: AbortSignal, target?: RegionReferenceTarget): Promise<CompositedRegionFrame> {
  const measure = async (abort: AbortSignal, location?: RegionReferenceTarget) => {
    const view = parseSlideMeasurement(await client.request({ method: 'measure-slide', target: location }, abort))
    verify()
    abort.throwIfAborted()
    const box = frame.getBoundingClientRect(), scaleX = box.width / view.width, scaleY = box.height / view.height
    const translate = (rect: Box) => ({ x: box.x + rect.x * scaleX, y: box.y + rect.y * scaleY,
      width: rect.width * scaleX, height: rect.height * scaleY })
    const bounds = translate(view.bounds)
    const visible = intersection(translate(view.visible), box)
    const clipped = visible && intersection(visible, { x: 0, y: 0, width: innerWidth, height: innerHeight })
    if (!clipped) throw new Error('幻灯片当前不可见')
    const revision = JSON.stringify([view.revision, view.page, bounds, clipped, devicePixelRatio])
    return { page: view.page, bounds, visible: clipped, revision }
  }
  const first = await measure(signal, target)
  return {
    source: frame, ...first,
    async capture(area, abort) {
      const before = await measure(abort)
      if (before.revision !== first.revision || !document.hasFocus()) throw new Error('幻灯片画面已变化')
      const rect = checkedArea(area, before.visible, frame)
      const image = await window.cogent.fileViewsRequest('fileViews.captureSlide', { leaseId, rect })
      const after = await measure(abort)
      if (after.revision !== first.revision || !document.hasFocus()) throw new Error('截图期间幻灯片已变化')
      checkedArea(area, after.visible, frame)
      const bytes = Uint8Array.from(atob(image.data), character => character.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: image.mimeType }))
      try {
        verify()
        abort.throwIfAborted()
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width; canvas.height = bitmap.height
        const context = canvas.getContext('2d')
        if (context === null) throw new Error('无法准备幻灯片配图')
        context.drawImage(bitmap, 0, 0)
        return canvas
      } finally { bitmap.close() }
    }
  }
}
