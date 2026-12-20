/** 源码预览以 Pierre File + Virtualizer 渲染；支持行号 +、选区浮条、视口宽度锁定与多处行内评论（按真实文件身份隔离）。 */
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { File, Virtualizer, type FileOptions } from '@pierre/diffs/react'
import type { LineAnnotation, SelectedLineRange } from '@pierre/diffs'
import { IconMessageCircle, IconQuote } from '@tabler/icons-react'
import type { FileLocation } from '@shared/files'
import { useAppearanceStore, useIsDarkMode } from '@/stores/appearance'
import { useFilePreviewStore } from '@/stores/file-preview'
import { removeComposerReference } from '@/lib/composer/insert-bus'
import { fileReferenceContent, fileReferenceOrigin } from '@/lib/files/reference-identity'
import { CodeSearch } from './visual/CodeSearch'
import { codeDocument, codeLineAt, codeLocation, EMPTY_CODE_QUERY, type CodeSearchQuery } from './visual/code-text'
import { useCodeView } from './visual/code-view'
import { useCodeSearch } from './visual/use-code-search'
import { FileReferenceContext, useFileReference } from './references/file-reference-context'
import { InlineCommentAnnotation, type InlineCommentEntry } from './references/InlineCommentAnnotation'
import { pierreCommentUnsafeCss } from './references/pierre-comment-styles'
import { SelectionActionPill } from './references/SelectionActionPill'
import { findQuotedText, findRelatedText, selectedText } from './references/text-reference'
import { useDraftReferences } from './references/use-draft-references'

interface TextPreviewProps { text: string; name: string; location?: FileLocation; tabId?: string; active?: boolean }
interface CodeCommentDraft { id: string; start: number; end: number; startLine: number; endLine: number }
interface CodeAnnotationGroup { entries: InlineCommentEntry[] }

function selectionRect(root: ShadowRoot | null): { x: number; y: number; width: number; height: number } | null {
  if (root === null) return null
  const selection = window.getSelection()
  if (selection === null) return null
  const browser: { getComposedRanges?: (opts: { shadowRoots: ShadowRoot[] }) => StaticRange[] } = selection
  const composed = browser.getComposedRanges?.({ shadowRoots: [root] })
  let range: Range | null = null
  if (composed !== undefined) {
    // Chromium 在 Shadow DOM 内选区（尤其多行跨节点选区）上会把外层 selection.isCollapsed 误报为 true，须先读 composed range。
    if (composed.length === 0 || composed[0].collapsed) return null
    range = document.createRange()
    range.setStart(composed[0].startContainer, composed[0].startOffset)
    range.setEnd(composed[0].endContainer, composed[0].endOffset)
  } else {
    if (selection.isCollapsed || selection.rangeCount === 0) return null
    range = selection.getRangeAt(0)
  }
  const rects = Array.from(range.getClientRects()).filter(item => item.width > 0 && item.height > 0)
  if (rects.length > 0) {
    const left = Math.min(...rects.map(item => item.left))
    const top = Math.min(...rects.map(item => item.top))
    const right = Math.max(...rects.map(item => item.right))
    const bottom = Math.max(...rects.map(item => item.bottom))
    if (right > left && bottom > top) return { x: left, y: top, width: right - left, height: bottom - top }
  }
  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

export default function TextPreview(props: TextPreviewProps) {
  // 内容版本变化重新创建行模型；隐藏/明暗切换保留 File 实例。
  const identity = useMemo(() => crypto.randomUUID(), [props.text, props.name, props.tabId])
  return <CodeDocument key={identity} {...props} />
}

function CodeDocument({ text, name, location, tabId, active = true }: TextPreviewProps) {
  const source = useMemo(() => codeDocument(text), [text])
  // Pierre的扩展名表不含svg；它的源码是XML，显式指定才能获得与文档源码相同的高亮。
  const file = useMemo(() => ({ name, contents: source.contents, ...(/\.svg$/i.test(name) ? { lang: 'xml' as const } : {}) }), [name, source])
  const dark = useIsDarkMode()
  const showLineNumbers = useAppearanceStore((s) => s.showLineNumbers)
  const codeWrap = useAppearanceStore((s) => s.codeWrap)
  const highlightName = 'cogent-code-' + useId().replace(/[^a-zA-Z0-9-]/g, '')
  const [query, setQuery] = useState<CodeSearchQuery>(() => {
    const saved = tabId === undefined ? undefined : useFilePreviewStore.getState().views[tabId]
    return saved?.searchQuery ?? EMPTY_CODE_QUERY
  })
  const [searchOpen, setSearchOpen] = useState(false)
  const [matchIndex, setMatchIndex] = useState(-1)
  const [status, setStatus] = useState<string | null>(null)
  const [pill, setPill] = useState<{ start: number; end: number; anchor: { x: number; y: number; width: number; height: number } } | null>(null)
  const [draft, setDraft] = useState<CodeCommentDraft | null>(null)
  const [fileIdentity, setFileIdentity] = useState<{ origin: string; content: string } | null>(null)
  const refContext = useContext(FileReferenceContext)
  const preview = refContext?.preview
  const { draftId, references } = useDraftReferences()
  const result = useCodeSearch(text, query, active)
  const view = useCodeView(source, tabId, active, query, result.matches, highlightName)

  // 用真实文件的 origin + content 过滤评论，防止 navigationMode=current 复用 tabId 时跨文件串评论。
  useEffect(() => {
    const descriptor = preview?.descriptor
    if (preview === undefined || descriptor == null) { setFileIdentity(null); return }
    let alive = true
    void Promise.all([fileReferenceOrigin(descriptor), fileReferenceContent(preview)])
      .then(([origin, content]) => { if (alive) setFileIdentity({ origin, content }) })
      .catch(() => { if (alive) setFileIdentity(null) })
    return () => { alive = false }
  }, [preview])

  // 同步可见滚动视口宽度给 Pierre CSS 变量，横向滚动时行内评论框不会溢出到右侧视口外或压住滚动条。
  useEffect(() => {
    const root = view.container.current
    if (root === null || typeof ResizeObserver === 'undefined') return
    const sync = () => {
      const scroll = root.firstElementChild as HTMLElement | null
      const width = scroll?.clientWidth || root.clientWidth
      if (width > 0) root.style.setProperty('--cogent-annotation-max-width', `${width}px`)
    }
    const observer = new ResizeObserver(sync)
    observer.observe(root)
    if (root.firstElementChild !== null) observer.observe(root.firstElementChild)
    sync()
    return () => observer.disconnect()
  }, [view.container])

  const quote = useFileReference('code', active, async (target, signal, material) => {
    if (target.kind !== 'code') throw new Error('引用类型与源码视图不符')
    const range = await findQuotedText(text, target, material.excerpt, material.sameContent, signal)
    const peers = await findRelatedText(text, material.together?.others, signal)
    await view.revealReference(range, signal, peers, material.together?.lifetime)
    return material.sameContent ? 'exact' : 'relocated'
  })

  const buildMaterial = async (start: number, end: number, note?: string, focus = true) => {
    const material = await selectedText(text, start, end, 'code', codeLineAt(source, start) + 1, codeLineAt(source, end - 1) + 1)
    const { target } = material
    const column = target.start - source.lines[target.line - 1].from + 1
    const endColumn = target.end - source.lines[target.endLine - 1].from
    return {
      ...material,
      ...(note !== undefined && { note }),
      focus,
      target: { ...target, column, endColumn: Math.max(1, endColumn) }
    }
  }

  const quickQuote = async (start: number, end: number) => {
    const ok = await quote.submit(() => buildMaterial(start, end, undefined, true))
    if (ok) setPill(null)
  }

  const submitDraft = async (current: CodeCommentDraft, note: string, asQuote: boolean) => {
    const ok = await quote.submit(() => buildMaterial(current.start, current.end, note || undefined, asQuote))
    if (ok) { setDraft(null); setPill(null) }
  }

  const openLineDraft = (startLine: number, endLine: number) => {
    if (!quote.enabled) return
    const first = Math.max(1, Math.min(source.lines.length, Math.min(startLine, endLine)))
    const last = Math.max(first, Math.min(source.lines.length, Math.max(startLine, endLine)))
    const start = source.lines[first - 1].from
    const end = source.lines[last - 1].to
    setPill(null)
    setDraft({ id: crypto.randomUUID(), start, end, startLine: first, endLine: last })
  }
  const openGutterDraftRef = useRef<(range: SelectedLineRange) => void>(() => {})
  openGutterDraftRef.current = (range: SelectedLineRange) => openLineDraft(range.start, range.end)
  const onGutterUtilityClick = useCallback((range: SelectedLineRange) => {
    openGutterDraftRef.current(range)
  }, [])

  const updateSelectionPill = useCallback(() => {
    if (!active || !quote.enabled || draft !== null) { setPill(null); return }
    const selection = view.readReferenceSelection()
    if (selection === null || selection.anchor === selection.head) { setPill(null); return }
    const start = Math.min(selection.anchor, selection.head)
    const end = Math.max(selection.anchor, selection.head)
    const anchor = selectionRect(view.getShadowRoot())
    if (anchor === null) { setPill(null); return }
    setPill({ start, end, anchor })
  }, [active, draft, quote.enabled, view])

  useEffect(() => {
    if (!active || draft !== null) setPill(null)
  }, [active, draft])

  useEffect(() => {
    if (pill === null) return
    const clear = () => setPill(null)
    window.addEventListener('resize', clear)
    window.addEventListener('blur', clear)
    return () => { window.removeEventListener('resize', clear); window.removeEventListener('blur', clear) }
  }, [pill])

  const { choose, hasSavedSelection } = view
  const firstLocation = useRef(true)
  const locationKey = location === undefined ? '' : `${location.line}:${location.column ?? 1}:${location.endLine ?? ''}`

  useEffect(() => {
    setStatus(null)
    if (location === undefined) return
    if (firstLocation.current && hasSavedSelection) { firstLocation.current = false; return }
    firstLocation.current = false
    const result = codeLocation(source, location)
    if ('warning' in result) setStatus(result.warning)
    else { choose(result.selection); setStatus(result.status) }
    // 相同定位的新对象不重置用户阅读位置。
  }, [source, locationKey, choose, hasSavedSelection])

  const move = useCallback((direction: number) => {
    if (result.matches.length === 0) return
    let next: number
    if (matchIndex < 0) {
      const after = result.matches.findIndex(match => match.from >= Math.min(view.selection.anchor, view.selection.head))
      next = direction > 0 ? (after < 0 ? 0 : after) : (after < 0 ? result.matches.length - 1 : (after - 1 + result.matches.length) % result.matches.length)
    } else next = (matchIndex + direction + result.matches.length) % result.matches.length
    const match = result.matches[next]
    setMatchIndex(next)
    choose({ anchor: match.from, head: match.to })
  }, [result.matches, matchIndex, view.selection, choose])
  const changeQuery = (next: CodeSearchQuery) => { setQuery(next); setMatchIndex(-1) }

  const lineAnnotations = useMemo<LineAnnotation<CodeAnnotationGroup>[]>(() => {
    const items: LineAnnotation<CodeAnnotationGroup>[] = []
    const push = (lineNumber: number, entry: InlineCommentEntry) => {
      const existing = items.find(item => item.lineNumber === lineNumber)
      if (existing !== undefined) existing.metadata.entries.push(entry)
      else items.push({ lineNumber, metadata: { entries: [entry] } })
    }
    if (fileIdentity !== null) {
      for (const ref of references) {
        if (ref.source.kind !== 'file' || ref.source.target.kind !== 'code') continue
        if (ref.source.origin !== fileIdentity.origin || ref.source.content !== fileIdentity.content) continue
        if (!ref.note?.trim()) continue
        push(ref.source.target.endLine, { id: ref.refId, kind: 'comment', rangeLabel: ref.source.anchor, text: ref.note })
      }
    }
    if (draft !== null) {
      const label = draft.startLine === draft.endLine ? `第 ${draft.startLine} 行` : `第 ${draft.startLine}–${draft.endLine} 行`
      push(draft.endLine, { id: draft.id, kind: 'draft', rangeLabel: label, text: '' })
    }
    return items
  }, [draft, fileIdentity, references])

  const options = useMemo<FileOptions<CodeAnnotationGroup>>(() => ({
    disableFileHeader: true,
    disableLineNumbers: !showLineNumbers,
    overflow: codeWrap ? 'wrap' : 'scroll',
    theme: { light: 'pierre-light', dark: 'pierre-dark' },
    themeType: dark ? 'dark' : 'light',
    preferredHighlighter: 'shiki-wasm',
    tokenizeMaxLineLength: 1000,
    enableGutterUtility: quote.enabled && draft === null,
    onGutterUtilityClick,
    useTokenTransformer: false,
    onPostRender: view.postRender,
    unsafeCSS: pierreCommentUnsafeCss(`${codeWrap ? '' : '[data-code] { overflow-x: visible; }'} ::highlight(${highlightName}) { background-color: Mark; color: MarkText; } ::highlight(${highlightName}-selection) { background-color: color-mix(in srgb, var(--diffs-modified-base) 26%, transparent); } ::highlight(${highlightName}-reference) { background-color: color-mix(in srgb, var(--diffs-modified-base) 32%, transparent); }`)
  }), [codeWrap, dark, draft, highlightName, onGutterUtilityClick, quote.enabled, showLineNumbers, view.postRender])
  const style = useMemo<CSSProperties>(() => ({ colorScheme: dark ? 'dark' : 'light' }), [dark])
  const selectedLines = useMemo(() => {
    if (draft !== null) return { start: draft.startLine, end: draft.endLine }
    const from = Math.min(view.selection.anchor, view.selection.head), to = Math.max(view.selection.anchor, view.selection.head)
    if (from === to && location === undefined) return undefined
    return { start: codeLineAt(source, from) + 1, end: codeLineAt(source, to > from ? to - 1 : to) + 1 }
  }, [draft, location, source, view.selection])

  const renderAnnotation = useCallback((annotation: LineAnnotation<CodeAnnotationGroup>) => {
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
            onCancel={() => setDraft(null)}
            onQuote={note => { if (draft !== null) void submitDraft(draft, note, true) }}
            onComment={note => { if (draft !== null) void submitDraft(draft, note, false) }}
            onReply={quote.enabled && draft === null && idx === lastCommentIndex ? () => openLineDraft(annotation.lineNumber, annotation.lineNumber) : undefined}
            onDelete={refId => removeComposerReference(draftId, refId)}
          />
        ))}
      </div>
    )
  }, [draft, draftId, quote.busy, quote.enabled, quote.error])

  return <div className="flex h-full min-h-0 flex-col select-text" data-code-preview onKeyDown={event => {
    if (active && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); setSearchOpen(true) }
  }}>
    {status !== null && <p role="status" className="px-3 py-2 text-xs">{status}</p>}
    {searchOpen && active && <CodeSearch query={query} onChange={changeQuery} count={result.matches.length} index={matchIndex} truncated={result.truncated} error={result.error} onMove={move} onClose={() => setSearchOpen(false)} />}
    <div
      ref={view.container}
      className="code-typography min-h-0 flex-1"
      onPointerUp={() => requestAnimationFrame(updateSelectionPill)}
      onKeyUp={() => requestAnimationFrame(updateSelectionPill)}
      onWheel={() => { if (pill !== null) setPill(null) }}
    >
      <Virtualizer className={codeWrap ? 'scroll-fade-xy scroll-fade-edges h-full overflow-auto' : 'scrollbar-native scroll-fade-xy scroll-fade-edges h-full overflow-auto'} contentClassName={codeWrap ? 'min-h-full' : 'min-h-full w-max min-w-full'}>
        <File<CodeAnnotationGroup>
          key={view.lineHeight}
          file={file}
          options={options}
          metrics={view.metrics}
          selectedLines={selectedLines}
          lineAnnotations={lineAnnotations.length > 0 ? lineAnnotations : undefined}
          renderAnnotation={renderAnnotation}
          className="min-h-full"
          style={style}
        />
      </Virtualizer>
    </div>
    {active && quote.enabled && (
      <SelectionActionPill
        anchor={pill?.anchor ?? null}
        error={quote.error}
        actions={[
          {
            key: 'quote',
            label: '引用',
            icon: <IconQuote className="size-3.5" />,
            disabled: quote.busy,
            onClick: () => { if (pill !== null) void quickQuote(pill.start, pill.end) }
          },
          {
            key: 'comment',
            label: '评论',
            icon: <IconMessageCircle className="size-3.5" />,
            onClick: () => {
              if (pill === null) return
              const startLine = codeLineAt(source, pill.start) + 1
              const endLine = codeLineAt(source, Math.max(pill.start, pill.end - 1)) + 1
              setDraft({ id: crypto.randomUUID(), start: pill.start, end: pill.end, startLine, endLine })
              setPill(null)
            }
          }
        ]}
      />
    )}
  </div>
}
