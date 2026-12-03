/** 呈现失败只替换所属区域，恢复动作不触发业务；首帧静态遮罩也须给错误出口让位。 */
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RenderErrorBoundary, RootErrorBoundary } from '@/components/RenderErrorBoundary'
import { DialogErrorBoundary } from '@/components/DialogErrorBoundary'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

function Content({ fail }: { fail: boolean }) {
  if (fail) throw new Error('测试呈现失败')
  return <p>区域内容</p>
}
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { document.getElementById('startup-shell')?.remove(); vi.restoreAllMocks() })

it('局部失败不卸载相邻输入，重试当前显示树可恢复，持续错误仍有出口', () => {
  let fail = true
  function Subject() { return <Content fail={fail} /> }
  const content = <><textarea aria-label="对话草稿" defaultValue="保留输入" /><RenderErrorBoundary label="查看器"><Subject /></RenderErrorBoundary></>
  render(content)
  const draft = screen.getByRole('textbox')
  expect(screen.getByRole('alert')).toHaveTextContent('查看器暂时无法显示')
  fireEvent.click(screen.getByRole('button', { name: '重试显示' }))
  expect(screen.getByRole('alert')).toBeInTheDocument()
  fail = false
  fireEvent.click(screen.getByRole('button', { name: '重试显示' }))
  expect(screen.getByText('区域内容')).toBeInTheDocument()
  expect(screen.getByRole('textbox')).toBe(draft)
  expect(draft).toHaveValue('保留输入')
})

it('换来源自动恢复，同来源的其他属性变化不会重复重试损坏输入', () => {
  const view = render(<RenderErrorBoundary label="对话" resetKey="one"><Content fail /></RenderErrorBoundary>)
  view.rerender(<RenderErrorBoundary label="对话" resetKey="one"><Content fail={false} /></RenderErrorBoundary>)
  expect(screen.getByRole('alert')).toBeInTheDocument()
  view.rerender(<RenderErrorBoundary label="对话" resetKey="two"><Content fail={false} /></RenderErrorBoundary>)
  expect(screen.getByText('区域内容')).toBeInTheDocument()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('根渲染失败撤去树外 startup-shell，让恢复出口可见', () => {
  const shell = document.createElement('div')
  shell.id = 'startup-shell'
  document.body.append(shell)
  render(<RootErrorBoundary><Content fail /></RootErrorBoundary>)
  expect(document.getElementById('startup-shell')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('应用界面暂时无法显示')
})

it('弹窗整体装配失败仍可关闭，重开后按新输入恢复', () => {
  const onClose = vi.fn()
  const view = render(<DialogErrorBoundary label="设置" open onClose={onClose}><Content fail /></DialogErrorBoundary>)
  expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(onClose).toHaveBeenCalledOnce()
  view.rerender(<DialogErrorBoundary label="设置" open={false} onClose={onClose}>{null}</DialogErrorBoundary>)
  view.rerender(<DialogErrorBoundary label="设置" open onClose={onClose}><Content fail={false} /></DialogErrorBoundary>)
  expect(screen.getByText('区域内容')).toBeInTheDocument()
})

it('通用 Dialog 内容失败保留 Popup 和关闭按钮', () => {
  render(<Dialog defaultOpen><DialogContent><DialogTitle>配置</DialogTitle><Content fail /></DialogContent></Dialog>)
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent('弹窗内容暂时无法显示')
  expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
})

it('通用 Popover 内容失败保留触发器与局部恢复出口', () => {
  render(<Popover defaultOpen><PopoverTrigger>选项</PopoverTrigger><PopoverContent><Content fail /></PopoverContent></Popover>)
  expect(screen.getByRole('button', { name: '选项' })).toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent('浮层内容暂时无法显示')
})
