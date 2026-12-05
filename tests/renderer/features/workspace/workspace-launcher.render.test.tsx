import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkspaceLauncher } from '@/features/workspace/WorkspaceLauncher'
import { useWorkspaceStore } from '@/stores/workspace'

/** 条目在窄面板下不换行：标题/说明单行截断，“打开”不被挤到下一行（曾因 Item 默认 flex-wrap 竖排折字） */
function expectSingleLineItems(container: HTMLElement) {
  for (const item of container.querySelectorAll('[role="listitem"]')) {
    expect(item).toHaveClass('flex-nowrap')
    const actions = item.querySelector('[data-slot="item-actions"]')!
    expect(actions).toHaveClass('shrink-0')
    expect(item.querySelector('[data-slot="item-title"]')).toHaveClass('truncate')
    expect(item.querySelector('[data-slot="item-description"]')).toHaveClass('truncate')
  }
}


beforeEach(() => {
  useWorkspaceStore.getState().reset()
  useWorkspaceStore.getState().setScope('s')
  useWorkspaceStore.getState().newTab()
})
afterEach(() => useWorkspaceStore.getState().reset())

describe('新标签页入口', () => {
  it('只列出已接入能力，文件打开沿用新标签替换语义', () => {
    const view = render(<WorkspaceLauncher />)
    expect(screen.getByRole('heading', { name: '新标签页' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expectSingleLineItems(view.container)
    fireEvent.click(screen.getByRole('button', { name: '打开文件导航' }))
    const scope = useWorkspaceStore.getState().scopes.s
    expect(scope.tabs).toHaveLength(1)
    expect(scope.tabs[0].kind).toBe('files')
    expect(scope.activeId).toBe(scope.tabs[0].id)
  })

  it('浏览器入口打开普通网页，不展示临时浏览和关闭历史', () => {
    const workspace = useWorkspaceStore.getState()
    const recent = workspace.openBrowser('https://closed.test')
    workspace.remove(recent)
    workspace.newTab()
    render(<WorkspaceLauncher />)
    expect(screen.queryByText('最近关闭')).toBeNull()
    expect(screen.queryByRole('button', { name: '新建临时浏览标签页' })).toBeNull()
    expect(screen.queryByText('https://closed.test')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '打开内置浏览器' }))
    const [normal] = useWorkspaceStore.getState().scopes.s.tabs
    expect(normal).toMatchObject({ kind: 'browser', url: '' })
    expect(normal).not.toHaveProperty('privateGroupId')
    expect(useWorkspaceStore.getState().recent).toHaveLength(1)
  })

  /** 入口左侧与设置页同源：40px 彩色能力图标自带圆角浅底，不再套 ItemMedia 灰色图标块 */
  it('两个入口渲染彩色能力图标，不包灰色图标块', () => {
    const view = render(<WorkspaceLauncher />)
    const [files, browser] = view.container.querySelectorAll('[role="listitem"]')
    expect(files.querySelector('[data-capability-icon="files"]')).not.toBeNull()
    expect(browser.querySelector('[data-capability-icon="browser"]')).not.toBeNull()
    expect(view.container.querySelector('[data-slot="item-media"]')).toBeNull()
  })
})
