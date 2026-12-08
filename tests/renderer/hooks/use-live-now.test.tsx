/**
 * useLiveNow（对话活计时的共用挂钟）单测：
 * - 统一按 100ms（10Hz）步进，配合 liveDurationPrecision 最多展示到 0.1 秒，
 *   避免 20ms（50Hz）高频刷新导致数字跳动过快，同时让 0.1 秒与整秒边界准时落帧；
 * - 隐藏时暂停，回到可见或获焦立即对齐；
 * - inactive 不走，激活时先对齐再走。
 */
import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useLiveNow } from '@/hooks/use-live-now'
import { formatDuration, liveDurationPrecision } from '@/lib/format-duration'
import { useAppearanceStore } from '@/stores/appearance'

/** 起点带非零相位：0.66 秒起步，按 liveDurationPrecision(2)=1 初值为 0.7 秒 */
const START = 9_340

let hidden = false

function Stopwatch({ active = true }: { active?: boolean }) {
  const precision = useAppearanceStore((state) => state.durationPrecision)
  const now = useLiveNow(active)
  return <span data-testid="clock">{formatDuration(Math.max(now - START, 0), liveDurationPrecision(precision), 'chinese')}</span>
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

it('2 位小数配置下活计时按 100ms 步进、展示 1 位小数，避免 50Hz 过快跳动', () => {
  const view = render(<Stopwatch />)
  expect(reading(view)).toBe('0.7 秒')
  expect(advance(view, 60)).toBe('0.7 秒')
  expect(advance(view, 40)).toBe('0.8 秒')
  expect(advance(view, 100)).toBe('0.9 秒')
})

it('1 位小数与整秒同样逐 100ms 走', () => {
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

it('运行中切换小数精度立即按新精度渲染并保持 100ms 步长', () => {
  const view = render(<Stopwatch />)
  expect(advance(view, 100)).toBe('0.8 秒')

  act(() => { useAppearanceStore.setState({ durationPrecision: 0 }) })
  expect(reading(view)).toBe('1 秒')
  expect(advance(view, 20)).toBe('1 秒')
  expect(advance(view, 100)).toBe('1 秒')
  expect(advance(view, 600)).toBe('1 秒')
  expect(advance(view, 80)).toBe('2 秒')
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
  expect(reading(view)).toBe('0.7 秒')
  expect(advance(view, 200)).toBe('0.7 秒')

  view.rerender(<Stopwatch active />)
  expect(reading(view)).toBe('0.9 秒')
  expect(advance(view, 100)).toBe('1.0 秒')
})
