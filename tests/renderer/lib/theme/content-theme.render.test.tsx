/** 多处主题使用者共享附加 CSS；更新、卸载和 StrictMode 不撤销其他内容的样式。 */
import { StrictMode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useContentTheme } from '@/lib/theme/content-theme'
import { useAppearanceStore } from '@/stores/appearance'
import { DEFAULT_THEME_ID, useThemeStore } from '@/stores/theme'
import type { ThemeFile } from '@/lib/theme/theme-file'

const follow = { latin: 'theme', cjk: 'theme' } as const
const theme: ThemeFile = {
  version: 1, id: 'shared-content-theme', name: '共享内容主题',
  tokens: { 'root.size': '15px', 'root.fontCjk': 'HarmonyOS Sans SC', 'codeBlock.size': '16px' },
  dark: { 'root.size': '17px', 'root.fontCjk': 'SimSun' },
  extraCss: 'p { color: red }',
}

function Content({ name }: { name: string }) {
  const props = useContentTheme()
  return <div data-testid={name} data-content-theme {...props} />
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  useAppearanceStore.setState({ colorMode: 'light', contentFont: follow, codeFont: follow, codeFontSize: null })
  useThemeStore.setState({ themes: [theme], activeThemeId: theme.id })
})

afterEach(() => {
  cleanup()
  useThemeStore.setState({ themes: [], activeThemeId: DEFAULT_THEME_ID })
  useAppearanceStore.setState({ colorMode: 'system', contentFont: follow, codeFont: follow, codeFontSize: null })
  vi.unstubAllGlobals()
})

it('聊天和预览同步响应明暗、用户覆盖及恢复跟随', async () => {
  render(<><Content name="chat" /><Content name="preview" /></>)
  const chat = screen.getByTestId('chat'), preview = screen.getByTestId('preview')
  expect(preview.style.cssText).toBe(chat.style.cssText)
  expect(preview.style.getPropertyValue('--t-root-font')).toContain('HarmonyOS Sans SC')
  expect(preview.style.getPropertyValue('--t-root-size')).toBe('15px')
  act(() => {
    useAppearanceStore.setState({ colorMode: 'dark', contentFont: { latin: 'local:Arial', cjk: 'theme' }, codeFont: { latin: 'local:Consolas', cjk: 'theme' }, codeFontSize: 20 })
  })
  expect(preview.style.cssText).toBe(chat.style.cssText)
  expect(preview.style.getPropertyValue('--t-root-size')).toBe('17px')
  expect(preview.style.getPropertyValue('--cogent-user-root-font')).toContain('SimSun')
  expect(preview.style.getPropertyValue('--cogent-user-code-size')).toBe('20px')
  expect(preview).toHaveAttribute('data-content-font')
  expect(preview).toHaveAttribute('data-code-font')
  expect(preview).toHaveAttribute('data-code-size')
  await act(() => useAppearanceStore.setState({ contentFont: follow, codeFont: follow, codeFontSize: null }))
  expect(preview).not.toHaveAttribute('data-content-font')
  expect(preview).not.toHaveAttribute('data-code-font')
  expect(preview).not.toHaveAttribute('data-code-size')
  expect(preview.style.getPropertyValue('--t-code-size')).toBe('')
})

it('同主题的附加 CSS 只有一份，同 id 更新后保留到最后一个使用者卸载', async () => {
  const chat = render(<StrictMode><Content name="chat" /></StrictMode>)
  const preview = render(<Content name="preview" />)
  const styles = () => document.head.querySelectorAll<HTMLStyleElement>('style[data-content-theme]')
  expect(styles()).toHaveLength(1)
  expect(styles()[0].textContent).toContain('@scope (.md-body)')
  await act(() => useThemeStore.setState({ themes: [{ ...theme, extraCss: 'p { color: blue }' }] }))
  expect(styles()).toHaveLength(1)
  expect(styles()[0].textContent).toContain('color: blue')
  chat.unmount()
  expect(styles()).toHaveLength(1)
  preview.unmount()
  expect(styles()).toHaveLength(0)
})
