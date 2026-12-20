/** 核对样式比较、标签脱敏与同站判定（属于 Main 浏览器控制层）。 */
import { describe, expect, it } from 'vitest'
import { compareStyle, safeLabel } from '../../../../../src/electron/main/browser/control/observe'
import { sameSite } from '../../../../../src/electron/main/browser/control/navigation'

describe('浏览器控制观察与导航边界', () => {
  it('样式比较、脱敏标签与同站判断拦截常见泄露与越站形式', () => {
    expect(compareStyle('rgb(37, 99, 235)', '#2563EB')).toBe(true)
    expect(compareStyle('rgb(26, 175, 71)', '#2563eb')).toBe(false)
    expect(safeLabel('password: secret123')).not.toContain('secret123')
    expect(safeLabel('Bearer abcdef12345')).not.toContain('abcdef12345')
    expect(safeLabel('https://example.test/a?token=xyz')).not.toContain('xyz')
    expect(safeLabel('C:\\Users\\alice\\key.pem')).not.toContain('alice')
    expect(sameSite('http://127.0.0.1:8080/a', 'http://127.0.0.1:8080/b')).toBe(true)
    expect(sameSite('http://127.0.0.1:8080/a', 'http://localhost:8080/a')).toBe(false)
    expect(sameSite('http://127.0.0.1:8080/a', 'http://user@127.0.0.1:8080/a')).toBe(false)
  })
})
