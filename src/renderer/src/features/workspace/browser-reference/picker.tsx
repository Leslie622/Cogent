/** 可见 BrowserPane 的纯浮窗四模式标注器（选择 / 区域 / 画笔 / 橡皮），零布局推挤。 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { SlidersHorizontal, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Separator } from '@/components/ui/separator'
import { focusComposer } from '@/lib/composer/focus-bus'
import { unwrapIpcError } from '@/lib/ipc'
import { REFERENCE_LIMIT } from '@shared/workspace-context'
import type { ReferenceBox, ReferenceOutline, ReferencePoint, WebSelection } from '@shared/browser-reference'
import { compositeStrokesOnPng, outlinesBox, strokeBounds, unionBoxes, type DrawStroke } from './composite'
import { addWebReferences, type SelectedWebReference } from './draft'
import { boxOutline, WebReferenceOutlines } from './outlines'
import { SelectionList } from './selection-list'
import { useSelectionGestures } from './use-selection-gestures'
import { useSelectionSession } from './use-selection-session'

interface Props {
  scopeId: string
  tabId: string
  lease: string
  surface: RefObject<HTMLDivElement | null>
  close: () => void
}
type PickerTool = 'select' | 'region' | 'draw' | 'erase'
interface TrackedItem extends SelectedWebReference { outlines?: ReferenceOutline[] }

const TOOL_ITEMS: ReadonlyArray<{ id: PickerTool; label: string; tip: string; key: string }> = [
  { id: 'select', label: '选择', tip: '选择网页元素（V）', key: 'v' },
  { id: 'region', label: '区域', tip: '框选截图区域（R）', key: 'r' },
  { id: 'draw', label: '画笔', tip: '自由圈画标注（D）', key: 'd' },
  { id: 'erase', label: '橡皮', tip: '点击擦除元素、区域或笔触（E）', key: 'e' }
]
const maxPendingPictures = 16 * 1024 * 1024
const clamp = (value: number) => Math.max(0, Math.min(1, value))
const boxBetween = (a: ReferencePoint, b: ReferencePoint): ReferenceBox => ({
  x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y)
})
const withinBox = (p: ReferencePoint, box: ReferenceBox): ReferencePoint => ({
  x: Math.max(box.x, Math.min(box.x + box.width, p.x)),
  y: Math.max(box.y, Math.min(box.y + box.height, p.y))
})
const hitBox = (p: ReferencePoint, box: ReferenceBox): boolean =>
  p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height

function relPoint(event: PointerEvent<HTMLDivElement>): ReferencePoint {
  const rect = event.currentTarget.getBoundingClientRect()
  return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) }
}

function resolveStrokeColor(): string {
  return '#0284c7'
}

export function BrowserReferencePicker({ scopeId, tabId, lease, surface, close }: Props) {
  const overlay = useRef<HTMLDivElement>(null)
  const [tool, setTool] = useState<PickerTool>('select')
  const [error, setError] = useState<string>()
  const [items, setItems] = useState<TrackedItem[]>([])
  const [note, setNote] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [regionBox, setRegionBox] = useState<ReferenceBox | null>(null)
  const [masks, setMasks] = useState<ReferenceBox[]>([])
  const [masking, setMasking] = useState(false)
  const [maskDraft, setMaskDraft] = useState<ReferenceBox | null>(null)
  const [strokes, setStrokes] = useState<DrawStroke[]>([])
  const [activeStroke, setActiveStroke] = useState<DrawStroke | null>(null)
  const [adding, setAdding] = useState(false)
  const [surfaceSize, setSurfaceSize] = useState({ width: 800, height: 600 })
  const addingNow = useRef(false)
  const dragOrigin = useRef<{ id: number; start: ReferencePoint; kind: 'region' | 'mask' | 'draw' } | null>(null)
  const latestItems = useRef(items); latestItems.current = items
  const latestOutlines = useRef<ReferenceOutline[]>([])
  const session = useSelectionSession(lease, scopeId, surface, overlay)

  useEffect(() => {
    const node = overlay.current
    if (!node) return
    const measure = () => setSurfaceSize({ width: node.clientWidth || 800, height: node.clientHeight || 600 })
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    measure()
    return () => observer.disconnect()
  }, [])

  const confirm = async (selection: WebSelection) => {
    setError(undefined)
    if (items.length >= REFERENCE_LIMIT.count) throw new Error('引用数量已达上限，请先加入对话')
    const preview = await session.request('referenceCapture', { selection })
    if ((preview.png?.length ?? 0) + items.reduce((size, item) => size + (item.preview.png?.length ?? 0), 0) > maxPendingPictures)
      throw new Error('待确认的配图过多，请移除一处或先加入对话')
    setItems(list => [...list, {
      id: crypto.randomUUID(),
      preview,
      outlines: selection.mode === 'element' ? latestOutlines.current : undefined,
      note: '',
      picture: selection.mode !== 'text',
      styles: selection.mode === 'element',
      nearby: false
    }])
  }

  const gestures = useSelectionGestures({
    mode: 'element',
    ...session,
    surface: overlay,
    confirm,
    cancel: close,
    report: cause => setError(unwrapIpcError(cause))
  })
  latestOutlines.current = gestures.hit?.outlines ?? []

  const totalCount = items.length + (regionBox !== null || strokes.length > 0 ? 1 : 0)
  const showCard = totalCount > 0 || expanded

  const eraseAt = (point: ReferencePoint) => {
    const strokeHit = [...strokes].reverse().find(s => hitBox(point, s.bounds))
    if (strokeHit !== undefined) { setStrokes(list => list.filter(s => s.id !== strokeHit.id)); return }
    if (regionBox !== null && hitBox(point, regionBox)) { setRegionBox(null); setMasks([]); setMasking(false); return }
    const itemHit = [...items].reverse().find(item => {
      const box = item.outlines ? outlinesBox(item.outlines) : null
      return box !== null && hitBox(point, box)
    })
    if (itemHit !== undefined) setItems(list => list.filter(i => i.id !== itemHit.id))
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (tool === 'select') { gestures.onDown(event); return }
    event.preventDefault()
    event.stopPropagation()
    if (!session.ready || event.button !== 0 || !event.isPrimary) return
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    const pt = relPoint(event)
    if (tool === 'erase') { eraseAt(pt); return }
    if (tool === 'region') {
      if (masking && regionBox !== null) {
        dragOrigin.current = { id: event.pointerId, start: withinBox(pt, regionBox), kind: 'mask' }
      } else {
        setMasks([])
        dragOrigin.current = { id: event.pointerId, start: pt, kind: 'region' }
      }
      return
    }
    dragOrigin.current = { id: event.pointerId, start: pt, kind: 'draw' }
    setActiveStroke({ id: crypto.randomUUID(), points: [pt], bounds: strokeBounds([pt]), color: resolveStrokeColor(), width: 4 })
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (tool === 'select') { gestures.onMove(event); return }
    const drag = dragOrigin.current
    if (!drag || drag.id !== event.pointerId) return
    const pt = relPoint(event)
    if (drag.kind === 'region') setRegionBox(boxBetween(drag.start, pt))
    else if (drag.kind === 'mask' && regionBox !== null) setMaskDraft(boxBetween(drag.start, withinBox(pt, regionBox)))
    else if (drag.kind === 'draw') {
      setActiveStroke(prev => {
        if (!prev) return null
        const points = [...prev.points, pt]
        return { ...prev, points, bounds: strokeBounds(points) }
      })
    }
  }

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (tool === 'select') { gestures.onUp(event); return }
    const drag = dragOrigin.current
    if (!drag || drag.id !== event.pointerId) return
    dragOrigin.current = null
    event.preventDefault()
    event.stopPropagation()
    const pt = relPoint(event)
    if (drag.kind === 'region') {
      const box = boxBetween(drag.start, pt)
      setRegionBox(box.width > 0.01 && box.height > 0.01 ? box : null)
    } else if (drag.kind === 'mask' && regionBox !== null) {
      const mask = boxBetween(drag.start, withinBox(pt, regionBox))
      setMaskDraft(null)
      if (mask.width > 0.005 && mask.height > 0.005) setMasks(list => list.length < 8 ? [...list, mask] : list)
    } else if (drag.kind === 'draw') {
      setActiveStroke(prev => {
        if (prev && prev.points.length > 1) setStrokes(list => [...list, prev])
        return null
      })
    }
  }

  const onPointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (tool === 'select') { gestures.onCancel(event); return }
    if (dragOrigin.current?.id !== event.pointerId) return
    dragOrigin.current = null
    setMaskDraft(null)
    setActiveStroke(null)
  }

  const onOverlayKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    const key = event.key.toLowerCase()
    const matched = TOOL_ITEMS.find(item => item.key === key)
    if (matched !== undefined) { event.preventDefault(); setTool(matched.id); return }
    if (event.key === 'Escape') { event.stopPropagation(); close(); return }
    if (tool === 'select') gestures.onKey(event)
  }

  const add = async () => {
    if (addingNow.current || totalCount === 0) return
    addingNow.current = true
    setAdding(true)
    setError(undefined)
    try {
      const trimmedNote = note.trim()
      const finalItems: SelectedWebReference[] = items.map(item => ({
        ...item,
        note: item.note || trimmedNote
      }))
      if (regionBox !== null || strokes.length > 0) {
        if (finalItems.length >= REFERENCE_LIMIT.count) throw new Error('引用数量已达上限，请先加入对话')
        const strokeBox = strokes.length > 0 ? unionBoxes(strokes.map(s => s.bounds)) : null
        const targetBox = regionBox !== null
          ? (strokeBox !== null ? unionBoxes([regionBox, strokeBox])! : regionBox)
          : strokeBox!
        const preview = await session.request('referenceCapture', {
          selection: {
            mode: 'region',
            from: { x: targetBox.x, y: targetBox.y },
            to: { x: Math.min(1, targetBox.x + targetBox.width), y: Math.min(1, targetBox.y + targetBox.height) },
            level: -1,
            box: targetBox,
            masks
          }
        })
        const compositedPng = preview.png && strokes.length > 0
          ? await compositeStrokesOnPng(preview.png, targetBox, strokes)
          : preview.png
        finalItems.push({
          id: crypto.randomUUID(),
          preview: { ...preview, png: compositedPng },
          note: trimmedNote,
          picture: true,
          styles: false,
          nearby: false
        })
      }
      const draftId = await addWebReferences(scopeId, tabId, finalItems, () => {
        if (!overlay.current?.isConnected || latestItems.current !== items) throw new Error('选区已变化，请再次确认')
      })
      close()
      requestAnimationFrame(() => focusComposer(draftId))
    } catch (cause) {
      if (overlay.current?.isConnected) setError(unwrapIpcError(cause))
    } finally {
      addingNow.current = false
      if (overlay.current?.isConnected) setAdding(false)
    }
  }

  const cardPosition = useMemo(() => {
    const boxes: ReferenceBox[] = []
    for (const item of items) {
      const b = item.outlines ? outlinesBox(item.outlines) : null
      if (b) boxes.push(b)
    }
    if (regionBox) boxes.push(regionBox)
    for (const s of strokes) boxes.push(s.bounds)
    const union = unionBoxes(boxes)
    const width = Math.min(360, Math.max(240, surfaceSize.width - 16))
    const estHeight = expanded ? 280 : 54
    const margin = 10
    if (union === null) {
      return { left: Math.max(margin, (surfaceSize.width - width) / 2), top: Math.max(56, surfaceSize.height - estHeight - margin), width }
    }
    const bx = union.x * surfaceSize.width, by = union.y * surfaceSize.height
    const bw = union.width * surfaceSize.width, bh = union.height * surfaceSize.height
    const candidates = [
      { left: bx + bw + 8, top: by },
      { left: bx - width - 8, top: by },
      { left: bx + bw - width, top: by + bh + 8 },
      { left: bx + bw - width, top: by - estHeight - 8 }
    ]
    const overflow = (p: { left: number; top: number }) =>
      Math.max(0, margin - p.left) + Math.max(0, margin - p.top) +
      Math.max(0, p.left + width - (surfaceSize.width - margin)) +
      Math.max(0, p.top + estHeight - (surfaceSize.height - margin))
    const best = candidates.reduce((a, b) => overflow(b) < overflow(a) ? b : a)
    return {
      left: Math.min(Math.max(margin, best.left), Math.max(margin, surfaceSize.width - width - margin)),
      top: Math.min(Math.max(52, best.top), Math.max(52, surfaceSize.height - estHeight - margin)),
      width
    }
  }, [expanded, items, regionBox, strokes, surfaceSize])

  const selectedOutlines = useMemo(() => {
    const list: ReferenceOutline[] = []
    for (const item of items) if (item.outlines) list.push(...item.outlines)
    if (regionBox) list.push(boxOutline(regionBox))
    return list
  }, [items, regionBox])
  const allStrokes = activeStroke ? [...strokes, activeStroke] : strokes
  const allMasks = maskDraft ? [...masks, maskDraft] : masks
  const statusError = error ?? session.notice

  return (
    <div className="absolute inset-0 z-20" data-web-reference-picker>
      {/* 顶部居中四模式悬浮胶囊（不占网页文档流） */}
      <div
        role="toolbar"
        aria-label="网页标注工具"
        data-web-reference-tools
        onPointerDown={event => event.stopPropagation()}
        onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); close() } }}
        className="popover-glass absolute top-2.5 left-1/2 z-30 flex -translate-x-1/2 flex-nowrap items-center gap-0.5 rounded-xl bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10"
      >
        {TOOL_ITEMS.map(item => (
          <Hint key={item.id} tip={item.tip} side="bottom">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-pressed={tool === item.id}
              disabled={!session.ready || gestures.busy}
              onClick={() => { setError(undefined); setTool(item.id); setMasking(false); overlay.current?.focus() }}
              className={tool === item.id
                ? 'h-7 rounded-lg bg-primary/12 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 hover:text-primary'
                : 'h-7 rounded-lg px-2.5 text-xs font-medium text-foreground'}
            >
              {item.label}
            </Button>
          </Hint>
        ))}
        <Separator orientation="vertical" className="mx-0.5 h-4" />
        <Hint tip="更多选项" side="bottom">
          <Button type="button" size="icon-xs" variant={expanded ? 'secondary' : 'ghost'} aria-label="展开标注详情" aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}>
            <SlidersHorizontal className="size-3.5" />
          </Button>
        </Hint>
        <Hint tip="退出标注（Esc）" side="bottom">
          <Button type="button" size="icon-xs" variant="ghost" aria-label="取消" onClick={close}>
            <X className="size-3.5" />
          </Button>
        </Hint>
      </div>

      {statusError && (
        <div role="alert" className="popover-glass absolute top-14 left-1/2 z-30 max-w-[calc(100%-24px)] -translate-x-1/2 truncate rounded-lg bg-popover px-3 py-1 text-xs text-destructive shadow-md ring-1 ring-destructive/20">
          {statusError}
        </div>
      )}

      {/* 覆盖在 webview 上的交互层 */}
      <div
        ref={overlay}
        role="region"
        tabIndex={0}
        aria-label="网页引用选择面"
        data-web-reference-surface
        style={{ cursor: tool === 'erase' ? 'cell' : 'crosshair' }}
        className="absolute inset-0 z-10 touch-none select-none outline-none"
        onPointerMove={onPointerMove}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onWheel={event => {
          setRegionBox(null); setMasks([]); setMasking(false); setStrokes([]); setActiveStroke(null)
          setItems(list => list.some(item => item.outlines !== undefined) ? list.map(item => item.outlines ? { ...item, outlines: undefined } : item) : list)
          gestures.onWheel(event)
        }}
        onKeyDown={onOverlayKey}
        onContextMenu={event => event.preventDefault()}
        onClick={event => event.stopPropagation()}
        onAuxClick={event => event.preventDefault()}
        onDragStart={event => event.preventDefault()}
        onDragOver={event => event.preventDefault()}
        onDrop={event => event.preventDefault()}
      >
        <WebReferenceOutlines
          paths={tool === 'select' ? gestures.hit?.outlines ?? [] : []}
          selectedPaths={selectedOutlines}
          masks={allMasks}
          strokes={allStrokes}
          badge={tool === 'select' ? gestures.hit?.anchor : undefined}
        />
      </div>

      {/* 智能贴边浮窗编辑卡 */}
      {showCard && (
        <div
          data-web-reference-composer
          style={{ left: cardPosition.left, top: cardPosition.top, width: cardPosition.width }}
          onPointerDown={event => event.stopPropagation()}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) { event.stopPropagation(); return }
            if (event.key === 'Escape') { event.stopPropagation(); close() }
          }}
          className="popover-glass absolute z-30 flex flex-col overflow-hidden rounded-xl bg-popover text-popover-foreground shadow-2xl ring-1 ring-foreground/10"
        >
          {expanded && (
            <div className="space-y-2 border-b p-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button type="button" size="xs" variant="outline" disabled={!session.ready || gestures.busy}
                  onClick={gestures.selectExistingText}>引用网页已选文字</Button>
                {tool === 'select' && (
                  <>
                    <Button type="button" size="xs" variant="ghost" disabled={!gestures.hit || gestures.hit.level === 0 || gestures.busy}
                      onClick={() => gestures.changeLevel(-1)}>内层</Button>
                    <Button type="button" size="xs" variant="ghost" disabled={!gestures.hit || gestures.hit.level >= gestures.hit.depth - 1 || gestures.busy}
                      onClick={() => gestures.changeLevel(1)}>外层</Button>
                  </>
                )}
                {regionBox !== null && (
                  <>
                    <Button type="button" size="xs" variant={masking ? 'secondary' : 'outline'} aria-pressed={masking}
                      onClick={() => { setTool('region'); setMasking(value => !value); overlay.current?.focus() }}>遮盖</Button>
                    {masks.length > 0 && <Button type="button" size="xs" variant="ghost" onClick={() => setMasks([])}>清除遮盖</Button>}
                  </>
                )}
              </div>
              {items.length > 0 && <SelectionList items={items} update={next => setItems(next)} />}
              {(regionBox !== null || strokes.length > 0) && (
                <div className="flex items-center justify-between text-muted-foreground">
                  <span>{regionBox !== null ? '已框选区域' : '已手绘标注'}{strokes.length > 0 ? ` · ${strokes.length} 笔` : ''}</span>
                  <Button type="button" size="xs" variant="ghost" className="text-muted-foreground hover:text-destructive"
                    onClick={() => { setRegionBox(null); setMasks([]); setStrokes([]) }}>清除画布</Button>
                </div>
              )}
            </div>
          )}
          <div className="flex items-end gap-1.5 p-2">
            <Button
              type="button"
              size="icon-sm"
              variant={expanded ? 'secondary' : 'ghost'}
              aria-label="展开或收起标注详情"
              aria-expanded={expanded}
              onClick={() => setExpanded(value => !value)}
              className="shrink-0"
            >
              <SlidersHorizontal className="size-3.5" />
            </Button>
            <textarea
              data-slot="input-group-control"
              rows={1}
              value={note}
              placeholder="描述要修改或引用的内容…"
              maxLength={REFERENCE_LIMIT.note}
              onChange={event => setNote(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void add()
                }
              }}
              className="max-h-24 min-h-7 min-w-0 flex-1 resize-none border-0 bg-transparent py-1 text-sm leading-5 outline-none placeholder:text-placeholder"
            />
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={totalCount === 0 || gestures.busy || adding}
              onClick={() => void add()}
              className="shrink-0"
            >
              加入对话{totalCount > 1 ? ' ' + totalCount : ''}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
