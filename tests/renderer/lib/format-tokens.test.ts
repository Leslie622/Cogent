import { describe, expect, it } from 'vitest'
import { formatTokens } from '@/lib/format-tokens'

describe('formatTokens', () => {
  it('千以下原样，千/百万用 K/M', () => {
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1000)).toBe('1K')
    expect(formatTokens(1500)).toBe('1.5K')
    expect(formatTokens(1_000_000)).toBe('1M')
  })
})
