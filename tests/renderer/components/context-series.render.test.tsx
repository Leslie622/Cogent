/** 走势分段悬停：显示该次请求的 token 浮卡，token 统一 K/M。 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ContextSeries } from '@/components/context/ContextSeries'

const series = [
  { id: 'a', t: 0, tokens: 3000, window: 1_000_000 },
  { id: 'b', t: 1, tokens: 6200, window: 1_000_000 },
  { id: 'c', t: 2, tokens: 12_400, window: 1_000_000 }
]

describe('ContextSeries', () => {
  it('悬停一段显示请求 token 浮卡', () => {
    const { container } = render(
      <ContextSeries series={series} window={1_000_000} threshold={0.9} at={null} onSelect={() => {}} />
    )
    const segment = container.querySelector('rect[role="button"]')
    expect(segment).not.toBeNull()
    fireEvent.pointerEnter(segment!)
    expect(screen.getByText('第 1 次请求 · 3K / 1M token')).toBeVisible()
  })
})
