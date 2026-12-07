/** 头部菜单接线：文件/编辑已删，视图放窗口级入口，帮助放关于；收起侧栏后同一组项平铺进应用菜单。 */
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppHeader } from '@/features/shell/AppHeader'

const previousCogent = window.cogent
const tabsHeaderRef = { current: null }

function renderHeader(collapsed = false) {
  return render(
    <AppHeader view="home" sidebarCollapsed={collapsed} onToggleSidebar={() => {}} tabsHeaderRef={tabsHeaderRef} />,
  )
}

beforeEach(() => {
  window.cogent = {
    onWindowState: () => () => {},
    openConsole: vi.fn(),
    openEmbedded: vi.fn(),
  } as unknown as typeof window.cogent
})

afterEach(() => {
  window.cogent = previousCogent
})

describe('应用头部菜单', () => {
  it('只保留视图与帮助', () => {
    renderHeader()
    expect(screen.getByRole('button', { name: '视图' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '帮助' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '文件' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument()
  })

  it('视图菜单打开运行时控制台', () => {
    renderHeader()
    fireEvent.click(screen.getByRole('button', { name: '视图' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '运行时控制台' }))
    expect(window.cogent.openConsole).toHaveBeenCalledOnce()
  })

  it('开发态视图菜单打开内嵌页面', () => {
    renderHeader()
    fireEvent.click(screen.getByRole('button', { name: '视图' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '内嵌页面' }))
    expect(window.cogent.openEmbedded).toHaveBeenCalledOnce()
  })

  it('帮助菜单放关于', () => {
    renderHeader()
    fireEvent.click(screen.getByRole('button', { name: '帮助' }))
    expect(screen.getByRole('menuitem', { name: '关于' })).toBeInTheDocument()
  })

  it('收起侧栏后应用菜单平铺同一组项', () => {
    renderHeader(true)
    fireEvent.click(screen.getByRole('button', { name: '应用菜单' }))
    expect(screen.getByRole('menuitem', { name: '运行时控制台' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '内嵌页面' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '关于' })).toBeInTheDocument()
  })
})
