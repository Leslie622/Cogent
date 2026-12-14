/** 设置弹窗回归：模态呈现左栏与当前分区、窄窗隐藏左栏、关闭钮与 Escape 回调，嵌套弹窗的 Escape 只关最上层。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsDialog } from '@/features/settings/SettingsDialog'
import { useSettingsStore } from '@/stores/settings'

let narrow = false
const bridge = window.cogent

beforeEach(() => {
  narrow = false
  // 常规页的会话名称控件首挂载只读 Host；其余分区控件按需走壳契约，这里给最小桥接
  window.cogent = {
    ...bridge,
    platform: 'win32',
    backdropSupported: false,
    engineRequest: vi.fn().mockResolvedValue({ enabled: true, servers: [], errors: [] }),
    onEngineEvent: vi.fn(() => () => {}),
    getSystemNotifyStatus: vi.fn().mockResolvedValue({ enabled: true }),
    getStorageUsage: vi.fn().mockResolvedValue({ root: 'C:\\Users\\test\\.cogent', totalBytes: 0, entries: [] }),
  } as typeof window.cogent
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
    matches: query === '(max-width: 879px)' && narrow,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })))
  useSettingsStore.setState({
    section: 'general',
    query: '',
    viewMode: 'detail',
    locateRequest: null,
    navToken: 0,
    navReason: 'init',
  })
})

afterEach(() => {
  window.cogent = bridge
  cleanup()
  vi.unstubAllGlobals()
})

/** 受控宿主：onClose 收起弹窗，与外壳切回 home 的接线一致 */
function Harness() {
  const [open, setOpen] = useState(true)
  return <SettingsDialog open={open} onClose={() => setOpen(false)} />
}

const pressEscape = (el: HTMLElement) => {
  act(() => { fireEvent.keyDown(el, { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }) })
}

it.each(['embedded', 'detached', 'standalone'] as const)('设置遮罩只在宿主窗口使用轻量绘制，当前为 %s', async mode => {
  window.cogent.host = {
    getPresentation: () => ({ mode, migrating: false }),
    onPresentationChanged: () => () => {},
    detach: vi.fn(), attach: vi.fn(), has: vi.fn(), invoke: vi.fn(),
  }
  render(<Harness />)
  const dialog = screen.getByRole('dialog', { name: '设置' })
  expect(dialog.hasAttribute('data-hosted-settings')).toBe(mode !== 'standalone')
  pressEscape(dialog)
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  expect(document.querySelector('[data-hosted-settings]')).toBeNull()
})

it('打开时以模态弹窗呈现左栏导航与当前分区，点关闭钮后收起', async () => {
  render(<Harness />)
  const dialog = screen.getByRole('dialog', { name: '设置' })
  expect(within(dialog).getByText('基础设置')).toBeInTheDocument()
  expect(within(dialog).getByText('数据统计')).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: '常规' })).toHaveAttribute('aria-current', 'true')
  expect(within(dialog).getByRole('button', { name: '外观' })).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: '归档' })).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: '使用统计' })).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: '存储' })).toBeInTheDocument()
  expect(within(dialog).queryByRole('button', { name: '用量' })).not.toBeInTheDocument()
  expect(within(dialog).getByRole('heading', { name: '常规', level: 2 })).toBeInTheDocument()

  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})

it('窗口不足 880px 时不显示左栏，内容顶部提供同源搜索框', () => {
  narrow = true
  render(<Harness />)
  const dialog = screen.getByRole('dialog', { name: '设置' })
  expect(within(dialog).queryByText('基础设置')).not.toBeInTheDocument()
  expect(within(dialog).queryByRole('button', { name: '外观' })).not.toBeInTheDocument()
  expect(within(dialog).getByRole('textbox', { name: '搜索设置' })).toBeInTheDocument()
  expect(within(dialog).getByRole('heading', { name: '常规', level: 2 })).toBeInTheDocument()
})

it('弹窗内打开字体弹窗时 Escape 只关字体弹窗，再按 Escape 才关闭设置', async () => {
  useSettingsStore.setState({ section: 'appearance' })
  vi.stubGlobal('queryLocalFonts', vi.fn().mockResolvedValue([{ family: 'Segoe UI', style: 'Regular' }]))
  render(<Harness />)
  const settings = screen.getByRole('dialog', { name: '设置' })
  fireEvent.click(screen.getByRole('button', { name: '设置内容字体' }))
  const picker = await screen.findByRole('dialog', { name: '内容字体' })
  // 嵌套模态打开期间外层被 aria-hidden：仍挂在 DOM，只是不进可访问树
  expect(settings).toHaveAttribute('aria-hidden', 'true')

  pressEscape(within(picker).getByRole('combobox', { name: '搜索英文字体' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '内容字体' })).not.toBeInTheDocument())
  // 字体弹窗关闭后设置弹窗回到可访问树，内容未被卸载
  expect(settings).not.toHaveAttribute('aria-hidden')
  expect(within(settings).getByRole('heading', { name: '外观', level: 2 })).toBeInTheDocument()

  pressEscape(settings)
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})
