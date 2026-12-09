/** 趋势图联动：排名行悬停传入 highlight 时，只亮对应系列；桶浮卡挂 body 避免被滚动容器裁切。 */
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { TrendChart } from '@/components/charts/TrendChart'

const series = [
  { key: 'a', label: 'A', color: '#111111', values: [1, 2] },
  { key: 'b', label: 'B', color: '#222222', values: [2, 1] }
]

it('柱状图高亮一个系列，其余淡出', () => {
  const { container } = render(<TrendChart labels={[1, 2]} series={series} mode="bar" format={String} labelFormat={String} highlight="a" />)
  const active = container.querySelectorAll('rect[fill="#111111"]')
  const dimmed = container.querySelectorAll('rect[fill="#222222"]')
  expect(active).toHaveLength(2)
  expect(dimmed).toHaveLength(2)
  expect(active[0]).toHaveAttribute('opacity', '1')
  expect(dimmed[0]).toHaveAttribute('opacity', '0.18')
})

it('折线图同样按系列淡出，未知 key 不误伤', () => {
  const { container, rerender } = render(<TrendChart labels={[1, 2]} series={series} mode="line" format={String} labelFormat={String} highlight="a" />)
  expect(container.querySelectorAll('g[opacity="0.18"]')).toHaveLength(1)
  rerender(<TrendChart labels={[1, 2]} series={series} mode="line" format={String} labelFormat={String} highlight="missing" />)
  expect(container.querySelectorAll('g[opacity="0.18"]')).toHaveLength(0)
})

it('悬停桶出浮卡并挂到 body，移出后收起', () => {
  const { container } = render(<TrendChart labels={[1, 2]} series={series} mode="bar" format={String} labelFormat={String} />)
  const bands = container.querySelectorAll('svg rect[fill="transparent"]')
  expect(bands).toHaveLength(2)

  fireEvent.mouseEnter(bands[1])
  const total = screen.getByText('合计')
  // 浮卡若留在图表容器里，会被 overflow-x-auto 连同滚动容器裁切。
  expect(container.contains(total)).toBe(false)
  expect(document.body.contains(total)).toBe(true)

  fireEvent.mouseLeave(bands[1])
  expect(screen.queryByText('合计')).toBeNull()
})
