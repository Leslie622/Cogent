/** 设置「键盘快捷键」分区：录制改键、冲突拦截、覆盖落盘与恢复默认。 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ShortcutsSection } from '@/features/settings/ShortcutsSection'
import { useEngineStore } from '@/stores/engine'

const saveSettings = vi.fn<(patch: Record<string, unknown>) => Promise<{ ok: true }>>()
const bridge = window.cogent

beforeEach(() => {
  saveSettings.mockReset().mockResolvedValue({ ok: true })
  window.cogent = { ...bridge, saveSettings }
  act(() => {
    useEngineStore.setState({ sendShortcut: 'enter', shortcutOverrides: {} })
  })
})

afterEach(() => {
  cleanup()
  window.cogent = bridge
  act(() => {
    useEngineStore.setState({ sendShortcut: 'enter', shortcutOverrides: {} })
  })
})

it('快捷键分区按作用域列出登记表条目与键帽', () => {
  render(<ShortcutsSection />)
  expect(screen.getByRole('heading', { name: '键盘快捷键' })).toBeVisible()
  for (const group of ['全局', '对话输入', '工作区', '内置浏览器', '文件预览']) {
    expect(screen.getByRole('heading', { name: group })).toBeVisible()
  }
  const searchRow = screen.getByText('搜索会话').parentElement!.parentElement!
  expect(within(searchRow).getByText('Ctrl')).toBeVisible()
  expect(within(searchRow).getByText('K')).toBeVisible()
  expect(screen.getByText('新建标签页')).toBeVisible()
  expect(screen.getByText('聚焦地址栏')).toBeVisible()
  expect(screen.getByText('发送行内评论')).toBeVisible()
})

it('发送消息行随「发送快捷键」设置档更新键帽', () => {
  act(() => {
    useEngineStore.setState({ sendShortcut: 'ctrl+enter' })
  })
  render(<ShortcutsSection />)
  const sendRow = screen.getByText('发送消息').parentElement!.parentElement!
  expect(within(sendRow).getByText('Ctrl')).toBeVisible()
  expect(within(sendRow).getByText('Enter')).toBeVisible()
})

it('点击键帽录制新组合，保存到覆盖并落盘', () => {
  render(<ShortcutsSection />)
  fireEvent.click(screen.getByRole('button', { name: '修改 搜索会话 快捷键' }))
  expect(screen.getByRole('button', { name: '正在录制 搜索会话 快捷键' })).toBeVisible()
  fireEvent.keyDown(window, { key: 'j', ctrlKey: true })
  expect(saveSettings).toHaveBeenCalledWith({ shortcuts: { 'search.open': ['primary', 'j'] } })
  expect(useEngineStore.getState().shortcutOverrides).toEqual({ 'search.open': ['primary', 'j'] })
  const searchRow = screen.getByText('搜索会话').parentElement!.parentElement!
  expect(within(searchRow).getByText('J')).toBeVisible()
  expect(screen.getByRole('button', { name: '恢复 搜索会话 默认快捷键' })).toBeVisible()
})

it('同作用域冲突组合被拦截并提示', () => {
  render(<ShortcutsSection />)
  fireEvent.click(screen.getByRole('button', { name: '修改 新建标签页 快捷键' }))
  fireEvent.keyDown(window, { key: 'w', ctrlKey: true })
  expect(screen.getByRole('alert')).toHaveTextContent('与「关闭当前标签页」冲突')
  expect(saveSettings).not.toHaveBeenCalled()
  expect(useEngineStore.getState().shortcutOverrides).toEqual({})
})

it('录制中 Esc 取消，Backspace 恢复默认；页面按钮可单项与全部恢复', () => {
  render(<ShortcutsSection />)
  fireEvent.click(screen.getByRole('button', { name: '修改 搜索会话 快捷键' }))
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(screen.getByRole('button', { name: '修改 搜索会话 快捷键' })).toBeVisible()
  expect(saveSettings).not.toHaveBeenCalled()

  act(() => {
    useEngineStore.getState().setShortcutOverride('search.open', ['primary', 'j'])
  })
  saveSettings.mockClear()
  fireEvent.click(screen.getByRole('button', { name: '恢复 搜索会话 默认快捷键' }))
  expect(saveSettings).toHaveBeenCalledWith({ shortcuts: {} })

  act(() => {
    useEngineStore.getState().setShortcutOverride('search.open', ['primary', 'j'])
  })
  saveSettings.mockClear()
  fireEvent.click(screen.getByRole('button', { name: '恢复全部默认' }))
  expect(saveSettings).toHaveBeenCalledWith({ shortcuts: {} })
  expect(useEngineStore.getState().shortcutOverrides).toEqual({})

  fireEvent.click(screen.getByRole('button', { name: '修改 搜索会话 快捷键' }))
  fireEvent.keyDown(window, { key: 'Backspace' })
  expect(useEngineStore.getState().shortcutOverrides).toEqual({})
})
