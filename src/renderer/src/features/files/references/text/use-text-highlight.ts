/** 引用高亮独立于搜索与原生选区，寿命跟随当前查看器。 */
import { useCallback, useId, useLayoutEffect, useRef } from 'react'
import { clearCodeHighlights, updateCodeHighlights } from '../../visual/code/code-dom'

export function useTextHighlight(active: boolean) {
  const name = 'cogent-file-' + useId().replace(/\W/g, '')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const style = useRef<HTMLStyleElement | undefined>(undefined)
  const lifetime = useRef<AbortSignal | undefined>(undefined)
  const css = `::highlight(${name}) { background-color: Highlight; color: HighlightText; }`
  const clear = useCallback(() => {
    clearTimeout(timer.current)
    lifetime.current?.removeEventListener('abort', clear)
    lifetime.current = undefined
    clearCodeHighlights(name)
    style.current?.remove(); style.current = undefined
  }, [name])
  useLayoutEffect(() => clear, [active, clear])
  const show = useCallback((range: Range, others: Range[] = [], until?: AbortSignal, scroll = true) => {
    until?.throwIfAborted()
    clear()
    const tree = range.startContainer.getRootNode()
    if (tree instanceof ShadowRoot) {
      style.current = document.createElement('style')
      style.current.textContent = css
      tree.append(style.current)
    }
    if (scroll) range.startContainer.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' })
    updateCodeHighlights(name, [range, ...others])
    if (until === undefined) timer.current = setTimeout(clear, 2200)
    else {
      lifetime.current = until
      until.addEventListener('abort', clear, { once: true })
    }
  }, [name, css, clear])
  return { css, show }
}
