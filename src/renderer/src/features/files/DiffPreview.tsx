/** 工作区冻结 Diff 查看器：按需加载回合首尾文本并在 Pierre MultiFileDiff 中渲染统一/双栏对比。 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { MultiFileDiff, Virtualizer, type MultiFileDiffProps } from '@pierre/diffs/react'
import type { DiffLineAnnotation, SelectedLineRange, VirtualizedFileDiff } from '@pierre/diffs'
import { Columns2, ExternalLink, RotateCw, Rows3, WrapText } from 'lucide-react'
import { IconMessageCircle, IconQuote } from '@tabler/icons-react'
import type { TurnFileDiff } from '@shared/changes'
import { FileIcon } from '@/components/FileIcon'
import { Hint } from '@/components/Hint'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { useAppearanceStore, useIsDarkMode } from '@/stores/appearance'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import { cn } from 'cn'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { removeComposerReference } from '@/lib/composer/insert-bus'
import { useDiffReference } from './references/use-diff-reference'
import { InlineCommentAnnotation, type InlineCommentEntry } from './references/InlineCommentAnnotation'
import { pierreCommentUnsafeCss } from './references/pierre-comment-styles'
import { SelectionActionPill } from './references/SelectionActionPill'
import { useDraftReferences } from './references/use-draft-references'

type DiffTab = Extract<WorkspaceTab, { kind: 'diff' }>
interface DiffAnnotationGroup { entries: InlineCommentEntry[] }
interface DiffCommentDraft { id: string; range: SelectedLineRange }

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function nonTextCopy(diff: TurnFileDiff): { title: string; description: string } {
  switch (diff.status) {
    case 'binary':
      return {
        title: '二进制文件',
        description: '二进制内容不支持逐行文本差异对比。'
      }
    case 'oversized':
      return {
        title: '超出单文件大小上限',
        description: '文件超出 20 MiB 快照或差异对比预算，仅保留变更记录与元数据。'
      }
    case 'timeout':
      return {
        title: '差异计算超时',
        description: '本次文本差异计算超过时间预算，未能生成逐行对比。'
      }
    case 'non-text-change':
      return {
        title: '非普通文本变更',
        description: diff.reason ?? '仅符号链接或文件类型发生变化。'
      }
    case 'unreadable':
      return {
        title: '文件不可读',
        description: diff.reason ?? '读取快照或原文件失败。'
      }
    default:
      return {
        title: '差异暂不可用',
        description: diff.reason ?? '未能获取该文件的文本差异内容。'
      }
  }
}

export default function DiffPreview({ tab, active }: { tab: DiffTab; active: boolean }) {
  const [diff, setDiff] = useState<TurnFileDiff | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified')
  // 视图切换两钮之间的悬停滑动（2026-11-28）：当前档自带底色、悬停不改底色，胶囊不停上去
  const viewSlide = useHoverSlide()
  const [reloadSeq, setReloadSeq] = useState(0)
  const dark = useIsDarkMode()
  const showLineNumbers = useAppearanceStore((s) => s.showLineNumbers)
  const codeWrap = useAppearanceStore((s) => s.codeWrap)
  const setCodeWrap = useAppearanceStore((s) => s.setCodeWrap)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const scrollPos = useRef({ top: 0, left: 0 })
  const instanceRef = useRef<VirtualizedFileDiff | null>(null)
  const rendered = useRef<{ node: HTMLElement; instance: VirtualizedFileDiff } | null>(null)
  const quote = useDiffReference({ active, loading, diff, tabId: tab.id, scopeId: tab.scopeId, rendered, split: diffStyle === 'split' })
  const { draftId, references } = useDraftReferences()
  const [commentDraft, setCommentDraft] = useState<DiffCommentDraft | null>(null)
  const [pillAnchor, setPillAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null)

  const openGutterDraftRef = useRef<(range: SelectedLineRange) => void>(() => {})
  openGutterDraftRef.current = (range: SelectedLineRange) => {
    if (!quote.enabled) return
    setPillAnchor(null)
    setCommentDraft({ id: crypto.randomUUID(), range })
  }
  const onGutterUtilityClick = useCallback((range: SelectedLineRange) => {
    openGutterDraftRef.current(range)
  }, [])

  const measureSelectedLines = useCallback(() => {
    if (!active || !quote.enabled || quote.lines === null || commentDraft !== null || quote.review !== undefined) {
      setPillAnchor(null)
      return
    }
    const root = rendered.current?.node.shadowRoot
    const row = root?.querySelector<HTMLElement>('[data-selected-line]')
    const rect = row?.getBoundingClientRect()
    if (rect === undefined || (rect.width === 0 && rect.height === 0)) { setPillAnchor(null); return }
    setPillAnchor({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
  }, [active, commentDraft, quote.enabled, quote.lines, quote.review])

  useEffect(() => {
    if (quote.lines === null || commentDraft !== null || quote.review !== undefined || !active) {
      setPillAnchor(null)
      return
    }
    const frame = requestAnimationFrame(measureSelectedLines)
    return () => cancelAnimationFrame(frame)
  }, [active, commentDraft, measureSelectedLines, quote.lines, quote.review])

  const lineAnnotations = useMemo<DiffLineAnnotation<DiffAnnotationGroup>[]>(() => {
    if (diff === null || diff.status !== 'text') return []
    const items: DiffLineAnnotation<DiffAnnotationGroup>[] = []
    const push = (side: 'deletions' | 'additions', lineNumber: number, entry: InlineCommentEntry) => {
      const existing = items.find(item => item.side === side && item.lineNumber === lineNumber)
      if (existing !== undefined) existing.metadata.entries.push(entry)
      else items.push({ side, lineNumber, metadata: { entries: [entry] } })
    }
    for (const ref of references) {
      if (ref.source.kind !== 'diff' || ref.source.turnId !== diff.turnId || ref.source.revision !== diff.revision || ref.source.changeId !== diff.changeId) continue
      if (!ref.note?.trim()) continue
      push(ref.source.side === 'before' ? 'deletions' : 'additions', ref.source.target.endLine, {
        id: ref.refId, kind: 'comment', rangeLabel: ref.source.anchor, text: ref.note
      })
    }
    if (commentDraft !== null) {
      const { range } = commentDraft
      const side = (range.endSide ?? range.side) === 'deletions' ? 'deletions' : 'additions'
      const start = Math.min(range.start, range.end), end = Math.max(range.start, range.end)
      const label = start === end ? `第 ${start} 行` : `第 ${start}–${end} 行`
      push(side, end, { id: commentDraft.id, kind: 'draft', rangeLabel: label, text: '' })
    }
    return items
  }, [commentDraft, diff, references])

  const submitDraft = async (current: DiffCommentDraft, note: string, asQuote: boolean) => {
    const ok = await quote.add({ targetLines: current.range, note, focus: asQuote })
    if (ok) { setCommentDraft(null); quote.setLines(null); setPillAnchor(null) }
  }

  useEffect(() => {
    const root = scrollerRef.current
    if (root === null || typeof ResizeObserver === 'undefined') return
    const sync = () => {
      const scroll = root.querySelector<HTMLElement>('.cogent-diff-scroll')
      const width = scroll?.clientWidth || root.clientWidth
      if (width > 0) root.style.setProperty('--cogent-annotation-max-width', `${width}px`)
    }
    const observer = new ResizeObserver(sync)
    observer.observe(root)
    const inner = root.querySelector('.cogent-diff-scroll')
    if (inner !== null) observer.observe(inner)
    sync()
    return () => observer.disconnect()
  }, [diff])

  const renderAnnotation = useCallback((annotation: DiffLineAnnotation<DiffAnnotationGroup>) => {
    const entries = annotation.metadata.entries
    const lastCommentIndex = entries.findLastIndex(e => e.kind === 'comment')
    return (
      <div className="flex flex-col gap-1">
        {entries.map((entry, idx) => (
          <InlineCommentAnnotation
            key={entry.id}
            entry={entry}
            busy={entry.kind === 'draft' && quote.busy}
            error={entry.kind === 'draft' ? quote.error : undefined}
            onCancel={() => setCommentDraft(null)}
            onQuote={note => { if (commentDraft !== null) void submitDraft(commentDraft, note, true) }}
            onComment={note => { if (commentDraft !== null) void submitDraft(commentDraft, note, false) }}
            onReply={quote.enabled && commentDraft === null && idx === lastCommentIndex ? () => setCommentDraft({ id: crypto.randomUUID(), range: { start: annotation.lineNumber, end: annotation.lineNumber, side: annotation.side } }) : undefined}
            onDelete={refId => removeComposerReference(draftId, refId)}
          />
        ))}
      </div>
    )
  }, [commentDraft, draftId, quote.busy, quote.enabled, quote.error])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    void window.cogent
      .engineRequest('changes.diff', {
        sessionId: tab.sessionId,
        turnId: tab.turnId,
        revision: tab.revision,
        changeId: tab.changeId
      })
      .then(
        (result) => {
          if (!alive) return
          setDiff(result)
          setLoading(false)
        },
        (err: unknown) => {
          if (!alive) return
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        }
      )
    return () => { alive = false }
  }, [tab.sessionId, tab.turnId, tab.revision, tab.changeId, reloadSeq])

  // 重新激活隐藏的 Diff 标签时恢复滚动位置并确保虚拟行重绘。
  useEffect(() => {
    if (!active) return
    const frame = requestAnimationFrame(() => {
      if (scrollerRef.current !== null) {
        const viewport = scrollerRef.current.querySelector('.cogent-diff-scroll')
        if (viewport !== null) { viewport.scrollTop = scrollPos.current.top; viewport.scrollLeft = scrollPos.current.left }
      }
      const instance = instanceRef.current as unknown as { setVisibility?: (v: boolean) => void; rerender?: () => void } | null
      instance?.setVisibility?.(true)
      instance?.rerender?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [active])

  const postRender = useCallback((node: HTMLElement, instance: unknown) => {
    instanceRef.current = instance as VirtualizedFileDiff
    rendered.current = { node, instance: instance as VirtualizedFileDiff }
  }, [])

  const options = useMemo<NonNullable<MultiFileDiffProps<DiffAnnotationGroup>['options']>>(() => ({
    diffStyle,
    disableFileHeader: true,
    disableLineNumbers: !showLineNumbers,
    overflow: codeWrap ? 'wrap' : 'scroll',
    theme: { light: 'pierre-light', dark: 'pierre-dark' },
    themeType: dark ? 'dark' : 'light',
    preferredHighlighter: 'shiki-wasm',
    tokenizeMaxLineLength: 1000,
    enableLineSelection: commentDraft === null,
    enableGutterUtility: quote.enabled && commentDraft === null,
    onGutterUtilityClick,
    expandUnchanged: quote.expanded,
    onLineSelected: quote.setLines,
    useTokenTransformer: false,
    onPostRender: postRender,
    unsafeCSS: pierreCommentUnsafeCss(codeWrap ? '' : '[data-code] { overflow-x: visible; }')
  }), [codeWrap, commentDraft, dark, diffStyle, onGutterUtilityClick, postRender, quote.enabled, quote.expanded, quote.setLines, showLineNumbers])

  const style = useMemo<CSSProperties>(() => ({ colorScheme: dark ? 'dark' : 'light' }), [dark])
  const oldFile = useMemo(
    () => diff === null ? null : { name: diff.oldPath ?? diff.path, contents: diff.beforeText ?? '' },
    [diff]
  )
  const newFile = useMemo(
    () => diff === null ? null : { name: diff.path, contents: diff.afterText ?? '' },
    [diff]
  )

  const openCurrentFile = () => {
    useWorkspaceStore.getState().openFile(
      { scope: { sessionId: tab.sessionId, turnId: tab.turnId, refs: [] }, target: tab.absolutePath },
      tab.scopeId
    )
  }

  const isTextDiff = diff === null || diff.status === 'text'
  const fallback = diff !== null && diff.status !== 'text' ? nonTextCopy(diff) : null

  return (
    <div className="flex h-full min-h-0 flex-col" data-diff-preview={tab.changeId}>
      <header className="flex h-10 shrink-0 items-center gap-1.5 border-b px-2" data-diff-toolbar>
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          <FileIcon path={tab.path} className="size-4 shrink-0" />
          <Hint tip={<span className="break-all">{diff?.oldPath !== undefined ? `${diff.oldPath} → ${tab.absolutePath}` : tab.absolutePath}</span>}>
            <span className="truncate">{tab.path}</span>
          </Hint>
          {diff !== null && (
            <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
              {diff.added !== null && diff.deleted !== null ? (
                <>
                  <span className="text-emerald-600 dark:text-emerald-400">+{diff.added}</span>
                  <span className="text-red-600 dark:text-red-400">-{diff.deleted}</span>
                </>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </span>
          )}
        </div>
        {isTextDiff && (
          <Hint tip={codeWrap ? '取消自动换行' : '长行自动换行'}>
            <Button size="icon-sm" variant={codeWrap ? 'secondary' : 'ghost'} aria-label="切换自动换行" aria-pressed={codeWrap} onClick={() => setCodeWrap(!codeWrap)}>
              <WrapText />
            </Button>
          </Hint>
        )}
        {isTextDiff && (
          <ButtonGroup ref={viewSlide.containerRef} className={cn(viewSlide.containerClassName, 'shrink-0')} aria-label="差异视图模式">
            {viewSlide.pill}
            <Hint tip="统一视图">
              <Button
                size="icon-sm"
                variant="outline"
                data-hover-slide
                aria-label="统一视图"
                aria-pressed={diffStyle === 'unified'}
                className={cn(diffStyle === 'unified' && 'bg-muted text-foreground hover:bg-muted')}
                onClick={() => setDiffStyle('unified')}
              >
                <Rows3 />
              </Button>
            </Hint>
            <Hint tip="双栏对照">
              <Button
                size="icon-sm"
                variant="outline"
                data-hover-slide
                aria-label="双栏对照"
                aria-pressed={diffStyle === 'split'}
                className={cn(diffStyle === 'split' && 'bg-muted text-foreground hover:bg-muted')}
                onClick={() => setDiffStyle('split')}
              >
                <Columns2 />
              </Button>
            </Hint>
          </ButtonGroup>
        )}
        <Hint tip="打开当前原文件">
          <Button size="sm" variant="outline" onClick={openCurrentFile}>
            <ExternalLink />原文件
          </Button>
        </Hint>
      </header>

      {loading && (
        <div className="p-4 text-sm text-muted-foreground">正在加载差异…</div>
      )}
      {!loading && error !== null && (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
          <p className="text-destructive">加载差异失败：{error}</p>
          <Button size="sm" variant="outline" onClick={() => setReloadSeq(v => v + 1)}>
            <RotateCw />重试
          </Button>
        </div>
      )}
      {!loading && error === null && diff !== null && fallback !== null && (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="flex max-w-sm flex-col items-center gap-3 text-center">
            <div className="flex size-10 items-center justify-center rounded-lg border bg-muted/60">
              <FileIcon path={tab.path} className="size-5" />
            </div>
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium text-foreground">{fallback.title}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">{fallback.description}</p>
            </div>
            <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-1.5 font-mono text-xs text-muted-foreground tabular-nums">
              <span>{diff.beforeExists ? formatByteSize(diff.beforeSize ?? 0) : '不存在'}</span>
              <span aria-hidden="true">→</span>
              <span className="text-foreground">{diff.afterExists ? formatByteSize(diff.afterSize ?? 0) : '不存在'}</span>
            </div>
            {diff.afterExists && (
              <Button size="sm" variant="outline" onClick={openCurrentFile}>
                <ExternalLink />打开文件预览
              </Button>
            )}
          </div>
        </div>
      )}
      {!loading && error === null && diff !== null && diff.status === 'text' && oldFile !== null && newFile !== null && (
        <div className="relative flex min-h-0 flex-1 flex-col" data-code-preview>
          {diff.kind === 'eol-or-encoding' && (
            <p role="status" className="border-b px-3 py-1.5 text-xs text-muted-foreground">
              仅换行符或编码变化（{diff.beforeEncoding ?? '未知'} → {diff.afterEncoding ?? '未知'}），文本行内容一致。
            </p>
          )}
          {diff.kind === 'renamed' && (
            <p role="status" className="border-b px-3 py-1.5 text-xs text-muted-foreground">
              按内容匹配为重命名：{diff.oldPath} → {diff.path}
            </p>
          )}
          <div
            ref={scrollerRef}
            onWheel={() => { setPillAnchor(null); quote.userScroll() }}
            className="code-typography min-h-0 flex-1"
            onScrollCapture={(e) => {
              if (!active || !(e.target instanceof HTMLDivElement) || !e.target.classList.contains('cogent-diff-scroll')) return
              scrollPos.current = { top: e.target.scrollTop, left: e.target.scrollLeft }
              setPillAnchor(null)
            }}
          >
            <Virtualizer className={cn('cogent-diff-scroll scroll-fade-xy scroll-fade-edges h-full overflow-auto', !codeWrap && 'scrollbar-native')} contentClassName={codeWrap ? 'min-h-full' : 'min-h-full w-max min-w-full'}>
              <MultiFileDiff<DiffAnnotationGroup>
                key={`${diff.revision}:${diffStyle}`}
                oldFile={oldFile}
                newFile={newFile}
                options={options}
                selectedLines={commentDraft?.range ?? quote.lines}
                lineAnnotations={lineAnnotations.length > 0 ? lineAnnotations : undefined}
                renderAnnotation={renderAnnotation}
                className="min-h-full"
                style={style}
              />
            </Virtualizer>
          </div>
          {quote.review !== undefined && (
            <div className="popover-glass absolute inset-x-3 bottom-3 z-30 mx-auto flex max-w-lg flex-col gap-2 rounded-xl bg-popover p-3 text-xs text-popover-foreground shadow-xl ring-1 ring-foreground/10">
              <div className="grid max-h-36 gap-2 overflow-auto sm:grid-cols-2">
                {quote.review.references.map(reference => (
                  <div key={reference.refId} className="min-w-0 rounded-md border bg-muted/40 p-2">
                    <p className="mb-1 font-medium text-muted-foreground">{reference.source.kind === 'diff' && reference.source.side === 'before' ? '修改前' : '修改后'}</p>
                    <pre className="font-mono whitespace-pre-wrap">{reference.excerpt}</pre>
                  </div>
                ))}
              </div>
              {quote.error !== undefined && <p role="alert" className="text-destructive">{quote.error}</p>}
              <div className="flex items-center justify-end gap-1.5">
                <Button size="xs" variant="ghost" disabled={quote.busy} onClick={quote.cancelReview}>取消</Button>
                <Button size="xs" variant="default" disabled={quote.busy} onClick={() => void quote.confirm().then(() => { setCommentDraft(null); setPillAnchor(null) })}>加入两侧引用</Button>
              </div>
            </div>
          )}
          {active && quote.enabled && (
            <SelectionActionPill
              anchor={pillAnchor}
              error={quote.error}
              actions={[
                {
                  key: 'quote',
                  label: '引用',
                  icon: <IconQuote className="size-3.5" />,
                  disabled: quote.busy,
                  onClick: () => { void quote.add().then(ok => { if (ok) { quote.setLines(null); setPillAnchor(null) } }) }
                },
                {
                  key: 'comment',
                  label: '评论',
                  icon: <IconMessageCircle className="size-3.5" />,
                  onClick: () => {
                    if (quote.lines === null) return
                    setCommentDraft({ id: crypto.randomUUID(), range: quote.lines })
                    setPillAnchor(null)
                  }
                }
              ]}
            />
          )}
        </div>
      )}
    </div>
  )
}
