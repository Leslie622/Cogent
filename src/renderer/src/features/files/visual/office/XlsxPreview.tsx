/** 与Zcode使用同一Canvas/WASM查看器；组件只拥有阅读状态，文件字节与租约由上游持有。 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react'
import { XlsxViewer, setWasmSource, useXlsxViewerController, type XlsxViewerController } from '@extend-ai/react-xlsx'
import wasmUrl from '@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url'
import { IconQuote } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/Hint'
import { Separator } from '@/components/ui/separator'
import { useFileViewStateStore } from '@/stores/file-view-state'
import { documentUrl, installDocumentLinks } from '../links'
import { useVisualScroll } from '../use-visual-scroll'
import type { OfficeReferenceControls, VisualPreviewProps } from '../types'
import { selectionViewportRect, useSheetReference } from '../../references/office/use-sheet-reference'
import { SelectionActionPill } from '../../references/SelectionActionPill'
import { OfficeLoadingState } from './OfficeLoadingState'

// 绝对URL也能从生产file协议的module worker加载，不能相对worker目录再拼一次assets。
setWasmSource(new URL(wasmUrl, document.baseURI).href)
const MAX_BYTES = 25 * 1024 * 1024
type ScrollerProps = Parameters<NonNullable<ComponentProps<typeof XlsxViewer>['renderScroller']>>[0]
type ReadingScroll = ReturnType<typeof useVisualScroll>

function XlsxScrollport({ children, viewportProps, reading }: ScrollerProps & { reading: ReadingScroll }) {
  const libraryRef = viewportProps.ref
  const ref = useCallback((node: HTMLDivElement | null) => {
    reading.ref.current = node
    if (typeof libraryRef === 'function') {
      const cleanup = libraryRef(node)
      return () => { reading.ref.current = null; if (typeof cleanup === 'function') cleanup(); else libraryRef(null) }
    }
    if (libraryRef !== null) libraryRef.current = node
    return () => { reading.ref.current = null; if (libraryRef !== null) libraryRef.current = null }
  }, [libraryRef, reading.ref])
  return <div {...viewportProps} ref={ref} data-xlsx-scrollport onScroll={event => {
    viewportProps.onScroll?.(event)
    reading.onScroll()
  }}>{children}</div>
}

function SheetTabs({ controller, select, referenceControls, onReferenceAction }: {
  controller: XlsxViewerController
  select: (index: number) => void
  referenceControls?: OfficeReferenceControls
  onReferenceAction?: (action: 'quote' | 'region') => void
}) {
  const showQuote = Boolean(referenceControls?.quote?.enabled)
  if (controller.tabs.length <= 1 && !showQuote) return null
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = controller.tabs.length
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : event.key === 'ArrowLeft' ? (index - 1 + count) % count : event.key === 'ArrowRight' ? (index + 1) % count : null
    if (next === null) return
    event.preventDefault()
    select(next)
    event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next].focus()
  }
  return <div className="flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1 text-sm shadow-xs" aria-label="工作表控件">
    {controller.tabs.length > 1 && <div role="tablist" aria-label="工作表" className="scrollbar-native flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
      {controller.tabs.map((tab, index) => <Hint key={tab.id} tip={tab.name}><Button type="button" role="tab" size="sm"
        variant={index === controller.activeTabIndex ? 'secondary' : 'ghost'}
        className="max-w-48 shrink-0 truncate" aria-selected={index === controller.activeTabIndex}
        tabIndex={index === controller.activeTabIndex ? 0 : -1} onClick={() => select(index)} onKeyDown={event => keyDown(event, index)}>{tab.name}</Button></Hint>)}
    </div>}
    {controller.tabs.length > 1 && showQuote && <Separator orientation="vertical" className="mx-1 h-4.5 data-[orientation=vertical]:self-center" />}
    {showQuote && referenceControls?.quote && (
      <div className="flex shrink-0 items-center">
        <Hint tip={referenceControls.quote.label}>
          <Button type="button" variant="ghost" size="icon" aria-label={referenceControls.quote.label}
            disabled={referenceControls.quote.busy} onPointerDown={event => event.preventDefault()} onClick={() => onReferenceAction?.('quote')}>
            <IconQuote className="size-4.5" />
          </Button>
        </Hint>
      </div>
    )}
  </div>
}

function WorkbookPreview({ buffer, name, tabId, active, loadingElapsed, onOpenUrl, dark, referenceView, referenceControls, onReferenceAction }: VisualPreviewProps & { dark: boolean }) {
  const root = useRef<HTMLDivElement>(null)
  const controller = useXlsxViewerController({ file: buffer, fileName: name, readOnly: true, maxFileSizeBytes: MAX_BYTES })
  // 只在新字节/标签开始时截取恢复目标，后续默认第一表不能覆盖尚待恢复的表名。
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 动态tabId尚无偏好，Record索引未启用noUncheckedIndexedAccess。
  const request = useMemo(() => ({ sheet: useFileViewStateStore.getState().views[tabId]?.sheet }), [buffer, tabId])
  const [restored, setRestored] = useState<typeof request | null>(null)
  const ready = restored === request && !controller.isLoading && controller.error === null
  const { ref: scrollRef, onScroll, restore } = useVisualScroll(tabId, active, ready)
  const reading = useMemo(() => ({ ref: scrollRef, onScroll, restore }), [scrollRef, onScroll, restore])
  const sheet = controller.activeTab?.name
  const selectionKey = controller.selection == null
    ? ''
    : `${sheet ?? ''}:${controller.selection.start.row}:${controller.selection.start.col}:${controller.selection.end.row}:${controller.selection.end.col}:${controller.zoomScale}`
  const [pillOpen, setPillOpen] = useState(false)
  const [pillAnchor, setPillAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  const isMultiCell = controller.selection != null && (controller.selection.start.row !== controller.selection.end.row || controller.selection.start.col !== controller.selection.end.col)
  const canQuote = Boolean(active && ready && referenceControls?.quote?.enabled)
  const refreshPill = useCallback(() => {
    if (!canQuote || (!pillOpen && !isMultiCell)) { setPillAnchor(null); return }
    setPillAnchor(selectionViewportRect(controller, scrollRef.current))
  }, [canQuote, controller, isMultiCell, pillOpen, scrollRef])
  useEffect(() => {
    if (isMultiCell && canQuote) setPillOpen(true)
  }, [canQuote, isMultiCell, selectionKey])
  useEffect(() => {
    if (!active || !ready) setPillOpen(false)
  }, [active, ready])
  useEffect(() => {
    refreshPill()
  }, [refreshPill, selectionKey])
  useEffect(() => {
    const node = scrollRef.current
    if (node === null || !canQuote) return
    const onPointerUp = () => {
      setPillOpen(true)
      requestAnimationFrame(() => setPillAnchor(selectionViewportRect(controller, scrollRef.current)))
    }
    const onScrollUpdate = () => requestAnimationFrame(refreshPill)
    node.addEventListener('pointerup', onPointerUp)
    node.addEventListener('scroll', onScrollUpdate, { passive: true })
    window.addEventListener('resize', onScrollUpdate)
    return () => {
      node.removeEventListener('pointerup', onPointerUp)
      node.removeEventListener('scroll', onScrollUpdate)
      window.removeEventListener('resize', onScrollUpdate)
    }
  }, [canQuote, controller, refreshPill, scrollRef])
  useSheetReference(referenceView, active, ready, controller, scrollRef)

  useEffect(() => {
    if (!active || controller.isLoading || controller.error !== null || controller.tabs.length === 0) return
    if (restored !== request) {
      const index = request.sheet === undefined ? -1 : controller.tabs.findIndex(tab => tab.name === request.sheet)
      if (index >= 0 && index !== controller.activeTabIndex) { controller.setActiveTabIndex(index); return }
      // Chartsheet可能比普通worksheet晚到，不能先把它当成已删除的工作表。
      if (index < 0 && request.sheet !== undefined && controller.isChartsLoading) return
      setRestored(request)
      return
    }
    if (sheet !== undefined) useFileViewStateStore.getState().setView(tabId, { sheet })
  }, [active, controller.isLoading, controller.error, controller.tabs, controller.activeTabIndex, controller.isChartsLoading, controller.setActiveTabIndex, request, restored, sheet, tabId])

  const select = useCallback((index: number) => {
    controller.setActiveTabIndex(index)
    setRestored(request)
    useFileViewStateStore.getState().setView(tabId, { sheet: controller.tabs[index].name })
  }, [controller.setActiveTabIndex, controller.tabs, request, tabId])
  const openLink = useCallback((value: string) => {
    const url = documentUrl(value)
    if (url !== null) onOpenUrl(url)
  }, [onOpenUrl])
  useEffect(() => installDocumentLinks(root.current!, onOpenUrl), [onOpenUrl])
  const scroller = useCallback((props: ScrollerProps) => <XlsxScrollport {...props} reading={reading} />, [reading])

  return <div ref={root} data-office-preview-kind="excel" data-xlsx-preview={tabId}
    data-sheet-selection={controller.selectedRangeAddress ?? undefined} className="flex h-full min-h-0 min-w-0 flex-col gap-2 overflow-hidden bg-muted/30 p-2">
    <div className="min-h-0 min-w-0 flex-1 overflow-hidden border border-border bg-card shadow-xs">
      <XlsxViewer controller={controller} height="100%" isDark={dark} readOnly rounded={false} showDefaultToolbar={false}
        toolbar={null} renderScroller={scroller} onOpenLink={openLink}
        loadingState={<OfficeLoadingState name={name} scopeKey={tabId} initialElapsedMs={loadingElapsed} label="正在加载电子表格" className="h-full w-full" />}
        errorState={error => <div role="alert" className="p-3 text-sm text-destructive">无法显示电子表格：{error.message}</div>}
        fileTooLargeState={<div role="alert" className="p-3 text-sm text-destructive">电子表格超过25 MiB，无法预览，请使用系统打开。</div>}
      />
    </div>
    {!controller.isLoading && controller.error === null && (
      <SheetTabs controller={controller} select={select} referenceControls={referenceControls} onReferenceAction={onReferenceAction} />
    )}
    {canQuote && pillOpen && controller.selectedRangeAddress != null && sheet !== undefined && (
      <SelectionActionPill
        anchor={pillAnchor}
        prefix={`${sheet} · ${controller.selectedRangeAddress}`}
        label="单元格选区操作"
        actions={[
          {
            key: 'quote-cells',
            label: '引用',
            icon: <IconQuote className="size-3.5" />,
            disabled: referenceControls?.quote?.busy,
            onClick: () => { setPillOpen(false); onReferenceAction?.('quote') }
          }
        ]}
      />
    )}
  </div>
}

/** dark 由宿主（主窗或 OfficeFrame）显式传入：沙箱 iframe 没有可用的外观 store/localStorage。 */
export default function XlsxPreview(props: VisualPreviewProps & { dark?: boolean }) {
  if (props.buffer.byteLength > MAX_BYTES) return <div role="alert" className="p-3 text-sm text-destructive">电子表格超过25 MiB，无法预览，请使用系统打开。</div>
  return <WorkbookPreview {...props} dark={props.dark ?? false} />
}
