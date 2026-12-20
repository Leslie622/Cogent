/** 文件区域只从已显示的画布或解码图像裁取，预览遮盖后才入草稿。 */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { waitForReferenceView } from '@/lib/files/reference-views'
import { unwrapIpcError } from '@/lib/ipc'
import type { RegionReferenceTarget } from '@shared/workspace-context'
import { useFileReference } from './file-reference-context'
import { FileReferenceAction } from './reference-action'
import { boxBetween, cropDrawable, drawableBounds, intersection, maskedPng, relativeBox, type Box, type Drawable, type Point } from './region-geometry'

interface DrawableFrame { source: Drawable; viewport: HTMLElement; page: number; revision: string; rendering?: string }
export interface CompositedRegionFrame {
  source: HTMLIFrameElement
  bounds: Box
  visible: Box
  page: number
  revision: string
  rendering?: undefined
  capture: (bounds: Box, signal: AbortSignal) => Promise<HTMLCanvasElement>
}
type Frame = DrawableFrame | CompositedRegionFrame
type Pick = { frame: Frame; visible: Box; bounds: Box }
type Preview = { frame: Frame; target: RegionReferenceTarget; canvas: HTMLCanvasElement; excerpt: string }

function boxStyle(box: Box) {
  return { left: box.x * 100 + '%', top: box.y * 100 + '%', width: box.width * 100 + '%', height: box.height * 100 + '%' }
}

function DragBox({ label, style, onPick }: { label: string; style?: Box; onPick: (box: Box) => void }) {
  const origin = useRef<{ point: Point; pointer: number } | null>(null)
  const [box, setBox] = useState<Box>()
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: Math.min(1, Math.max(0, (event.clientX - rect.x) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.y) / rect.height)) }
  }
  return <div className={style === undefined ? 'absolute inset-0 cursor-crosshair touch-none' : 'fixed z-50 cursor-crosshair touch-none'}
    tabIndex={0} role="region" aria-label={label}
    style={style === undefined ? undefined : { left: style.x, top: style.y, width: style.width, height: style.height }}
    onPointerDown={event => {
      if (event.button !== 0 || origin.current !== null) return
      origin.current = { point: point(event), pointer: event.pointerId }
      event.currentTarget.setPointerCapture(event.pointerId)
    }}
    onPointerMove={event => {
      if (origin.current?.pointer === event.pointerId) setBox(boxBetween(origin.current.point, point(event)))
    }}
    onPointerUp={event => {
      if (origin.current?.pointer !== event.pointerId) return
      const chosen = boxBetween(origin.current.point, point(event))
      origin.current = null; setBox(undefined)
      if (chosen.width > 0 && chosen.height > 0) onPick(chosen)
    }}
    onLostPointerCapture={() => { origin.current = null; setBox(undefined) }}
    onPointerCancel={() => { origin.current = null; setBox(undefined) }}>
    {box && <span aria-hidden className="pointer-events-none absolute border-2 border-primary bg-primary/15" style={boxStyle(box)} />}
  </div>
}

function sameBox(a: Box, b: Box): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function frameBounds(frame: Frame): Box {
  return 'bounds' in frame ? frame.bounds : drawableBounds(frame.source)
}

export function RegionReference({ active, surface, getFrame, showPage, readText, measure }: {
  active: boolean; surface: RegionReferenceTarget['surface']; getFrame?: () => DrawableFrame | undefined; showPage?: (page: number) => void
  readText?: () => { excerpt: string; rects: DOMRect[] } | undefined
  measure?: (signal: AbortSignal, target?: RegionReferenceTarget) => Promise<CompositedRegionFrame>
}) {
  const live = useRef({ getFrame, measure }); live.current = { getFrame, measure }
  const [pick, setPick] = useState<Pick>()
  const [preview, setPreview] = useState<Preview>()
  const previewImage = useRef<HTMLCanvasElement>(null)
  const [masks, setMasks] = useState<Box[]>([])
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const operation = useRef<AbortController | null>(null)
  const outline = useRef<HTMLDivElement | null>(null)
  const outlineTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const current = useRef({ preview, masks }); current.current = { preview, masks }
  const quote = useFileReference('region', active, async (target, signal) => {
    if (target.kind !== 'region' || target.surface !== surface) throw new Error('引用区域与当前查看器不匹配')
    let frame: Frame
    if (measure !== undefined) frame = await measure(signal, target)
    else {
      showPage?.(target.page)
      frame = await waitForReferenceView(() => {
        const value = live.current.getFrame?.()
        return value?.page === target.page && value.source.getClientRects().length > 0 ? value : undefined
      }, signal)
    }
    signal.throwIfAborted()
    if (target.rendering !== frame.rendering) throw new Error('保真分页画面已变化，请重新选取')
    const bounds = frameBounds(frame)
    const viewport = 'viewport' in frame ? frame.viewport.getBoundingClientRect() : frame.visible
    if ('viewport' in frame)
      frame.viewport.scrollBy({
        left: bounds.x + (target.x + target.width / 2) * bounds.width - viewport.x - viewport.width / 2,
        top: bounds.y + (target.y + target.height / 2) * bounds.height - viewport.y - viewport.height / 2
      })
    await waitForReferenceView(() => {
      if (!frame.source.isConnected || ('viewport' in frame && live.current.getFrame?.()?.revision !== frame.revision))
        throw new Error('区域画面已变化')
      const rect = frameBounds(frame)
      const visible = intersection({ x: rect.x + target.x * rect.width, y: rect.y + target.y * rect.height,
        width: target.width * rect.width, height: target.height * rect.height }, viewport)
      if (visible === undefined) return
      outline.current?.remove()
      clearTimeout(outlineTimer.current)
      const mark = document.createElement('div')
      mark.className = 'pointer-events-none fixed z-40 border-2 border-primary'
      Object.assign(mark.style, { left: visible.x + 'px', top: visible.y + 'px', width: visible.width + 'px', height: visible.height + 'px' })
      document.body.append(mark); outline.current = mark
      outlineTimer.current = setTimeout(() => { mark.remove(); if (outline.current === mark) outline.current = null }, 2200)
      return true
    }, signal)
    return 'exact'
  })
  const clear = () => {
    operation.current?.abort()
    operation.current = null
    current.current = { preview: undefined, masks: [] }
    setBusy(false); setPick(undefined); setPreview(undefined); setMasks([])
  }
  useLayoutEffect(() => {
    if (!active) clear()
    const removeOutline = () => { clearTimeout(outlineTimer.current); outline.current?.remove(); outline.current = null }
    window.addEventListener('scroll', removeOutline, true)
    return () => { operation.current?.abort(); removeOutline(); window.removeEventListener('scroll', removeOutline, true) }
  }, [active])
  useEffect(() => {
    if (preview === undefined && pick === undefined && !busy) return
    const cancel = () => clear()
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') cancel() }
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    window.addEventListener('keydown', key)
    const viewport = pick !== undefined && 'viewport' in pick.frame ? pick.frame.viewport : undefined
    viewport?.addEventListener('scroll', cancel)
    return () => {
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
      window.removeEventListener('keydown', key)
      viewport?.removeEventListener('scroll', cancel)
    }
  }, [preview, pick, busy])
  useLayoutEffect(() => {
    if (preview === undefined || previewImage.current === null) return
    const canvas = previewImage.current
    canvas.width = preview.canvas.width; canvas.height = preview.canvas.height
    canvas.getContext('2d')?.drawImage(preview.canvas, 0, 0)
    return () => { canvas.width = 0; canvas.height = 0; preview.canvas.width = 0; preview.canvas.height = 0 }
  }, [preview])
  const run = async (job: (signal: AbortSignal) => Promise<void>) => {
    if (operation.current !== null) return
    const controller = new AbortController()
    operation.current = controller
    setError(undefined); setBusy(true)
    try { await job(controller.signal) }
    catch (cause) { if (!controller.signal.aborted) setError(unwrapIpcError(cause)) }
    finally {
      if (operation.current === controller) { operation.current = null; setBusy(false) }
    }
  }
  const start = () => void run(async signal => {
    const frame = measure === undefined
      ? await waitForReferenceView(() => live.current.getFrame?.(), signal)
      : await measure(signal)
    signal.throwIfAborted()
    const bounds = frameBounds(frame), visible = 'viewport' in frame ? intersection(bounds, frame.viewport.getBoundingClientRect()) : frame.visible
    if (visible === undefined) throw new Error('请滚动到要引用的区域')
    setPick({ frame, bounds, visible })
  })
  const prepare = (frame: Frame, region: Box, canvas: HTMLCanvasElement, excerpt = '') => {
    setPreview({ frame, target: { kind: 'region', surface, page: frame.page, ...region,
      ...(frame.rendering !== undefined && { rendering: frame.rendering }) }, canvas, excerpt })
  }
  const textPicture = () => {
    setError(undefined)
    try {
      const frame = getFrame?.(), selection = readText?.()
      if (frame === undefined || selection === undefined) throw new Error('请在已绘制的本页选择文字')
      const bounds = drawableBounds(frame.source)
      const fragments = selection.rects.flatMap(rect => {
        const inside = intersection(rect, bounds)
        return inside === undefined ? [] : [relativeBox(inside, bounds)]
      })
      if (fragments.length === 0 || fragments.length > 256 || selection.excerpt.length > 32_000)
        throw new Error('配图选区过大或无法核实，请缩小范围')
      const x = Math.min(...fragments.map(box => box.x)), y = Math.min(...fragments.map(box => box.y))
      const right = Math.min(1, Math.max(...fragments.map(box => box.x + box.width)))
      const bottom = Math.min(1, Math.max(...fragments.map(box => box.y + box.height)))
      const region = { x, y, width: right - x, height: bottom - y }
      prepare(frame, region, cropDrawable(frame.source, region, fragments), selection.excerpt)
    } catch (cause) { setError(unwrapIpcError(cause)) }
  }
  const take = (box: Box) => void run(async signal => {
    if (pick === undefined) return
    const { frame, bounds, visible } = pick
    setPick(undefined)
    const area = { x: visible.x + box.x * visible.width, y: visible.y + box.y * visible.height,
      width: box.width * visible.width, height: box.height * visible.height }
    const region = relativeBox(area, bounds)
    if ('capture' in frame) {
      await waitForReferenceView(() => document.querySelector('[aria-label="拖动框选文件区域，按 Esc 取消"]') === null ? true : undefined, signal)
      const canvas = await frame.capture(area, signal)
      if (signal.aborted) { canvas.width = 0; canvas.height = 0; signal.throwIfAborted() }
      prepare(frame, region, canvas)
    } else {
      const value = getFrame?.()
      if (value?.revision !== frame.revision || value.source !== frame.source || !sameBox(bounds, drawableBounds(frame.source)))
        throw new Error('画面已变化，请重新框选')
      prepare(frame, region, cropDrawable(frame.source, region))
    }
  })
  const add = () => {
    if (preview === undefined) return
    void quote.submit(async signal => {
      const picture = await maskedPng(preview.canvas, masks)
      signal.throwIfAborted()
      return { target: preview.target, excerpt: masks.length === 0 ? preview.excerpt : '', picture, check: () => {
        if (current.current.preview !== preview || current.current.masks !== masks ||
          ('viewport' in preview.frame && live.current.getFrame?.()?.revision !== preview.frame.revision))
          throw new Error('选区画面或遮盖已变化')
      } }
    }).then(done => { if (done) clear() })
  }
  return <>
    <FileReferenceAction {...quote} busy={busy || quote.busy} disabled={pick !== undefined || preview !== undefined} error={error ?? quote.error} label="框选引用" add={start} />
    {readText !== undefined && <FileReferenceAction {...quote} disabled={busy || pick !== undefined || preview !== undefined} label="引用文字和配图" add={textPicture} />}
    {quote.enabled && pick && createPortal(<DragBox label="拖动框选文件区域，按 Esc 取消" style={pick.visible} onPick={take} />, document.body)}
    {quote.enabled && preview && <div className="flex shrink-0 flex-col gap-2 border-b bg-background px-3 py-2" data-file-region-preview>
      <div className="relative max-w-full self-start">
        <canvas ref={previewImage} aria-label="引用配图预览" className="block max-h-40 max-w-full" />
        {masks.map((box, index) => <span key={index} aria-hidden className="pointer-events-none absolute bg-black" style={boxStyle(box)} />)}
        <DragBox label="拖动画出遮盖范围" onPick={box => setMasks(value => value.length < 32 ? [...value, box] : value)} />
      </div>
      {preview.excerpt !== '' && (masks.length === 0 ? <blockquote className="max-h-24 overflow-auto whitespace-pre-wrap text-xs">{preview.excerpt}</blockquote>
        : <p role="status" className="text-xs text-muted-foreground">遮盖后仅分享配图。可在引用卡片补充说明。</p>)}
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-muted-foreground">在图上拖动可遮盖内容</p>
        <Button type="button" size="xs" variant="ghost" disabled={masks.length === 0 || quote.busy} onClick={() => setMasks(value => value.slice(0, -1))}>撤销遮盖</Button>
        <Button type="button" size="xs" variant="ghost" onClick={clear}>取消</Button>
        <Button type="button" size="xs" disabled={quote.busy} onClick={add}>加入对话</Button>
      </div>
    </div>}
  </>
}
