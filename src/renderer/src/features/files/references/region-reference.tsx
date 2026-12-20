/** 文件区域只从已显示的画布或解码图像裁取，预览遮盖后才入草稿。 */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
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
    {box && <span aria-hidden className="pointer-events-none absolute border-2 border-sky-500 bg-sky-500/15 shadow-[0_0_0_1px_rgba(255,255,255,0.95),inset_0_0_0_1px_rgba(255,255,255,0.9)]" style={boxStyle(box)} />}
  </div>
}

function sameBox(a: Box, b: Box): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function frameBounds(frame: Frame): Box {
  return 'bounds' in frame ? frame.bounds : drawableBounds(frame.source)
}

export interface RegionReferenceHandle { start: () => void; textPicture: () => void }

type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
interface CardRect { left: number; top?: number; bottom: number; width: number; height?: number }
interface ResizeDrag { edge: ResizeEdge; pointerId: number; startX: number; startY: number; startLeft: number; startTop: number; startW: number; startH: number }

const RESIZE_HANDLES: ReadonlyArray<{ edge: ResizeEdge; label: string; className: string }> = [
  { edge: 'n', label: '拖动上边缘调整预览高度', className: 'inset-x-3 -top-1 h-2 cursor-ns-resize' },
  { edge: 's', label: '拖动下边缘调整预览高度', className: 'inset-x-3 -bottom-1 h-2 cursor-ns-resize' },
  { edge: 'w', label: '拖动左边缘调整预览宽度', className: 'inset-y-3 -left-1 w-2 cursor-ew-resize' },
  { edge: 'e', label: '拖动右边缘调整预览宽度', className: 'inset-y-3 -right-1 w-2 cursor-ew-resize' },
  { edge: 'nw', label: '拖动左上角调整预览大小', className: '-top-1 -left-1 size-3.5 cursor-nwse-resize' },
  { edge: 'ne', label: '拖动右上角调整预览大小', className: '-top-1 -right-1 size-3.5 cursor-nesw-resize' },
  { edge: 'sw', label: '拖动左下角调整预览大小', className: '-bottom-1 -left-1 size-3.5 cursor-nesw-resize' },
  { edge: 'se', label: '拖动右下角调整预览大小', className: '-bottom-1 -right-1 size-3.5 cursor-nwse-resize' }
]

export function RegionReference({ active, surface, getFrame, showPage, readText, measure, handleRef, hideTrigger = false, onStateChange }: {
  active: boolean; surface: RegionReferenceTarget['surface']; getFrame?: () => DrawableFrame | undefined; showPage?: (page: number) => void
  readText?: () => { excerpt: string; rects: DOMRect[] } | undefined
  measure?: (signal: AbortSignal, target?: RegionReferenceTarget) => Promise<CompositedRegionFrame>
  handleRef?: RefObject<RegionReferenceHandle | null>
  hideTrigger?: boolean
  onStateChange?: (state: { enabled: boolean; busy: boolean; picking: boolean; error?: string }) => void
}) {
  const live = useRef({ getFrame, measure }); live.current = { getFrame, measure }
  const [pick, setPick] = useState<Pick>()
  const [preview, setPreview] = useState<Preview>()
  const [cardRect, setCardRect] = useState<CardRect | null>(null)
  const anchorRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const resizeDrag = useRef<ResizeDrag | null>(null)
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
      mark.className = 'pointer-events-none fixed z-40 border-2 border-sky-500 shadow-[0_0_0_1px_rgba(255,255,255,0.95),inset_0_0_0_1px_rgba(255,255,255,0.9)]'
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
    resizeDrag.current = null
    setCardRect(null)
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
    if (preview === undefined) { setCardRect(null); return }
    const box = anchorRef.current?.getBoundingClientRect()
    const width = Math.min(448, Math.max(240, box && box.width > 0 ? box.width - 24 : window.innerWidth - 24))
    const center = box && box.width > 0 ? box.left + box.width / 2 : window.innerWidth / 2
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, center - width / 2))
    const bottom = Math.max(8, Math.min(window.innerHeight - 180, box && box.bottom > 0 ? window.innerHeight - box.bottom + 12 : 12))
    setCardRect({ left, bottom, width })
  }, [preview])
  const hasCardRect = cardRect !== null
  useLayoutEffect(() => {
    if (preview === undefined || !hasCardRect || previewImage.current === null) return
    const canvas = previewImage.current
    canvas.width = preview.canvas.width; canvas.height = preview.canvas.height
    canvas.getContext('2d')?.drawImage(preview.canvas, 0, 0)
    return () => { canvas.width = 0; canvas.height = 0 }
  }, [preview, hasCardRect])
  useLayoutEffect(() => {
    if (preview === undefined) return
    return () => { preview.canvas.width = 0; preview.canvas.height = 0 }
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
  const latestActions = useRef({ start, textPicture })
  latestActions.current = { start, textPicture }
  useLayoutEffect(() => {
    if (handleRef === undefined) return
    handleRef.current = {
      start: () => latestActions.current.start(),
      textPicture: () => latestActions.current.textPicture()
    }
    return () => { handleRef.current = null }
  }, [handleRef])
  useEffect(() => {
    onStateChange?.({ enabled: quote.enabled, busy: busy || quote.busy, picking: pick !== undefined || preview !== undefined, error: error ?? quote.error })
  }, [busy, error, onStateChange, pick, preview, quote.busy, quote.enabled, quote.error])
  const startResize = (edge: ResizeEdge, event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || cardRef.current === null) return
    event.preventDefault()
    event.stopPropagation()
    const rect = cardRef.current.getBoundingClientRect()
    resizeDrag.current = { edge, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startLeft: rect.left, startTop: rect.top, startW: rect.width, startH: rect.height }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const moveResize = (event: PointerEvent<HTMLDivElement>) => {
    const drag = resizeDrag.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const margin = 8, minW = 320, minH = 180
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    let left = drag.startLeft
    let right = drag.startLeft + drag.startW
    let top = drag.startTop
    let bottom = drag.startTop + drag.startH
    // 允许自由拖出文件预览区，仅以窗口视口留边兜底防止拖丢。
    if (drag.edge.includes('w')) left = Math.min(right - minW, Math.max(margin, drag.startLeft + dx))
    if (drag.edge.includes('e')) right = Math.max(left + minW, Math.min(window.innerWidth - margin, drag.startLeft + drag.startW + dx))
    if (drag.edge.includes('n')) top = Math.min(bottom - minH, Math.max(margin, drag.startTop + dy))
    if (drag.edge.includes('s')) bottom = Math.max(top + minH, Math.min(window.innerHeight - margin, drag.startTop + drag.startH + dy))
    setCardRect({
      left: Math.round(left),
      top: Math.round(top),
      bottom: Math.round(window.innerHeight - bottom),
      width: Math.round(right - left),
      height: Math.round(bottom - top)
    })
  }
  const endResize = (event: PointerEvent<HTMLDivElement>) => {
    if (resizeDrag.current?.pointerId === event.pointerId) resizeDrag.current = null
  }
  const canvasMaxHeight = cardRect?.height !== undefined
    ? Math.max(80, cardRect.height - (preview?.excerpt ? 132 : 76))
    : undefined
  return <>
    <div ref={anchorRef} aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-0" />
    {!hideTrigger && <FileReferenceAction {...quote} busy={busy || quote.busy} disabled={pick !== undefined || preview !== undefined} error={error ?? quote.error} label="框选引用" add={start} />}
    {!hideTrigger && readText !== undefined && <FileReferenceAction {...quote} disabled={busy || pick !== undefined || preview !== undefined} label="引用文字和配图" add={textPicture} />}
    {quote.enabled && pick && createPortal(<DragBox label="拖动框选文件区域，按 Esc 取消" style={pick.visible} onPick={take} />, document.body)}
    {quote.enabled && preview && cardRect && createPortal(<div
      ref={cardRef}
      style={{
        left: cardRect.left,
        width: cardRect.width,
        ...(cardRect.top !== undefined ? { top: cardRect.top } : { bottom: cardRect.bottom }),
        ...(cardRect.height !== undefined ? { height: cardRect.height } : {})
      }}
      className="popover-glass fixed z-40 flex flex-col gap-2 rounded-xl bg-popover p-3 text-popover-foreground shadow-xl ring-1 ring-foreground/10"
      data-file-region-preview
    >
      {RESIZE_HANDLES.map(handle => (
        <div
          key={handle.edge}
          data-resize-handle={handle.edge}
          aria-label={handle.label}
          className={`absolute z-10 touch-none select-none ${handle.className}`}
          onPointerDown={event => startResize(handle.edge, event)}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onLostPointerCapture={endResize}
        />
      ))}
      <div className={cardRect.height !== undefined ? 'flex min-h-0 flex-1 items-center justify-center' : 'flex justify-center'}>
        <div className="relative w-fit max-w-full overflow-hidden rounded-md border bg-muted/20">
          <canvas
            ref={previewImage}
            aria-label="引用配图预览"
            style={canvasMaxHeight !== undefined ? { maxHeight: canvasMaxHeight } : undefined}
            className={canvasMaxHeight !== undefined ? 'block max-w-full' : 'block max-h-48 max-w-full'}
          />
          {masks.map((box, index) => <span key={index} aria-hidden className="pointer-events-none absolute bg-black" style={boxStyle(box)} />)}
          <DragBox label="拖动画出遮盖范围" onPick={box => setMasks(value => value.length < 32 ? [...value, box] : value)} />
        </div>
      </div>
      {preview.excerpt !== '' && (masks.length === 0 ? <blockquote className="max-h-24 overflow-auto rounded-r-md border-l-2 border-primary/40 bg-muted/30 py-1 pr-2 pl-2 text-xs whitespace-pre-wrap">{preview.excerpt}</blockquote>
        : <p role="status" className="text-xs text-muted-foreground">遮盖后仅分享配图。可在引用卡片补充说明。</p>)}
      {error !== undefined && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-1.5">
        <p className="mr-auto text-xs text-muted-foreground">在图上拖动可遮盖敏感内容</p>
        <Button type="button" size="xs" variant="outline" disabled={masks.length === 0 || quote.busy} onClick={() => setMasks(value => value.slice(0, -1))}>撤销遮盖</Button>
        <Button type="button" size="xs" variant="ghost" onClick={clear}>取消</Button>
        <Button type="button" size="xs" variant="default" disabled={quote.busy} onClick={add}>加入对话</Button>
      </div>
    </div>, document.body)}
  </>
}
