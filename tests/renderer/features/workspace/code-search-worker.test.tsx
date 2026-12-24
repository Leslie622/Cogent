/** 防抖、超时与取消必须终止执行，已终止worker迟到回包不能发布旧结果。 */
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCodeSearch } from '@/features/files/visual/code/use-code-search'
const workers: FakeWorker[] = []
class FakeWorker {
  onmessage?: (event: MessageEvent) => void
  onerror?: () => void
  terminate = vi.fn(); postMessage = vi.fn()
  constructor() { workers.push(this) }
}
beforeEach(() => { workers.length = 0; vi.useFakeTimers(); vi.stubGlobal('Worker', FakeWorker) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })
const query = { search: '(a+)+$', regexp: true, caseSensitive: false, wholeWord: false }
it('正则合并到150ms后执行，1.5秒截止仍保持页面可交互并拒绝迟到结果', async () => {
  const { result } = renderHook(() => useCodeSearch('a'.repeat(5000) + '!', query, true))
  await act(() => vi.advanceTimersByTimeAsync(149)); expect(workers).toHaveLength(0)
  await act(() => vi.advanceTimersByTimeAsync(1)); expect(workers).toHaveLength(1)
  await act(() => vi.advanceTimersByTimeAsync(1500)); expect(result.current.error).toContain('用时过长')
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  act(() => workers[0].onmessage?.({ data: { matches: [{ from: 0, to: 1 }], error: null } } as MessageEvent))
  expect(result.current.error).toContain('用时过长')
})
it('查询替换、隐藏及卸载分别终止旧执行，迟到回包无效', async () => {
  const view = renderHook(({ search, active }) => useCodeSearch('large', { ...query, search }, active), { initialProps: { search: 'a', active: true } })
  await act(() => vi.advanceTimersByTimeAsync(150))
  view.rerender({ search: 'b', active: true }); expect(workers[0].terminate).toHaveBeenCalledOnce()
  await act(() => vi.advanceTimersByTimeAsync(150))
  act(() => workers[0].onmessage?.({ data: { matches: [], error: 'old', truncated: false } } as MessageEvent))
  expect(view.result.current.error).toBeNull()
  view.rerender({ search: 'b', active: false }); expect(workers[1].terminate).toHaveBeenCalledOnce()
  view.rerender({ search: 'c', active: true }); await act(() => vi.advanceTimersByTimeAsync(150))
  view.unmount(); expect(workers[2].terminate).toHaveBeenCalledOnce()
})
