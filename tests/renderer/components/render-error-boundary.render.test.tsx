/** 呈现失败只替换所属区域，恢复动作不触发业务；首帧静态遮罩也须给错误出口让位。
 *  chunk 加载失败被依赖内的 React.lazy 永久缓存，重挂必然复现，出口只能是整页重载。 */
import { lazy, Suspense } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RenderErrorBoundary, RootErrorBoundary } from '@/components/RenderErrorBoundary'
import { DialogErrorBoundary } from '@/components/DialogErrorBoundary'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

function Content({ fail }: { fail: boolean }) {
  if (fail) throw new Error('测试呈现失败')
  return <p>区域内容</p>
}
const chunkFailure = () => new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:5173/@fs/D:/app/node_modules/.vite/deps/highlighted-body-abc.js')
function ChunkFailure(): never { throw chunkFailure() }
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { document.getElementById('startup-shell')?.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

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

it('chunk 加载失败不给无效重试，只保留整页重载，相邻输入不动', () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
  render(<><textarea aria-label="对话草稿" defaultValue="保留输入" /><RenderErrorBoundary label="正文"><ChunkFailure /></RenderErrorBoundary></>)
  expect(screen.getByRole('alert')).toHaveTextContent('正文暂时无法显示')
  expect(screen.queryByRole('button', { name: '重试显示' })).toBeNull()
  expect(reload).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '重新加载页面' }))
  expect(reload).toHaveBeenCalledOnce()
  expect(screen.getByRole('textbox')).toHaveValue('保留输入')
})

it('React.lazy 缓存的 rejection 在换复位来源后仍复现，出口保持重载', async () => {
  const Poisoned = lazy(() => Promise.reject(chunkFailure()))
  const subject = (key: string) => <RenderErrorBoundary label="正文" resetKey={key}><Suspense fallback={<p>加载中</p>}><Poisoned /></Suspense></RenderErrorBoundary>
  const view = render(subject('one'))
  expect(await screen.findByRole('button', { name: '重新加载页面' })).toBeInTheDocument()
  view.rerender(subject('two'))
  expect(screen.getByRole('button', { name: '重新加载页面' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '重试显示' })).toBeNull()
  expect(screen.queryByText('加载中')).toBeNull()
})

it('弹窗内 chunk 加载失败仍可关闭，出口换为重新加载页面', () => {
  const onClose = vi.fn()
  render(<DialogErrorBoundary label="设置" open onClose={onClose}><ChunkFailure /></DialogErrorBoundary>)
  const dialog = screen.getByRole('dialog', { name: '设置' })
  expect(within(dialog).getByRole('button', { name: '重新加载页面' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '重试显示' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(onClose).toHaveBeenCalledOnce()
})
