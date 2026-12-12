/**
 * 加载与工作状态 spinner 的减少动画规则：系统「减少动画」只压过渡与位移动效，不停转 spinner。
 * Windows 关闭动画效果（虚拟机、远程桌面常见）时 Chromium 报告 prefers-reduced-motion，
 * 而引擎就绪与工作回合可能持续十几秒到几分钟，静止的 spinner 会被当成卡死。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { StartupOverlay } from '@/components/StartupOverlay'
import { SettingsLoading } from '@/features/settings/SettingsParts'

const indexHtml = readFileSync(resolve('src/renderer/index.html'), 'utf8')
const scrollCss = readFileSync(resolve('src/renderer/src/styles/scroll.css'), 'utf8')
const reducedBlocks = (css: string): string[] => css.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\s*\}/g) ?? []

describe('加载与工作状态 spinner 不随系统「减少动画」停转', () => {
  it('index.html 静态壳：spinner 常转，减少动画只让淡出即时完成', () => {
    expect(indexHtml).toMatch(/#startup-shell \.cogent-startup-spinner \{[\s\S]*?animation: cogent-startup-spin 1s linear infinite/)
    const reduced = indexHtml.slice(indexHtml.indexOf('@media (prefers-reduced-motion: reduce)'), indexHtml.indexOf('</style>'))
    expect(reduced).toMatch(/#startup-shell \{\s*transition: none;/)
    expect(reduced).not.toContain('cogent-startup-spinner')
  })

  it('StartupOverlay 的 React 降级遮罩保留旋转，不带 motion-reduce 覆盖', () => {
    const { container } = render(<StartupOverlay loading><div>页面</div></StartupOverlay>)
    const spinner = container.querySelector('[data-slot="startup-overlay"] [data-slot="spinner"]')!
    const wrapper = spinner.parentElement!
    expect(wrapper).toHaveClass('animate-spin')
    expect(wrapper.className.split(/\s+/).filter((name) => name.startsWith('motion-reduce:'))).toEqual([])
  })

  it('工作中的三叶 spinner 没有 motion-reduce:animate-none 之类的停转覆盖', () => {
    expect(scrollCss).toMatch(/\.working-spinner \{[\s\S]*?animation:\s*working-blade-rotate 4s infinite linear,/)
    for (const block of reducedBlocks(scrollCss)) expect(block).not.toContain('working-spinner')
  })

  it('设置页首载占位的 spinner 同样保留旋转', () => {
    const { container } = render(<SettingsLoading />)
    const icon = container.querySelector('[aria-hidden="true"]')!
    expect(icon).toHaveClass('animate-spin')
    // svg 的 className 是 SVGAnimatedString，按特性读取
    expect((icon.getAttribute('class') ?? '').split(/\s+/).filter((name) => name.startsWith('motion-reduce:'))).toEqual([])
  })
})
