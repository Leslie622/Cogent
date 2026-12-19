/** 选择手势始终留在壳。悬停只保留最新位置，按下和确认在同一请求队列中重新命中。 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject, type WheelEvent } from 'react'
import type { ReferenceBox, ReferenceOutline, ReferencePoint, WebHit, WebReferenceMode, WebSelection } from '@shared/browser-reference'
import type { useSelectionSession } from './use-selection-session'

type Request = ReturnType<typeof useSelectionSession>['request']
export const defaultPoint = { x: 0.5, y: 0.5 }
interface Press {
  id: number
  mode: WebReferenceMode
  from: ReferencePoint
  level: number
  hit: Promise<WebHit | null>
  mask: boolean
  viewport: DOMRect
  cancelled?: true
}
const clamp = (value: number) => Math.max(0, Math.min(1, value))
const makeBox = (a: ReferencePoint, b: ReferencePoint): ReferenceBox =>
  ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) })
function position(event: { currentTarget: HTMLDivElement; clientX: number; clientY: number }): ReferencePoint {
  const box = event.currentTarget.getBoundingClientRect()
  return { x: clamp((event.clientX - box.left) / box.width), y: clamp((event.clientY - box.top) / box.height) }
}
const within = (point: ReferencePoint, box: ReferenceBox): ReferencePoint => ({
  x: Math.max(box.x, Math.min(box.x + box.width, point.x)),
  y: Math.max(box.y, Math.min(box.y + box.height, point.y))
})
const sameViewport = (a: DOMRect, b: DOMRect): boolean =>
  (['left', 'top', 'width', 'height'] as const).every(key => Math.abs(a[key] - b[key]) < 0.5)

export function useSelectionGestures(options: { ready: boolean; mode: WebReferenceMode; request: Request;
  surface: RefObject<HTMLDivElement | null>; confirm: (selection: WebSelection) => Promise<void>;
  cancel: () => void; report: (error: unknown) => void }) {
  const { ready, mode } = options
  const live = useRef(options)
  live.current = options
  const alive = useRef(false)
  const hover = useRef<WebHit | null>(null)
  const [hit, setHit] = useState<WebHit | null>(null)
  const [textLines, setTextLines] = useState<ReferenceOutline[]>([])
  const [box, setBox] = useState<ReferenceBox | null>(null)
  const boxRef = useRef<ReferenceBox | null>(null)
  const regionViewport = useRef<DOMRect | null>(null)
  const [busy, setBusy] = useState(false)
  const [masking, setMasking] = useState(false)
  const [masks, setMasks] = useState<ReferenceBox[]>([])
  const [maskDraft, setMaskDraft] = useState<ReferenceBox | null>(null)
  const point = useRef<ReferencePoint | undefined>(undefined)
  const level = useRef(-1)
  const press = useRef<Press | null>(null)
  const pending = useRef<Promise<unknown>>(Promise.resolve())
  const hovering = useRef(false)
  const task = useRef(false)
  const last = useRef<{ x: number; y: number; time: number } | null>(null)
  const hoverRevision = useRef(0)
  const frame = useRef<number | undefined>(undefined)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (frame.current !== undefined) cancelAnimationFrame(frame.current)
      frame.current = undefined
      press.current = null
    }
  }, [])
  const show = (value: WebHit | null) => { hover.current = value; if (alive.current) setHit(value) }
  const showBox = (value: ReferenceBox | null) => { boxRef.current = value; if (alive.current) setBox(value) }
  useEffect(() => {
    hoverRevision.current++
    level.current = -1
    hover.current = null
    boxRef.current = null
    regionViewport.current = null
    setHit(null)
    setBox(null)
    setTextLines([])
    setMasks([])
    setMaskDraft(null)
    setMasking(false)
  }, [mode, ready])

  function enqueue<T>(run: () => Promise<T>) {
    const next = pending.current.then(() => {
      if (!alive.current) throw new Error('网页选择已结束')
      return run()
    })
    pending.current = next.catch(() => {})
    return next
  }

  function requestHover() {
    if (!alive.current || frame.current !== undefined || hovering.current || task.current || !live.current.ready) return
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined
      const at = point.current
      if (!at || task.current || !live.current.ready || live.current.mode === 'region') return
      const held = press.current
      if (held && live.current.mode !== 'text') return
      const revision = hoverRevision.current
      hovering.current = true
      const refresh = async () => {
        if (held) {
          const lines = await live.current.request('referenceRange', { from: held.from, to: at })
          if (alive.current && press.current === held && revision === hoverRevision.current) setTextLines(lines)
        } else {
          const value = await live.current.request('referenceHit', { point: at, level: level.current })
          if (revision === hoverRevision.current && !press.current && !task.current) show(value)
        }
      }
      void enqueue(refresh).catch(() => {}).finally(() => {
        hovering.current = false
        if (point.current !== at || revision !== hoverRevision.current) requestHover()
      })
    })
  }

  function exclusive(run: () => Promise<void>) {
    if (task.current || !live.current.ready) return
    task.current = true
    hoverRevision.current++
    setBusy(true)
    void enqueue(run).catch(error => { if (alive.current) live.current.report(error) }).finally(() => {
      task.current = false
      if (alive.current) setBusy(false)
      requestHover()
    })
  }

  function onMove(event: PointerEvent<HTMLDivElement>) {
    const at = position(event)
    point.current = at
    if (press.current?.id === event.pointerId && press.current.mode === mode && mode === 'region') {
      if (press.current.mask && boxRef.current) setMaskDraft(makeBox(press.current.from, within(at, boxRef.current)))
      else showBox(makeBox(press.current.from, at))
    }
    requestHover()
  }

  function onDown(event: PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (!ready || busy || task.current || press.current || event.button !== 0 || !event.isPrimary) return
    const previous = last.current
    if (mode === 'element' && previous && Date.now() - previous.time < 250 &&
        Math.hypot(previous.x - event.clientX, previous.y - event.clientY) < 5) return
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    const at = position(event)
    const mask = mode === 'region' && masking && boxRef.current !== null
    const viewport = event.currentTarget.getBoundingClientRect()
    if (mask && !validRegion(viewport)) return
    const from = mask ? within(at, boxRef.current!) : at
    if (mode === 'region' && !mask) setMasks([])
    const depth = level.current
    const first = mode === 'region' ? Promise.resolve(null) : enqueue(() => live.current.request('referenceHit', { point: from, level: depth, press: true }))
    void first.catch(() => {})
    press.current = { id: event.pointerId, mode, from, level: depth, hit: first, mask, viewport }
    hoverRevision.current++
  }

  function onUp(event: PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    event.stopPropagation()
    const item = press.current
    if (!item || item.id !== event.pointerId) return
    press.current = null
    if (item.cancelled) { live.current.cancel(); return }
    if (item.mode !== mode || !ready) return
    const viewport = event.currentTarget.getBoundingClientRect()
    if (!sameViewport(item.viewport, viewport)) {
      resetRegion()
      setTextLines([])
      live.current.report(new Error('网页显示范围已变化，请重新选取'))
      return
    }
    const to = position(event)
    if (mode === 'region') {
      if (item.mask && boxRef.current) {
        const mask = makeBox(item.from, within(to, boxRef.current))
        setMaskDraft(null)
        if (mask.width > 0 && mask.height > 0) setMasks(items => items.length < 8 ? [...items, mask] : items)
      } else {
        regionViewport.current = viewport
        showBox(makeBox(item.from, to))
      }
      return
    }
    setTextLines([])
    if (mode === 'element') last.current = { x: event.clientX, y: event.clientY, time: Date.now() }
    // 先取按下处结果，确认不复用悬停数据。排队时不要等待正在执行的自己。
    exclusive(async () => {
      const first = await item.hit
      if (!first?.pressToken) throw new Error('没有命中可选的网页内容')
      await live.current.confirm({ mode, from: item.from, to, level: item.level, pressed: first.pressToken })
    })
  }

  function onCancel(event: PointerEvent<HTMLDivElement>) {
    if (press.current?.id !== event.pointerId) return
    const cancelled = press.current.cancelled
    press.current = null
    setTextLines([])
    setMaskDraft(null)
    if (!cancelled) showBox(null)
    if (cancelled) live.current.cancel()
  }

  function cancel() {
    if (press.current) { press.current.cancelled = true; setTextLines([]); setMaskDraft(null) }
    else live.current.cancel()
  }

  function resetRegion() {
    regionViewport.current = null
    showBox(null)
    setMasks([])
    setMaskDraft(null)
    setMasking(false)
  }
  function validRegion(viewport: DOMRect | undefined) {
    if (viewport && regionViewport.current && sameViewport(regionViewport.current, viewport)) return true
    resetRegion()
    live.current.report(new Error('网页显示范围已变化，请重新框选'))
    return false
  }
  function confirmBox() {
    const value = boxRef.current
    if (!value || !value.width || !value.height) return
    if (!validRegion(live.current.surface.current?.getBoundingClientRect())) return
    exclusive(async () => {
      await live.current.confirm({ mode: 'region', from: value, to: { x: value.x + value.width, y: value.y + value.height },
        level: -1, box: value, masks })
      resetRegion()
    })
  }
  function selectExistingText() {
    exclusive(() => live.current.confirm({ mode: 'text', from: defaultPoint, to: defaultPoint, level: -1, existingText: true }))
  }

  function changeLevel(direction: -1 | 1) {
    if (!hover.current || task.current) return
    level.current = Math.max(0, Math.min(hover.current.depth - 1, hover.current.level + direction))
    hoverRevision.current++
    requestHover()
  }

  function scroll(at: ReferencePoint, x: number, y: number) {
    if (press.current) { press.current = null; showBox(null); setTextLines([]); setMaskDraft(null); return }
    show(null)
    resetRegion()
    exclusive(() => live.current.request('referenceScroll', { point: at, x, y }))
  }

  function onWheel(event: WheelEvent<HTMLDivElement>) {
    event.stopPropagation()
    const factor = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? 480 : 1
    const limit = (value: number) => Math.max(-2400, Math.min(2400, value * factor))
    scroll(position(event), limit(event.deltaX), limit(event.deltaY))
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.key === 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') { cancel(); return }
    if (!ready || event.repeat && (event.key === 'Enter' || event.key === ' ')) return
    if (event.key === 'PageDown' || event.key === 'PageUp') { scroll(point.current ?? defaultPoint, 0, event.key === 'PageDown' ? 480 : -480); return }
    if (event.key === 'Enter' || event.key === ' ') {
      if (mode === 'region') { confirmBox(); return }
      const target = hover.current
      if (target && mode === 'element') exclusive(async () => {
        const current = await live.current.request('referenceHit', { point: target.point, level: target.level, press: true })
        if (!current?.pressToken || current.token !== target.token) throw new Error('网页目标已变化，请重新选取')
        await live.current.confirm({ mode, from: target.point, to: target.point, level: target.level, pressed: current.pressToken })
      })
      return
    }
    const arrows: Partial<Record<string, ReferencePoint>> = { ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
      ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 } }
    const delta = arrows[event.key]
    if (!delta) return
    if (mode === 'region') {
      const rect = event.currentTarget.getBoundingClientRect()
      if (boxRef.current && !validRegion(rect)) return
      regionViewport.current = rect
      const from = boxRef.current ?? { x: 0.4, y: 0.4, width: 0.2, height: 0.2 }
      const x = delta.x / rect.width, y = delta.y / rect.height
      setMasks([])
      if (event.shiftKey) showBox({ ...from, width: Math.min(1 - from.x, Math.max(0.005, from.width + x)),
        height: Math.min(1 - from.y, Math.max(0.005, from.height + y)) })
      else showBox({ ...from, x: Math.min(1 - from.width, clamp(from.x + x)), y: Math.min(1 - from.height, clamp(from.y + y)) })
      return
    }
    if (delta.x) { changeLevel(delta.x < 0 ? -1 : 1); return }
    exclusive(async () => {
      const value = await live.current.request('referenceNext', { point: hover.current?.point, direction: delta.y < 0 ? -1 : 1, level: -1 })
      point.current = value?.point
      show(value)
    })
  }

  return { hit, box, textLines, masks, maskDraft, masking, setMasking, clearMasks: () => setMasks([]),
    busy, cancel, changeLevel, confirmBox, selectExistingText, onMove, onDown, onUp, onCancel, onWheel, onKey }
}
