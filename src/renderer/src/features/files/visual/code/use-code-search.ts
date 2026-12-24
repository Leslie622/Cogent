/** 大文本/正则搜索150ms合并，单次1.5秒上限；隐藏、换查询和关闭都真正终止执行。 */
import { useEffect, useMemo, useState } from 'react'
import { findCodeMatches, type CodeSearchQuery } from './code-text'
type Result = ReturnType<typeof findCodeMatches>
const EMPTY: Result = { matches: [], error: null, truncated: false }
export function useCodeSearch(text: string, query: CodeSearchQuery, active: boolean): Result {
  const key = JSON.stringify(query)
  const local = useMemo(() => !query.regexp && text.length <= 64_000 ? findCodeMatches(text, query) : null, [text, key])
  const [snapshot, setSnapshot] = useState<{ text: string; key: string; result: Result } | null>(null)
  useEffect(() => {
    if (!active || local !== null || query.search === '') return
    let current = true, worker: Worker | undefined, deadline: ReturnType<typeof setTimeout> | undefined
    const finish = (result: Result): void => {
      if (!current) return
      current = false
      clearTimeout(deadline); worker?.terminate()
      setSnapshot({ text, key, result })
    }
    const debounce = setTimeout(() => {
      try {
        worker = new Worker(new URL('./code-search-worker.ts', import.meta.url), { type: 'module' })
        worker.onmessage = (event: MessageEvent<Result>) => finish(event.data)
        worker.onerror = () => finish({ matches: [], error: '搜索暂时失败，请重试', truncated: false })
        deadline = setTimeout(() => finish({ matches: [], error: '搜索用时过长，请简化表达式或缩小文件', truncated: false }), 1500)
        worker.postMessage({ text, query })
      } catch { finish({ matches: [], error: '无法启动搜索，请重新打开文件', truncated: false }) }
    }, 150)
    return () => { current = false; clearTimeout(debounce); clearTimeout(deadline); worker?.terminate() }
  }, [text, key, active, local])
  if (query.search === '') return EMPTY
  return local ?? (snapshot?.text === text && snapshot.key === key ? snapshot.result : EMPTY)
}
