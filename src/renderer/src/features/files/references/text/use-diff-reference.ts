/** 差异引用只读已冻结的两侧文本，用 Pierre 行号和侧别定位。 */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { SelectedLineRange, SelectionSide, VirtualizedFileDiff } from '@pierre/diffs'
import type { TurnFileDiff } from '@shared/changes'
import { diffReferenceAnchor, type DiffReferenceSource, type WorkspaceReference } from '@shared/workspace-context'
import { indexed } from '@shared/indexed'
import { activeReferenceDraft, insertConfirmedReferences } from '@/stores/reference-insertion'
import { focusComposer } from '@/lib/composer/focus-bus'
import { fileReferenceDigest, referenceFileLabel } from '@/lib/files/reference-identity'
import { bindFileReferenceView, waitForReferenceView } from '@/lib/files/reference-views'
import { unwrapIpcError } from '@/lib/ipc'
import { codeDocument } from '../../visual/code/code-text'
import { findQuotedText, selectedText } from './text-reference'

const sideOf = (side: SelectionSide): DiffReferenceSource['side'] => side === 'deletions' ? 'before' : 'after'

function selectedSideRange(view: VirtualizedFileDiff, split: boolean, side: SelectionSide, count: number, selection: SelectedLineRange) {
  const index = (line: number, side: SelectionSide) => view.getLineIndex(line, side)?.[split ? 1 : 0]
  const start = index(selection.start, selection.side ?? 'additions')
  const end = index(selection.end, selection.endSide ?? selection.side ?? 'additions')
  if (start === undefined || end === undefined) throw new Error('无法核实差异选区')
  const low = Math.min(start, end), high = Math.max(start, end)
  const lowerBound = (target: number) => {
    let left = 1, right = count + 1
    while (left < right) {
      const mid = Math.floor((left + right) / 2)
      const row = index(mid, side)
      if (row === undefined) throw new Error('无法核实差异行的位置')
      if (row < target) left = mid + 1
      else right = mid
    }
    return left
  }
  const first = lowerBound(low), last = lowerBound(high + 1) - 1
  return first > last ? undefined : { line: first, endLine: last }
}

export function useDiffReference({ active, loading, diff, tabId, scopeId, rendered, split }: {
  active: boolean; loading: boolean; diff: TurnFileDiff | null; tabId: string; scopeId: string; split: boolean
  rendered: RefObject<{ node: HTMLElement; instance: VirtualizedFileDiff } | null>
}) {
  const [lines, setLines] = useState<SelectedLineRange | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [expanded, setExpanded] = useState(false)
  const [review, setReview] = useState<{ references: WorkspaceReference[]; check: () => void }>()
  const enabled = active && !loading && diff?.status === 'text'
  const live = useRef({ diff, lines, enabled, split }); live.current = { diff, lines, enabled, split }
  const job = useRef<object | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const marked = useRef<HTMLElement[]>([])
  const gesture = useRef(0)
  const clearMarks = () => {
    clearTimeout(timer.current)
    marked.current.forEach(node => node.removeAttribute('data-cogent-diff-reference'))
    marked.current = []
  }
  useLayoutEffect(() => {
    setLines(null); setBusy(false); setError(undefined); setExpanded(false); setReview(undefined)
    if (!enabled) return
    const abort = () => { job.current = null; gesture.current++; setBusy(false); setReview(undefined); clearMarks() }
    window.addEventListener('blur', abort)
    const unbind = bindFileReferenceView(tabId, 'diff', async (source, signal, material) => {
      const revision = gesture.current
      if (source.kind !== 'diff' || source.turnId !== diff.turnId || source.changeId !== diff.changeId || source.revision !== diff.revision)
        throw new Error('原差异记录已变化')
      const text = source.side === 'before' ? diff.beforeText : diff.afterText
      if (text === undefined || await fileReferenceDigest(text) !== source.content) throw new Error('原差异内容无法核实')
      await findQuotedText(text, source.target, material.excerpt, true, signal)
      signal.throwIfAborted()
      const side = source.side === 'before' ? 'deletions' : 'additions'
      const { line, endLine } = source.target
      clearMarks()
      setLines(null)
      let expandedFold = false
      let placed = false
      await waitForReferenceView(() => {
          if (live.current.diff !== diff || !live.current.enabled || gesture.current !== revision) throw new Error('差异定位已取消')
          const view = rendered.current
          if (view === null || !view.node.isConnected) return
          const scroll = view.node.closest<HTMLElement>('.cogent-diff-scroll')
          if (scroll === null) return
          const root = view.node.shadowRoot
          if (root === null) return
          const indices = view.instance.getLineIndex(line, side)
          if (indices === undefined) throw new Error('这行未出现在冻结差异中')
          const index = indices[live.current.split ? 1 : 0]
          const all = Array.from(root.querySelectorAll<HTMLElement>('[data-line][data-line-index]'))
          const rowIndex = (row: HTMLElement) => Number(row.dataset.lineIndex?.split(',')[live.current.split ? 1 : 0])
          const sideLine = (row: HTMLElement) => {
            if (side === 'deletions' && (row.closest('[data-additions]') || row.dataset.lineType === 'change-addition')) return NaN
            if (side === 'additions' && (row.closest('[data-deletions]') || row.dataset.lineType === 'change-deletion')) return NaN
            return Number(side === 'deletions' && !live.current.split ? row.dataset.altLine ?? row.dataset.line : row.dataset.line)
          }
          const node = all.find(row => rowIndex(row) === index && sideLine(row) === line)
          if (node !== undefined && node.getClientRects().length > 0) {
            if (!placed) {
              const bounds = scroll.getBoundingClientRect(), row = node.getBoundingClientRect()
              scroll.scrollTop += row.top - bounds.top - (bounds.height - row.height) / 2
              placed = true
              return
            }
            const bounds = scroll.getBoundingClientRect(), rect = node.getBoundingClientRect()
            if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return
            for (const row of all) {
              const number = sideLine(row)
              if (number >= line && number <= endLine) {
                row.setAttribute('data-cogent-diff-reference', '')
                marked.current.push(row)
              }
            }
            return true
          }
          if (!expandedFold) { expandedFold = true; setExpanded(true); return }
          // 展开后由 Virtualizer 只挂载视口附近的行。
          const mounted = all.at(0)
          if (mounted !== undefined) scroll.scrollTop += mounted.getBoundingClientRect().top - scroll.getBoundingClientRect().top +
            (index - rowIndex(mounted)) * Math.max(16, mounted.offsetHeight) - scroll.clientHeight / 2
      }, signal)
      timer.current = setTimeout(clearMarks, 2200)
      return 'exact'
    })
    return () => { unbind(); job.current = null; clearMarks(); window.removeEventListener('blur', abort) }
  }, [enabled, diff, tabId, rendered, split])

  const add = async (options?: { targetLines?: SelectedLineRange; note?: string; focus?: boolean }) => {
    const activeLines = options?.targetLines ?? lines
    if (!enabled || activeLines === null || job.current !== null) return false
    const request = {}; job.current = request
    setBusy(true); setError(undefined)
    try {
      const { draft } = activeReferenceDraft(scopeId, tabId)
      const startingSide = activeLines.side ?? 'additions'
      const cross = activeLines.endSide !== undefined && activeLines.endSide !== startingSide
      const view = rendered.current?.instance
      if (view === undefined) throw new Error('差异视图尚未就绪')
      const sides: SelectionSide[] = cross ? ['deletions', 'additions'] : [startingSide]
      const note = options?.note?.trim() || undefined
      const references: WorkspaceReference[] = []
      for (const selectedSide of sides) {
        const side = sideOf(selectedSide)
        const text = side === 'before' ? diff.beforeText : diff.afterText
        if (text === undefined) throw new Error('选中一侧的原文不可用')
        const doc = codeDocument(text)
        const range = cross ? selectedSideRange(view, split, selectedSide, doc.lines.length, activeLines) :
          { line: Math.min(activeLines.start, activeLines.end), endLine: Math.max(activeLines.start, activeLines.end) }
        if (range === undefined) throw new Error('无法核实两侧的选区')
        const { line, endLine } = range
        const first = indexed(doc.lines, line - 1), last = indexed(doc.lines, endLine - 1)
        if (first === undefined || last === undefined) throw new Error('差异选区超出原文')
        const [value, content] = await Promise.all([selectedText(text, first.from, last.to, 'code', line, endLine), fileReferenceDigest(text)])
        const target = { ...value.target, kind: 'code' as const }
        const source: DiffReferenceSource = { kind: 'diff', tabId, turnId: diff.turnId, revision: diff.revision, changeId: diff.changeId,
          side, content, target, anchor: diffReferenceAnchor(side, target) }
        references.push({ refId: crypto.randomUUID(), label: referenceFileLabel(side === 'before' ? diff.oldPath ?? diff.path : diff.path),
          capturedAt: Date.now(), excerpt: value.excerpt, source, ...(note !== undefined && { note }) })
      }
      const check = () => {
        if (live.current.diff !== diff || !live.current.enabled ||
          (options?.targetLines === undefined && live.current.lines !== activeLines) ||
          activeReferenceDraft(scopeId, tabId).draft.edit !== draft.edit) throw new Error('差异选区或输入区已变化')
      }
      if (job.current !== request) return false
      check()
      if (cross) { setReview({ references, check }); return false }
      const draftId = await insertConfirmedReferences(scopeId, tabId, references.map(reference => ({ reference })), () => {
        if (job.current !== request) throw new Error('差异选区已失效')
        check()
      })
      if (options?.focus !== false) focusComposer(draftId)
      return true
    } catch (cause) { if (job.current === request) setError(unwrapIpcError(cause)); return false }
    finally { if (job.current === request) { job.current = null; setBusy(false) } }
  }
  const confirm = async () => {
    if (review === undefined || job.current !== null) return
    const request = {}; job.current = request
    setBusy(true); setError(undefined)
    try {
      const draftId = await insertConfirmedReferences(scopeId, tabId, review.references.map(reference => ({ reference })), () => {
        if (job.current !== request) throw new Error('差异选区已失效')
        review.check()
      })
      setReview(undefined)
      focusComposer(draftId)
    } catch (cause) { if (job.current === request) setError(unwrapIpcError(cause)) }
    finally { if (job.current === request) { job.current = null; setBusy(false) } }
  }
  return { enabled, lines, setLines, expanded, busy, error, add, review, confirm, cancelReview: () => setReview(undefined),
    userScroll: () => { gesture.current++; clearMarks() } }
}
