/** 用量行的子会话列（子会话座）：结算次数单列一行「子智能体 N 次」；没有子会话用量时不出这一段。 */
import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { UsageLine } from '@/features/home/MessageRow'
import type { MessageUsage } from '@/env.d'

const usage: MessageUsage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 }

it('有子会话用量：多一段「子智能体 N 次」，父自己的 token 照常显示', () => {
  const view = render(<UsageLine usage={{ ...usage, subagents: { input: 40, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 60, calls: 2 } }} />)
  expect(screen.getByText(/子智能体 2 次/)).toBeInTheDocument()
  view.unmount()
  render(<UsageLine usage={usage} />)
  expect(screen.queryByText(/子智能体/)).toBeNull()
})
