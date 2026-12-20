/** 源码预览以 Pierre File + Virtualizer 渲染；原文坐标、搜索与阅读状态由标签持有。 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { File, Virtualizer, type FileOptions } from '@pierre/diffs/react'
import type { FileLocation } from '@shared/files'
import { useAppearanceStore, useIsDarkMode } from '@/stores/appearance'
import { useFilePreviewStore } from '@/stores/file-preview'
import { CodeSearch } from './visual/CodeSearch'
import { codeDocument, codeLineAt, codeLocation, EMPTY_CODE_QUERY, type CodeSearchQuery } from './visual/code-text'
import { useCodeView } from './visual/code-view'
import { useCodeSearch } from './visual/use-code-search'
import { useFileReference } from './references/file-reference-context'
import { FileReferenceAction } from './references/reference-action'
import { findQuotedText, findRelatedText, selectedText } from './references/text-reference'

interface TextPreviewProps { text: string; name: string; location?: FileLocation; tabId?: string; active?: boolean }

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
  const result = useCodeSearch(text, query, active)
  const view = useCodeView(source, tabId, active, query, result.matches, highlightName)
  const quote = useFileReference('code', active, async (target, signal, material) => {
    if (target.kind !== 'code') throw new Error('引用类型与源码视图不符')
    const range = await findQuotedText(text, target, material.excerpt, material.sameContent, signal)
    const peers = await findRelatedText(text, material.together?.others, signal)
    await view.revealReference(range, signal, peers, material.together?.lifetime)
    return material.sameContent ? 'exact' : 'relocated'
  })
  const addQuote = () => void quote.submit(async () => {
    const selection = view.readReferenceSelection()
    if (selection === null || selection.anchor === selection.head) throw new Error('请先选择一段源码')
    const start = Math.min(selection.anchor, selection.head), end = Math.max(selection.anchor, selection.head)
    const material = await selectedText(text, start, end, 'code', codeLineAt(source, start) + 1, codeLineAt(source, end - 1) + 1)
    const { target } = material
    const column = target.start - source.lines[target.line - 1].from + 1
    const endColumn = target.end - source.lines[target.endLine - 1].from
    return { ...material, target: { ...target, column, endColumn: Math.max(1, endColumn) }, check: () => {
      const live = view.readReferenceSelection()
      if (live?.anchor !== selection.anchor || live.head !== selection.head) throw new Error('文字选区已变化')
    } }
  })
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
  const options = useMemo<FileOptions<undefined>>(() => ({
    disableFileHeader: true,
    disableLineNumbers: !showLineNumbers,
    overflow: codeWrap ? 'wrap' : 'scroll',
    theme: { light: 'pierre-light', dark: 'pierre-dark' },
    themeType: dark ? 'dark' : 'light',
    preferredHighlighter: 'shiki-wasm',
    tokenizeMaxLineLength: 1000,
    useTokenTransformer: false,
    onPostRender: view.postRender,
    unsafeCSS: `:host { --diffs-gap-block: 0px; } ${codeWrap ? '' : '[data-code] { overflow-x: visible; }'} ::highlight(${highlightName}) { background-color: Mark; color: MarkText; } ::highlight(${highlightName}-selection) { background-color: Highlight; color: HighlightText; } ::highlight(${highlightName}-reference) { background-color: Highlight; color: HighlightText; }`
  }), [codeWrap, dark, highlightName, showLineNumbers, view.postRender])
  const style = useMemo<CSSProperties>(() => ({ colorScheme: dark ? 'dark' : 'light' }), [dark])
  const selectedLines = useMemo(() => {
    const from = Math.min(view.selection.anchor, view.selection.head), to = Math.max(view.selection.anchor, view.selection.head)
    if (from === to && location === undefined) return undefined
    return { start: codeLineAt(source, from) + 1, end: codeLineAt(source, to > from ? to - 1 : to) + 1 }
  }, [location, source, view.selection])

  return <div className="flex h-full min-h-0 flex-col select-text" data-code-preview onKeyDown={event => {
    if (active && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); setSearchOpen(true) }
  }}>
    {status !== null && <p role="status" className="px-3 py-2 text-xs">{status}</p>}
    <FileReferenceAction {...quote} add={addQuote} />
    {searchOpen && active && <CodeSearch query={query} onChange={changeQuery} count={result.matches.length} index={matchIndex} truncated={result.truncated} error={result.error} onMove={move} onClose={() => setSearchOpen(false)} />}
    <div ref={view.container} className="code-typography min-h-0 flex-1">
      <Virtualizer className={codeWrap ? 'scroll-fade-xy scroll-fade-edges h-full overflow-auto' : 'scrollbar-native scroll-fade-xy scroll-fade-edges h-full overflow-auto'} contentClassName={codeWrap ? 'min-h-full' : 'min-h-full w-max min-w-full'}>
        <File key={view.lineHeight} file={file} options={options} metrics={view.metrics} selectedLines={selectedLines} className="min-h-full" style={style} />
      </Virtualizer>
    </div>
  </div>
}
