/** 文件图片与SVG共用安全img；倍率/拖动留在本tab，原图保存交给既有租约动作。 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { ChevronDown, Copy, Crop, Download, Minus, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Hint } from '@/components/Hint'
import { FileLoadingState } from '@/components/FileLoadingState'
import { Button } from '@/components/ui/button'
import { cn } from 'cn'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu'
import { useFilePreviewStore, type FileViewState } from '@/stores/file-preview'
import { useVisualScroll } from '../use-visual-scroll'
import { copyImagePreview } from './image-preview-clipboard'
import { imagePreviewGeometry } from './image-preview-geometry'
import { RegionReference, type RegionReferenceHandle } from '../../references/RegionReference'

export interface ImagePreviewProps {
  url: string
  name: string
  tabId: string
  active: boolean
  scrollMode?: 'source' | 'render'
  onSave: () => Promise<{ canceled: boolean }>
}
interface NaturalSize { url: string; width: number; height: number }
interface Anchor { x: number; y: number; imageX: number; imageY: number }
interface Drag { pointerId: number; x: number; y: number; left: number; top: number }
const EMPTY_SIZE = { width: 1, height: 1 }
/** 底部浮动控件条：固定单行高36（p-1 + icon-sm），底部内距12 + 与图像间隙12。
 *  不测条高：实测项与图像尺寸会互相回授，窄宽度下就逐帧互推。 */
const CONTROLS_SPACE = 60
/** 倍率菜单的预设档；适配（zoom=null）单独一项。 */
const ZOOM_PRESETS = [50, 100, 200] as const
const CHECKERBOARD = {
  backgroundColor: 'var(--background)',
  backgroundImage: 'linear-gradient(45deg,var(--muted) 25%,transparent 25%),linear-gradient(-45deg,var(--muted) 25%,transparent 25%),linear-gradient(45deg,transparent 75%,var(--muted) 75%),linear-gradient(-45deg,transparent 75%,var(--muted) 75%)',
  backgroundPosition: '0 0,0 8px,8px -8px,-8px 0', backgroundSize: '16px 16px'
}

export default function ImagePreview({ url, name, tabId, active, scrollMode = 'source', onSave }: ImagePreviewProps) {
  const saved = useFilePreviewStore<FileViewState | undefined>(state => state.views[tabId])
  // 控件条两组悬停滑动：缩放三钮一组，「复制 / 下载」一组（中间留空，胶囊不横跨）
  const zoomSlide = useHoverSlide()
  const fileSlide = useHoverSlide()
  const [natural, setNatural] = useState<NaturalSize | null>(null)
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })
  const [failure, setFailure] = useState<{ url: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const image = useRef<HTMLImageElement>(null)
  const zoomTriggerRef = useRef<HTMLButtonElement>(null)
  const zoomLabelRef = useRef<HTMLSpanElement>(null)
  const anchor = useRef<Anchor | null>(null)
  const drag = useRef<Drag | null>(null)
  const operation = useRef<object | null>(null)
  const alive = useRef(true)
  const current = useRef({ url, tabId, active }); current.current = { url, tabId, active }
  const ready = natural?.url === url
  const currentFailure = failure?.url === url ? failure.text : null
  const { ref: viewport, onScroll } = useVisualScroll(tabId, active, ready, scrollMode === 'render')
  // 视口高扣掉浮动控件条，适配与拖动都不让图像压到条下面。
  const zoom = saved?.zoom ?? null
  const geometry = imagePreviewGeometry(ready ? natural : EMPTY_SIZE, { width: viewportSize.width, height: Math.max(1, viewportSize.height - CONTROLS_SPACE) }, name, zoom)
  const canPan = ready && (geometry.width + 32 > viewportSize.width || geometry.height + 32 > viewportSize.height)
  const latest = useRef({ geometry, onScroll, ready, zoom, natural, name, viewportSize })
  latest.current = { geometry, onScroll, ready, zoom, natural, name, viewportSize }

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; operation.current = null }
  }, [])
  useEffect(() => {
    setBusy(false); setMenuOpen(false)
    operation.current = null; anchor.current = null; drag.current = null; setDragging(false)
    const element = viewport.current!
    return () => {
      const gesture = drag.current
      drag.current = null; anchor.current = null; operation.current = null
      if (gesture !== null && element.hasPointerCapture(gesture.pointerId)) element.releasePointerCapture(gesture.pointerId)
    }
  }, [url, tabId, viewport])
  useLayoutEffect(() => {
    if (!active) return
    const element = viewport.current!
    let timer: ReturnType<typeof setTimeout> | null = null
    // 适配态由 CSS object-contain 逐帧承接图像尺寸：拖拽分栏时直接更新倍率读数与最新 geometry ref，
    // 停顿后再同步 React 状态，避免拖拽过程每帧重渲染控件条、菜单与 RegionReference。
    const measure = () => {
      const width = element.clientWidth, height = element.clientHeight
      if (width <= 0 || height <= 0) return
      const state = latest.current
      if (state.zoom !== null || state.viewportSize.width === 0 || state.viewportSize.height === 0) {
        setViewportSize(previous => previous.width === width && previous.height === height ? previous : { width, height })
        return
      }
      if (state.viewportSize.width === width && state.viewportSize.height === height) return
      const nextGeometry = imagePreviewGeometry(
        state.ready && state.natural !== null ? state.natural : EMPTY_SIZE,
        { width, height: Math.max(1, height - CONTROLS_SPACE) },
        state.name,
        null
      )
      const prevAtMin = state.geometry.scale <= state.geometry.minScale
      const prevAtMax = state.geometry.scale >= state.geometry.maxScale
      const nextAtMin = nextGeometry.scale <= nextGeometry.minScale
      const nextAtMax = nextGeometry.scale >= nextGeometry.maxScale
      state.geometry = nextGeometry
      if (state.ready) {
        const percent = Math.round(nextGeometry.scale * 100)
        if (zoomLabelRef.current !== null) zoomLabelRef.current.textContent = `${percent}%`
        if (zoomTriggerRef.current !== null) zoomTriggerRef.current.setAttribute('aria-label', `图片缩放倍率 ${percent}%`)
      }
      if (prevAtMin !== nextAtMin || prevAtMax !== nextAtMax) {
        if (timer !== null) { clearTimeout(timer); timer = null }
        setViewportSize({ width, height })
        return
      }
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        const latestW = element.clientWidth, latestH = element.clientHeight
        if (latestW > 0 && latestH > 0) {
          setViewportSize(previous => previous.width === latestW && previous.height === latestH ? previous : { width: latestW, height: latestH })
        }
      }, 150)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      if (timer !== null) clearTimeout(timer)
      observer.disconnect()
    }
  }, [active, viewport])
  useEffect(() => {
    if (active) return
    const element = viewport.current!
    const gesture = drag.current
    drag.current = null; setDragging(false); setMenuOpen(false); anchor.current = null
    if (gesture !== null && element.hasPointerCapture(gesture.pointerId)) element.releasePointerCapture(gesture.pointerId)
  }, [active, viewport])

  // 实际渲染倍率：适配时由 CSS 决定，所以倍率不能读可能落后一帧的 geometry。
  const liveScale = (): number => {
    const element = image.current
    const { logicalWidth, scale } = latest.current.geometry
    if (element === null || logicalWidth <= 0) return scale
    const width = element.getBoundingClientRect().width
    return width > 0 ? width / logicalWidth : scale
  }
  const zoomTo = useRef<(scale: number, point?: { x: number; y: number }) => void>(() => {})
  zoomTo.current = (scale, point) => {
    if (!current.current.active || !latest.current.ready) return
    const element = viewport.current!, source = image.current!, rect = element.getBoundingClientRect(), imageRect = source.getBoundingClientRect()
    const x = point?.x ?? rect.left + element.clientWidth / 2, y = point?.y ?? rect.top + element.clientHeight / 2
    const { geometry } = latest.current
    // 锚点用当前真实像素宽除逻辑宽，适配刚被拖过一帧也不会把光标位置算歪。
    const scaleNow = imageRect.width > 0 ? imageRect.width / geometry.logicalWidth : geometry.scale
    anchor.current = { x: x - rect.left, y: y - rect.top, imageX: (x - imageRect.left) / scaleNow, imageY: (y - imageRect.top) / scaleNow }
    useFilePreviewStore.getState().setView(tabId, { zoom: Math.min(geometry.maxScale, Math.max(geometry.minScale, scale)) })
  }
  useLayoutEffect(() => {
    const point = anchor.current
    if (!active || !ready || point === null) return
    anchor.current = null
    const element = viewport.current!, rect = element.getBoundingClientRect(), imageRect = image.current!.getBoundingClientRect()
    element.scrollLeft += imageRect.left - rect.left + point.imageX * geometry.scale - point.x
    element.scrollTop += imageRect.top - rect.top + point.imageY * geometry.scale - point.y
    onScroll()
  }, [active, ready, geometry.scale, geometry.width, geometry.height, onScroll, viewport])
  useEffect(() => {
    if (!active || !ready) return
    const element = viewport.current!
    const wheel = (event: WheelEvent) => {
      if (drag.current !== null) return
      event.preventDefault()
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1)
      zoomTo.current(liveScale() * Math.exp(-Math.min(300, Math.max(-300, delta)) * 0.002), { x: event.clientX, y: event.clientY })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [active, ready, viewport])

  // 动作结果走全局 toast（与路径复制等其它入口同一出口），不在阅读面上插状态行。
  const run = async (kind: 'copy' | 'save') => {
    if (!active || !ready || operation.current !== null) return
    const job = {}; operation.current = job; setBusy(true)
    const owns = () => alive.current && operation.current === job && current.current.url === url && current.current.tabId === tabId
    try {
      if (kind === 'copy') { await copyImagePreview(image.current!); if (owns()) toast.success('图片已复制') }
      else { const result = await onSave(); if (owns() && !result.canceled) toast.success('原图已另存') }
    } catch (error) {
      if (owns()) toast.error(kind === 'copy' ? '复制图片失败' : '下载原图失败', { description: error instanceof Error ? error.message : String(error) })
    } finally { if (owns()) { operation.current = null; setBusy(false) } }
  }
  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!active || !canPan || drag.current !== null || event.button !== 0) return
    event.preventDefault()
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop }
    event.currentTarget.setPointerCapture(event.pointerId); setDragging(true)
  }
  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const gesture = drag.current
    if (gesture === null || gesture.pointerId !== event.pointerId) return
    event.currentTarget.scrollLeft = gesture.left - event.clientX + gesture.x
    event.currentTarget.scrollTop = gesture.top - event.clientY + gesture.y
    onScroll()
  }
  const pointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null; setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    onScroll()
  }
  const reset = (zoom: number | null) => {
    anchor.current = null
    useFilePreviewStore.getState().setView(tabId, scrollMode === 'render' ? { zoom, renderScrollTop: 0, renderScrollLeft: 0 } : { zoom, scrollTop: 0, scrollLeft: 0 })
    viewport.current!.scrollTop = 0; viewport.current!.scrollLeft = 0
  }
  // 倍率读数即菜单触发器：适配、实际大小与标准档都在这里，不再并排重复两个按钮。
  const zoomValue = zoom === null ? 'fit' : ZOOM_PRESETS.find(preset => Math.abs(zoom - preset / 100) < 0.001)?.toString() ?? 'custom'
  const pickZoom = (value: string) => {
    if (!ready) return
    if (value === 'fit') reset(null)
    else zoomTo.current(Number(value) / 100)
  }
  const keyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!active) return
    if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }))
    } else if (ready && (event.key === '+' || event.key === '=' || event.key === '-')) {
      event.preventDefault(); zoomTo.current(liveScale() * (event.key === '-' ? 1 / 1.25 : 1.25))
    } else if (ready && event.key === '0') { event.preventDefault(); reset(null) }
  }
  const disabled = !active || !ready
  /* 适配交给 CSS：位图 h/w-auto + max-*（密度>1 时只写逻辑像素宽高），SVG 撑满 + object-contain。
     拖动分栏时图像跟着布局逐帧变，不经过 React 状态，不会卡成阶梯。只有显式倍率才写像素尺寸。
     与 zcode 的 ImagePreviewContent 同一手法（imageClassName/imageStyle）。 */
  const fitClassName = geometry.svg
    ? 'h-full max-h-full w-full max-w-full object-contain'
    : 'h-auto max-h-full w-auto max-w-full object-contain'
  const imageProps = zoom === null
    ? { className: fitClassName, style: geometry.density > 1 && ready ? { width: geometry.logicalWidth, height: geometry.logicalHeight } : undefined }
    : { style: { width: geometry.width, height: geometry.height, maxWidth: 'none', maxHeight: 'none' } }
  const stageStyle = zoom !== null && ready
    ? { paddingBottom: CONTROLS_SPACE + 16, width: Math.max(viewportSize.width, geometry.width + 32), height: Math.max(viewportSize.height, geometry.height + 32) }
    : { paddingBottom: CONTROLS_SPACE + 16 }
  const regionRef = useRef<RegionReferenceHandle | null>(null)
  const [regionState, setRegionState] = useState<{ enabled: boolean; busy: boolean; picking: boolean; error?: string }>({ enabled: false, busy: false, picking: false })
  return <div className="@container relative flex h-full min-h-0 flex-col" data-image-preview aria-busy={busy}>
    {!ready && currentFailure === null && <FileLoadingState path={name} scopeKey={tabId} label="正在解码图片" className="pointer-events-none absolute inset-0 z-20" />}
    <RegionReference active={active} surface="image" hideTrigger handleRef={regionRef} onStateChange={setRegionState} getFrame={() => {
      if (!ready || image.current === null || viewport.current === null) return
      return { source: image.current, viewport: viewport.current, page: 1, revision: url }
    }} />
    {currentFailure !== null && <p role="alert" className="shrink-0 px-3 py-2 text-sm text-destructive">{currentFailure}，请用系统打开或检查SVG源码。</p>}
    <ContextMenu open={active && menuOpen} onOpenChange={setMenuOpen}>
      <ContextMenuTrigger render={<div ref={viewport} tabIndex={0} aria-label={'图片画布：' + name} className="scroll-fade-xy scroll-fade-edges relative min-h-0 flex-1 touch-none overflow-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" style={{ ...CHECKERBOARD, cursor: canPan ? dragging ? 'grabbing' : 'grab' : 'default' }} onScroll={onScroll} onKeyDown={keyboard} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onLostPointerCapture={pointerEnd} data-image-preview-viewport />}>
        <div className="grid min-h-full min-w-full place-items-center p-4" data-image-preview-stage style={stageStyle}>
          <img key={url} ref={image} src={url} alt={name} draggable={false} decoding="async" data-image-preview-image {...imageProps} style={ready ? imageProps.style : { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} onLoad={event => {
            if (current.current.url !== url) return
            const { naturalWidth: width, naturalHeight: height } = event.currentTarget
            if (width <= 0 || height <= 0) { setNatural(null); setFailure({ url, text: '图片没有可显示的尺寸' }); return }
            setNatural({ url, width, height }); setFailure(null)
          }} onError={() => { if (current.current.url === url) { setNatural(null); setFailure({ url, text: '图片解码失败' }) } }} />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem disabled={disabled || busy} onClick={() => void run('copy')}><Copy />复制图片</ContextMenuItem>
        <ContextMenuItem disabled={disabled || busy} onClick={() => void run('save')}><Download />下载原图</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={disabled} onClick={() => pickZoom('fit')}>适配图片</ContextMenuItem>
        <ContextMenuItem disabled={disabled} onClick={() => pickZoom('100')}>原始尺寸</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {/* 控件条浮在画布底部（左右下留距 + 阴影），不占阅读槽；倍率读数兼作适配/实际大小/预设档的菜单。
        单行不换行：窄到放不下时按容器宽度依次收掉 ±、再收掉复制/下载（右键菜单仍给），而不是换成两行。 */}
    <div className="popover-glass absolute inset-x-3 bottom-3 z-10 flex flex-nowrap items-center gap-1 overflow-hidden rounded-xl bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10" aria-label="图片控件" data-image-preview-controls>
      <div ref={zoomSlide.containerRef} className={cn(zoomSlide.containerClassName, 'flex min-w-0 flex-nowrap items-center gap-1')}>
        {zoomSlide.pill}
        <Hint tip="缩小图片"><Button variant="ghost" size="icon-sm" className="hidden @min-[15rem]:inline-flex" data-hover-slide aria-label="缩小图片" disabled={disabled || geometry.scale <= geometry.minScale} onClick={() => zoomTo.current(liveScale() / 1.25)}><Minus /></Button></Hint>
        <DropdownMenu>
          <Hint tip="缩放倍率"><DropdownMenuTrigger render={<Button ref={zoomTriggerRef} variant="ghost" size="sm" className="justify-center" data-hover-slide aria-label={ready ? `图片缩放倍率 ${Math.round(geometry.scale * 100)}%` : '图片缩放倍率'} disabled={disabled} data-image-preview-zoom />}>
            {/* 字宽固定：9%↔100%↔1000% 不改变按钮宽度，右侧 + 与复制/下载不会跟着移。 */}
            <span ref={zoomLabelRef} className="min-w-12 text-center tabular-nums">{ready ? `${Math.round(geometry.scale * 100)}%` : '—'}</span>
            <ChevronDown className="opacity-60" />
          </DropdownMenuTrigger></Hint>
          <DropdownMenuContent side="top" align="start">
            <DropdownMenuRadioGroup value={zoomValue} onValueChange={pickZoom}>
              <DropdownMenuRadioItem value="fit" closeOnClick>适配窗口</DropdownMenuRadioItem>
              {ZOOM_PRESETS.map(preset => <DropdownMenuRadioItem key={preset} value={preset.toString()} closeOnClick>{preset}%</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <Hint tip="放大图片"><Button variant="ghost" size="icon-sm" className="hidden @min-[15rem]:inline-flex" data-hover-slide aria-label="放大图片" disabled={disabled || geometry.scale >= geometry.maxScale} onClick={() => zoomTo.current(liveScale() * 1.25)}><Plus /></Button></Hint>
      </div>
      <div ref={fileSlide.containerRef} className={cn(fileSlide.containerClassName, 'ml-auto hidden min-w-0 flex-nowrap items-center gap-1 @min-[10rem]:flex')}>
        {fileSlide.pill}
        {regionState.enabled && (
          <Hint tip="框选引用"><Button variant="ghost" size="icon-sm" data-hover-slide aria-label="框选引用" disabled={disabled || busy || regionState.busy || regionState.picking} onClick={() => regionRef.current?.start()}><Crop /></Button></Hint>
        )}
        <Hint tip="复制图片"><Button variant="ghost" size="icon-sm" data-hover-slide aria-label="复制图片" disabled={disabled || busy} onClick={() => void run('copy')}><Copy /></Button></Hint>
        <Hint tip="下载原图"><Button variant="ghost" size="icon-sm" data-hover-slide aria-label="下载原图" disabled={disabled || busy} onClick={() => void run('save')}><Download /></Button></Hint>
      </div>
    </div>
  </div>
}
