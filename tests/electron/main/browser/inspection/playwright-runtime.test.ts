/** 验证通用 Playwright 1.59.1 运行时选择器适配、构建资产读取与跨世界解耦。 */
import { describe, expect, it } from 'vitest'
import { loadBundledPlaywrightSource, PLAYWRIGHT_WORLD_NAME, toPlaywrightSelector } from '../../../../../src/electron/main/browser/inspection/playwright-runtime'

describe('Playwright 1.59.1 通用注入运行时', () => {
  it('使用独立隔离世界名称（与 P3 拾取世界分离）', () => {
    expect(PLAYWRIGHT_WORLD_NAME).toBe('cogent-playwright-locator')
    expect(PLAYWRIGHT_WORLD_NAME).not.toBe('cogent-browser-reference')
  })

  it('统一选择器语法适配为 Playwright 1.59.1 internal 选择器', () => {
    expect(toPlaywrightSelector('label=Email Address')).toBe('internal:label="Email Address"')
    expect(toPlaywrightSelector('testid=signup-btn')).toBe('internal:testid=[data-testid="signup-btn"]')
    expect(toPlaywrightSelector('text=提交')).toBe('internal:text="提交"')
    expect(toPlaywrightSelector('role=button[name="Submit"i]')).toBe('internal:role=button[name="Submit"i]')
    expect(toPlaywrightSelector('css=#login > button')).toBe('css=#login > button')
    expect(toPlaywrightSelector('aria-ref=e12')).toBe('aria-ref=e12')
    expect(() => toPlaywrightSelector('   ')).toThrow()
  })

  it('可读取构建期输出的 assets/pw-injected.js 且包含关键内核符号', () => {
    const source = loadBundledPlaywrightSource()
    expect(source.length).toBeGreaterThan(100_000)
    expect(source).toContain('incrementalAriaSnapshot')
    expect(source).toContain('expectHitTarget')
  })
})
