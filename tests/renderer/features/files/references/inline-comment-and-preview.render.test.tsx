/** 验证引用预览板改版（高亮原处主色钮、统一单行、代码片段渲染）与行内评论/选区浮条交互。 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReferencePreview } from '@/components/agent/reference-preview'
import { InlineCommentAnnotation } from '@/features/files/references/InlineCommentAnnotation'
import { SelectionActionPill } from '@/features/files/references/SelectionActionPill'
import { Button } from '@/components/ui/button'
import type { WorkspaceReference } from '@shared/workspace-context'

afterEach(cleanup)

const codeRef: WorkspaceReference = {
  refId: 'r-1',
  label: 'app.ts',
  capturedAt: 1700000000000,
  excerpt: 'export interface Lease {\n  readonly id: string\n}',
  note: '请检查类型',
  source: {
    kind: 'file',
    tabId: 't-1',
    origin: 'origin-app-ts',
    content: 'sha',
    anchor: '第 1–3 行',
    target: { kind: 'code', line: 1, endLine: 3, start: 0, end: 46 }
  }
}

it('ReferencePreview 使用高亮原处主色按钮、无分割线单行操作栏、不主动聚焦说明框与代码块容器', () => {
  render(
    <ReferencePreview reference={codeRef} scopeId="s-1" actions={<Button size="xs" variant="outline">再次引用</Button>}>
      <textarea placeholder="补充说明（可选）…" />
    </ReferencePreview>
  )
  fireEvent.click(screen.getByRole('button', { name: /app\.ts/ }))
  const primary = screen.getByRole('button', { name: '高亮原处' })
  const secondary = screen.getByRole('button', { name: '再次引用' })
  expect(primary.parentElement).toBe(secondary.parentElement)
  expect(primary.parentElement?.className).not.toContain('border-t')
  expect(primary.className).toContain('bg-primary')
  expect(screen.queryByText('回到原处')).toBeNull()
  expect(screen.getByPlaceholderText('补充说明（可选）…')).not.toHaveFocus()
  expect(screen.getByText(/export interface Lease/).closest('pre')).not.toBeNull()
})

it('InlineCommentAnnotation 草稿态校验、Ctrl+Enter 提交、Esc 取消与已存态删除', () => {
  const onCancel = vi.fn()
  const onComment = vi.fn()
  const onQuote = vi.fn()
  const onDelete = vi.fn()
  const onReply = vi.fn()
  const { rerender } = render(
    <InlineCommentAnnotation
      entry={{ id: 'c-1', kind: 'draft', rangeLabel: '第 2–4 行', text: '' }}
      onCancel={onCancel}
      onComment={onComment}
      onQuote={onQuote}
    />
  )
  const submit = screen.getByRole('button', { name: '评论' })
  expect(submit).toBeDisabled()
  const textarea = screen.getByPlaceholderText('添加评论…')
  fireEvent.change(textarea, { target: { value: '补一个空值判断' } })
  expect(submit).toBeEnabled()
  fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
  expect(onComment).toHaveBeenCalledWith('补一个空值判断')
  fireEvent.click(screen.getByRole('button', { name: '引用' }))
  expect(onQuote).toHaveBeenCalledWith('补一个空值判断')
  fireEvent.keyDown(textarea, { key: 'Escape' })
  expect(onCancel).toHaveBeenCalledTimes(1)

  rerender(
    <InlineCommentAnnotation
      entry={{ id: 'c-1', kind: 'comment', rangeLabel: '第 2–4 行', text: '已保存的评论' }}
      onReply={onReply}
      onDelete={onDelete}
    />
  )
  expect(screen.getByText('已保存的评论')).toBeInTheDocument()
  const icon = screen.getByText('已保存的评论').previousElementSibling?.querySelector('svg')
  expect(icon?.classList.contains('tabler-icon')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '添加评论' }))
  expect(onReply).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '删除评论' }))
  expect(onDelete).toHaveBeenCalledWith('c-1')
})

it('SelectionActionPill 渲染浮动操作且按下不夺走原生选区', () => {
  const onQuote = vi.fn()
  const onComment = vi.fn()
  render(
    <SelectionActionPill
      anchor={{ x: 100, y: 120, width: 80, height: 20 }}
      actions={[
        { key: 'quote', label: '引用', icon: null, onClick: onQuote },
        { key: 'comment', label: '评论', icon: null, onClick: onComment }
      ]}
    />
  )
  const quoteButton = screen.getByRole('button', { name: '引用' })
  const down = fireEvent.pointerDown(quoteButton)
  expect(down).toBe(false)
  fireEvent.click(quoteButton)
  expect(onQuote).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '评论' }))
  expect(onComment).toHaveBeenCalledTimes(1)
})
