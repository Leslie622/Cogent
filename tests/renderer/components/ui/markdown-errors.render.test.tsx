/** 损坏的 Markdown 插件只降级该正文，保留原文、相邻内容与输入；换正文可恢复解析。
 *  chunk 加载失败重挂必然复现，原文照留但出口换成整页重载。 */
import { render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { StreamdownProps } from 'streamdown'
import { Markdown } from '@/components/agent/markdown'

vi.mock('streamdown', async (importOriginal) => {
  const original = await importOriginal<typeof import('streamdown')>()
  return { ...original, Streamdown: (props: StreamdownProps) => {
    if (props.children === '损坏的正文') throw new Error('插件解析失败')
    if (props.children === 'chunk 失效的正文') throw new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:5173/@fs/D:/app/node_modules/.vite/deps/highlighted-body-abc.js')
    return <original.Streamdown {...props} />
  } }
})
afterEach(() => vi.restoreAllMocks())

it('正文失败仍显示可复制原文，其他正文与草稿保留，更新来源后恢复', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  function Subject({ content }: { content: string }) {
    return <><Markdown content={content} /><Markdown content="正常正文" /><textarea aria-label="草稿" defaultValue="保留输入" /></>
  }
  const view = render(<Subject content="损坏的正文" />)
  const draft = screen.getByRole('textbox')
  const neighbor = screen.getByText('正常正文')
  expect(screen.getByRole('alert')).toHaveTextContent('正文暂时无法显示')
  expect(screen.getByText('损坏的正文').tagName).toBe('PRE')
  view.rerender(<Subject content="修正后的正文" />)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('修正后的正文').closest('.md-body')).toBeInTheDocument()
  expect(screen.getByText('正常正文')).toBe(neighbor)
  expect(screen.getByRole('textbox')).toBe(draft)
  expect(draft).toHaveValue('保留输入')
})

it('chunk 加载失败时保留原文，出口是重新加载页面而不是必然复现的重试', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<Markdown content="chunk 失效的正文" />)
  expect(screen.getByRole('alert')).toHaveTextContent('正文暂时无法显示')
  expect(screen.getByRole('button', { name: '重新加载页面' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '重试显示' })).toBeNull()
  expect(screen.getByText('chunk 失效的正文').tagName).toBe('PRE')
})
