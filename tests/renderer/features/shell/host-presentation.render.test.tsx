/** 同一显示树跨呈现模式切换，内嵌页不能操作 IM3 原生容器。 */
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppHeader } from '@/features/shell/AppHeader'
import { CloseAskDialog } from '@/features/shell/CloseAskDialog'
import { GeneralSection } from '@/features/settings/GeneralSection'
import { usePresentation } from '@/hooks/use-presentation'
import type { PresentationState } from '@shared/presentation'

const previous = window.cogent
let state: PresentationState
let listeners: Set<(state: PresentationState) => void>
beforeEach(() => {
  state = { mode: 'embedded', migrating: false }
  listeners = new Set()
  window.cogent = {
    ...previous,
    onWindowState: () => () => {},
    onAskClose: vi.fn(() => () => {}),
    engineRequest: vi.fn().mockResolvedValue({ enabled: true }),
    minimizeWindow: vi.fn(), toggleMaximizeWindow: vi.fn(), closeWindow: vi.fn(),
    host: {
      getPresentation: () => ({ ...state }),
      onPresentationChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      detach: vi.fn().mockResolvedValue({ mode: 'detached', migrating: false }),
      attach: vi.fn().mockResolvedValue({ mode: 'embedded', migrating: false }),
    }
  } as typeof window.cogent
})
afterEach(() => { window.cogent = previous })
function update(next: PresentationState) { act(() => { state = next; for (const listener of listeners) listener(state) }) }
it('内嵌头部提供弹出按钮，移窗期间禁用，独立窗和独立版不显示', () => {
  render(<AppHeader view="home" sidebarCollapsed onToggleSidebar={() => {}} tabsHeaderRef={{ current: null }} />)
  const detach = screen.getByRole('button', { name: '弹出到独立窗口' })
  fireEvent.click(detach)
  expect(window.cogent.host!.detach).toHaveBeenCalledOnce()
  update({ mode: 'embedded', migrating: true })
  expect(detach).toBeDisabled()
  update({ mode: 'detached', migrating: false })
  expect(detach).not.toBeInTheDocument()
  update({ mode: 'standalone', migrating: false })
  expect(screen.queryByRole('button', { name: '弹出到独立窗口' })).not.toBeInTheDocument()
})
it('内嵌首帧无原生窗控或drag，移窗不重建业务标题和标签宿主', () => {
  const { container } = render(<AppHeader view="home" sidebarCollapsed={false} onToggleSidebar={() => {}} tabsHeaderRef={{ current: null }} />)
  const header = container.querySelector('header')!
  const tabs = container.querySelector('[data-app-header-tabs]')
  expect(header).toHaveAttribute('data-presentation', 'embedded')
  expect(header.style.getPropertyValue('-webkit-app-region')).not.toBe('drag')
  expect(screen.queryByRole('button', { name: '最小化' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '关闭' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '视图' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '弹出到独立窗口' }))
  expect(window.cogent.host!.detach).toHaveBeenCalledOnce()
  update({ mode: 'detached', migrating: false })
  expect(container.querySelector('[data-app-header-tabs]')).toBe(tabs)
  expect(screen.getByRole('button', { name: '最小化' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
})
it('宿主呈现不订阅独立版关窗询问，也不显示会误导用户的宿主设置', () => {
  render(<><CloseAskDialog /><GeneralSection /></>)
  expect(window.cogent.onAskClose).not.toHaveBeenCalled()
  expect(screen.queryByRole('combobox', { name: '关闭窗口时' })).not.toBeInTheDocument()
  expect(screen.queryByRole('switch', { name: 'Chrome 硬件加速' })).not.toBeInTheDocument()
  update({ mode: 'detached', migrating: false })
  expect(window.cogent.onAskClose).not.toHaveBeenCalled()
})
it('迁移菜单在进行中禁用，失败恢复后的最终状态允许再次弹出及收回', () => {
  render(<AppHeader view="home" sidebarCollapsed={false} onToggleSidebar={() => {}} tabsHeaderRef={{ current: null }} />)
  update({ mode: 'embedded', migrating: true })
  fireEvent.click(screen.getByRole('button', { name: '视图' }))
  const disabled = screen.getByRole('menuitem', { name: '弹出到独立窗口' })
  expect(disabled).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(disabled)
  expect(window.cogent.host!.detach).not.toHaveBeenCalled()
  update({ mode: 'embedded', migrating: false })
  fireEvent.click(screen.getByRole('menuitem', { name: '弹出到独立窗口' }))
  expect(window.cogent.host!.detach).toHaveBeenCalledOnce()
  update({ mode: 'detached', migrating: false })
  fireEvent.click(screen.getByRole('button', { name: '视图' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '收回 IM3' }))
  expect(window.cogent.host!.attach).toHaveBeenCalledOnce()
})
it('preload 未暴露 window.cogent 时安全降级为 standalone', () => {
  Reflect.deleteProperty(window, 'cogent')
  const { result } = renderHook(() => usePresentation())
  expect(result.current).toEqual({ mode: 'standalone', migrating: false })
})
