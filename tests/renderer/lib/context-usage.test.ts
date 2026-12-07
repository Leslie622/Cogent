import { describe, expect, it } from 'vitest'
import { contextUsageBand } from '@/lib/context-usage'

describe('contextUsageBand', () => {
  it('渐满起点 = 触发线 − 0.15，达到触发线为将满', () => {
    expect(contextUsageBand(0.5, 0.9)).toBe('normal')
    expect(contextUsageBand(0.74, 0.9)).toBe('normal')
    expect(contextUsageBand(0.75, 0.9)).toBe('warning')
    expect(contextUsageBand(0.89, 0.9)).toBe('warning')
    expect(contextUsageBand(0.9, 0.9)).toBe('critical')
    expect(contextUsageBand(1, 0.9)).toBe('critical')
  })

  it('阈值随模型窗口变化时按各自触发线分带', () => {
    expect(contextUsageBand(0.88, 0.87)).toBe('critical')
    expect(contextUsageBand(0.75, 0.87)).toBe('warning')
    expect(contextUsageBand(0.71, 0.87)).toBe('normal')
  })
})
