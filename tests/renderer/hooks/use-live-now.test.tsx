/**
 * useLiveNow（对话活计时的共用挂钟）单测：
 * - 步长随小数精度，且不粗于读数的刻度：2 位小数逐 20ms 走百分位（「0.0x 不动」回归），
 *   1 位小数与整秒逐 100ms；
 * - 运行中切换小数精度，步长随之切换；
 * - 隐藏时暂停，回到可见或获焦立即对齐；
 * - inactive 不走，激活时先对齐再走。
 */
import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useLiveNow } from '@/hooks/use-live-now'
import { formatDuration } from '@/lib/format-duration'
import { useAppearanceStore } from '@/stores/appearance'

/** 起点带非零相位：0.66 秒起步，末位数字在不在动一眼可辨 */
const START = 9_340

let hidden = false

function Stopwatch({ active = true }: { active?: boolean }) {
  const precision = useAppearanceStore((state) => state.durationPrecision)
  const now = useLiveNow(active)
  return <span data-testid="clock">{formatDuration(Math.max(now - START, 0), precision, 'chinese')}</span>
}

type View = ReturnType<typeof render>

function reading(view: View): string | null {
  return view.getByTestId('clock').textContent
}

/** 推进假时钟后返回读数 */
function advance(view: View, ms: number): string | null {
  act(() => { vi.advanceTimersByTime(ms) })
  return reading(view)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  hidden = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  useAppearanceStore.setState({ durationPrecision: 2 })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('2 位小数逐 20ms 走百分位：每次 0.02，不再每 100ms 才跳 0.10', () => {
  const view = render(<Stopwatch />)
  // 回归前：0.66 → 0.76 → 0.86，百分位钉死在 6（步长比刻度粗，末位只剩定时器相位可变）
  expect(reading(view)).toBe('0.66 秒')
  expect(advance(view, 10)).toBe('0.66 秒')
  expect(advance(view, 10)).toBe('0.68 秒')
  expect(advance(view, 20)).toBe('0.70 秒')
  expect(advance(view, 60)).toBe('0.76 秒')
})

it('1 位小数与整秒逐 100ms 走', () => {
  useAppearanceStore.setState({ durationPrecision: 1 })
  const one = render(<Stopwatch />)
  expect(reading(one)).toBe('0.7 秒')
  expect(advance(one, 60)).toBe('0.7 秒')
  expect(advance(one, 40)).toBe('0.8 秒')
  one.unmount()

  // 整秒：读数按 100ms 栅格刷新，秒界（1.5 秒）落在下一个刻度，不等到 1s 步长
  vi.setSystemTime(10_000)
  useAppearanceStore.setState({ durationPrecision: 0 })
  const zero = render(<Stopwatch />)
  expect(reading(zero)).toBe('1 秒')
  expect(advance(zero, 60)).toBe('1 秒')
  expect(advance(zero, 820)).toBe('1 秒')
  expect(advance(zero, 20)).toBe('2 秒')
})

it('运行中切换小数精度，步长随之切换', () => {
  const view = render(<Stopwatch />)
  expect(advance(view, 20)).toBe('0.68 秒')

  act(() => { useAppearanceStore.setState({ durationPrecision: 0 }) })
  expect(reading(view)).toBe('1 秒')
  // 换成 100ms 步长后，20ms 处不再变化；秒界落在重启后的 100ms 栅格上
  expect(advance(view, 20)).toBe('1 秒')
  expect(advance(view, 100)).toBe('1 秒')
  expect(advance(view, 760)).toBe('1 秒')
  expect(advance(view, 20)).toBe('2 秒')
})

it('隐藏时暂停，回到可见或获焦立即对齐', () => {
  useAppearanceStore.setState({ durationPrecision: 0 })
  const view = render(<Stopwatch />)
  expect(reading(view)).toBe('1 秒')

  hidden = true
  fireEvent(document, new Event('visibilitychange'))
  expect(advance(view, 3_000)).toBe('1 秒')

  hidden = false
  fireEvent(document, new Event('visibilitychange'))
  expect(reading(view)).toBe('4 秒')
  expect(advance(view, 100)).toBe('4 秒')
  expect(advance(view, 840)).toBe('5 秒')

  // 时钟被外部拨动（休眠唤醒）：获焦即对齐，不等下一个刻度
  vi.setSystemTime(15_000)
  expect(reading(view)).toBe('5 秒')
  fireEvent(window, new Event('focus'))
  expect(reading(view)).toBe('6 秒')
})

it('inactive 不走，激活时先对齐再走', () => {
  const view = render(<Stopwatch active={false} />)
  expect(reading(view)).toBe('0.66 秒')
  expect(advance(view, 200)).toBe('0.66 秒')

  view.rerender(<Stopwatch active />)
  expect(reading(view)).toBe('0.86 秒')
  expect(advance(view, 20)).toBe('0.88 秒')
})
