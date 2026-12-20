/** 可见 BrowserPane 的人工选取面。覆盖层从按下开始消费输入，网页仍按原位置挂载。 */
import { useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { focusComposer } from '@/lib/composer/focus-bus'
import { unwrapIpcError } from '@/lib/ipc'
import { REFERENCE_LIMIT } from '@shared/workspace-context'
import type { WebReferenceMode, WebSelection } from '@shared/browser-reference'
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
  tools: HTMLDivElement
  close: () => void
}
const modes = { element: '元素', text: '文字', region: '区域' } as const
const maxPendingPictures = 16 * 1024 * 1024

export function BrowserReferencePicker({ scopeId, tabId, lease, surface, tools, close }: Props) {
  const overlay = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<WebReferenceMode>('element')
  const [error, setError] = useState<string>()
  const [items, setItems] = useState<SelectedWebReference[]>([])
  const [adding, setAdding] = useState(false)
  const addingNow = useRef(false)
  const latestItems = useRef(items); latestItems.current = items
  const session = useSelectionSession(lease, scopeId, surface, overlay)
  const confirm = async (selection: WebSelection) => {
    setError(undefined)
    if (items.length >= REFERENCE_LIMIT.count) throw new Error('引用数量已达上限，请先加入对话')
    const preview = await session.request('referenceCapture', { selection })
    if ((preview.png?.length ?? 0) + items.reduce((size, item) => size + (item.preview.png?.length ?? 0), 0) > maxPendingPictures)
      throw new Error('待确认的配图过多，请移除一处或先加入对话')
    setItems(list => [...list, { id: crypto.randomUUID(), preview, note: '', picture: selection.mode !== 'text', styles: selection.mode === 'element', nearby: false }])
  }
  const gestures = useSelectionGestures({ mode, ...session, surface: overlay, confirm, cancel: close, report: cause => setError(unwrapIpcError(cause)) })
  const add = async () => {
    if (addingNow.current) return
    addingNow.current = true
    setAdding(true)
    try {
      const draftId = await addWebReferences(scopeId, tabId, items, () => {
        if (!overlay.current?.isConnected || latestItems.current !== items) throw new Error('选区已变化，请再次确认')
      })
      close()
      requestAnimationFrame(() => focusComposer(draftId))
    } catch (cause) { if (overlay.current?.isConnected) setError(unwrapIpcError(cause)) }
    finally { addingNow.current = false; if (overlay.current?.isConnected) setAdding(false) }
  }
  const status = error ?? session.notice ?? (gestures.busy ? '正在读取选区…' : !session.ready ? '正在准备选择…' :
    gestures.hit?.anchor ?? (mode === 'text' ? '拖动选择文字' : mode === 'region' ? '拖出截图范围' : '点选元素或用方向键浏览'))
  return <>
    {createPortal(<div className="border-b bg-background" data-web-reference-tools
      onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); gestures.cancel() } }}>
      <div className="flex min-w-0 items-center gap-1 px-2 py-1">
        <div role="group" aria-label="选取方式" className="flex items-center">
          {(Object.keys(modes) as WebReferenceMode[]).map(value => <Button key={value} type="button" size="xs"
            variant={mode === value ? 'secondary' : 'ghost'} aria-pressed={mode === value}
            disabled={!session.ready || gestures.busy} onClick={() => { setError(undefined); setMode(value); overlay.current?.focus() }}>
            {modes[value]}
          </Button>)}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <Button size="xs" variant="ghost" onClick={gestures.cancel}>取消</Button>
          <Button size="xs" disabled={!items.length || gestures.busy || adding} onClick={() => void add()}>加入对话{items.length > 0 ? ' ' + items.length : ''}</Button>
        </div>
      </div>
      {/* 辅助按钮始终占用同一行。拖动和悬停期间出现按钮不能移动网页的坐标原点。 */}
      <div className="flex min-w-0 items-center gap-1 px-2 pb-1">
        <p role={error ? 'alert' : 'status'} className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={status}>{status}</p>
        {mode === 'element' && <div role="group" aria-label="元素层级" className="flex shrink-0 gap-1">
          <Button size="xs" variant="ghost" disabled={!gestures.hit || gestures.hit.level === 0 || gestures.busy} onClick={() => gestures.changeLevel(-1)}>内层</Button>
          <Button size="xs" variant="ghost" disabled={!gestures.hit || gestures.hit.level >= gestures.hit.depth - 1 || gestures.busy} onClick={() => gestures.changeLevel(1)}>外层</Button>
        </div>}
        {mode === 'text' && <Button size="xs" variant="ghost" disabled={!session.ready || gestures.busy} className="shrink-0"
          onClick={gestures.selectExistingText}>引用已有选文</Button>}
        {mode === 'region' && <div role="group" aria-label="区域操作" className="flex shrink-0 gap-1">
          <Button size="xs" variant="ghost" aria-pressed={gestures.masking} disabled={!gestures.box || gestures.busy}
            onClick={() => { gestures.setMasking(!gestures.masking); overlay.current?.focus() }}>遮盖</Button>
          <Button size="xs" variant="ghost" disabled={gestures.masks.length === 0 || gestures.busy} onClick={gestures.clearMasks}>清除遮盖</Button>
          <Button size="xs" variant="outline" disabled={!gestures.box || gestures.busy} onClick={gestures.confirmBox}>确认区域</Button>
        </div>}
      </div>
      {items.length > 0 && <SelectionList items={items} update={setItems} />}
    </div>, tools)}
    <div ref={overlay} className="absolute inset-0 z-10 cursor-crosshair touch-none select-none outline-none"
      role="region" tabIndex={0} aria-label="网页引用选择面" data-web-reference-surface
      onPointerMove={gestures.onMove} onPointerDown={gestures.onDown} onPointerUp={gestures.onUp}
      onPointerCancel={gestures.onCancel} onLostPointerCapture={gestures.onCancel} onWheel={gestures.onWheel} onKeyDown={gestures.onKey}
      onContextMenu={event => event.preventDefault()} onClick={event => event.stopPropagation()} onAuxClick={event => event.preventDefault()}
      onDragStart={event => event.preventDefault()} onDragOver={event => event.preventDefault()} onDrop={event => event.preventDefault()}>
      <WebReferenceOutlines paths={gestures.box ? [boxOutline(gestures.box)] :
        mode === 'text' ? gestures.textLines : gestures.hit?.outlines ?? []}
        masks={gestures.maskDraft ? [...gestures.masks, gestures.maskDraft] : gestures.masks} />
    </div>
  </>
}
