/** 地图/方格的 magpie 悬停：同类保留、其余淡出，浮卡显示条目。 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ContextMap } from '@/components/context/ContextMap'
import type { ContextPart } from '@/env.d'

const parts: ContextPart[] = [
  {
    kind: 'memory',
    tokens: 14600,
    items: [
      { name: '系统提醒', tokens: 12900 },
      { name: 'AGENTS.md', tokens: 1700 }
    ]
  },
  {
    kind: 'results',
    tokens: 100000,
    items: [
      { name: 'Bash', tokens: 78000, n: 147, tag: 'result' },
      { name: 'Edit', tokens: 22000, n: 192, tag: 'result' }
    ]
  }
]

const free = 885_400

describe('ContextMap', () => {
  it('地图悬停保留同类、淡出其余，并显示条目浮卡', () => {
    render(<ContextMap parts={parts} free={free} look="map" highlight={null} onOpen={() => {}} />)
    const bash = screen.getByRole('button', { name: /Bash/ })
    fireEvent.pointerEnter(bash)
    expect(screen.getByText('工具结果 · 78K token · 68%')).toBeVisible()
    expect(bash.style.opacity).toBe('1')
    expect(screen.getByRole('button', { name: /Edit/ }).style.opacity).toBe('0.32')
  })

  it('方格悬停只高亮同一条目，浮卡列出同类条目', () => {
    render(<ContextMap parts={parts} free={free} look="grid" highlight={null} onOpen={() => {}} />)
    const memory = screen.getAllByRole('button', { name: /^记忆：系统提醒/ })
    fireEvent.pointerEnter(memory[0])
    expect(screen.getByText('系统提醒')).toBeVisible()
    expect(screen.getByText('AGENTS.md')).toBeVisible()
    expect(memory[0].style.transform).toBe('scale(1.12)')
    expect(screen.getAllByRole('button', { name: /^记忆：AGENTS\.md/ })[0].style.opacity).toBe('0.16')
  })
})
