/** 图片卡不显示文件详情，历史按图片/文件分行并保持用户消息的右侧对齐。 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentCards, isReferenceOnlyAttachment } from '@/features/home/composer/AttachmentCards'
import { AttachmentRejections } from '@/features/home/composer/AttachmentRejections'
import { MessageRow } from '@/features/home/MessageRow'
import type { DraftAttachment } from '@/stores/attachments'
import { useWorkspaceStore } from '@/stores/workspace'
import type { AttachmentRef, DirectoryRef } from '@shared/attachments'

const previous = window.cogent
const image: AttachmentRef = { id: '11111111-1111-1111-1111-111111111111', name: '截图.png', size: 4096, mime: 'image/png', sha256: 'a'.repeat(64) }
const file: AttachmentRef = { ...image, id: '22222222-2222-2222-2222-222222222222', name: '说明.txt', mime: 'text/plain' }
const item = (ref: AttachmentRef): DraftAttachment => ({ key: ref.id, ref, name: ref.name, size: ref.size, status: 'ready' })
const request = vi.fn()
beforeEach(() => {
  request.mockReset().mockResolvedValue({ ref: image, path: 'managed' })
  window.cogent = { ...previous, engineRequest: request, attachmentPreview: () => Promise.resolve('data:image/png;base64,cGljdHVyZQ==') } as typeof window.cogent
})
afterEach(() => { cleanup(); window.cogent = previous })

describe('附件图片布局', () => {
  it('目录卡显示文件夹与路径，无大小/另存，纯目录消息不会落空白气泡', async () => {
    const directory: DirectoryRef = { kind: 'directory', name: '资料.png', path: 'C:/资料.png', id: image.id, owner: { kind: 'session', sessionId: 's', turnId: 't' } }
    request.mockResolvedValue(directory)
    const openPath = vi.fn().mockResolvedValue(null); window.cogent.openAttachmentDirectory = openPath
    const { container } = render(<MessageRow message={{ id: 'dir-u', role: 'user', content: '', timestamp: 1, directories: [directory] }} />)
    expect(screen.getByText(directory.name)).toBeInTheDocument()
    expect(screen.getByText(directory.path)).toBeInTheDocument()
    expect(container.querySelector('[data-slot=attachment]')).toHaveAttribute('data-variant','file')
    expect(container.querySelector('[data-slot=bubble]')).toBeNull()
    expect(screen.queryByText('0 B')).not.toBeInTheDocument()
    expect(screen.queryByRole('button',{name:/另存/})).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button',{name:'打开文件夹 资料.png'})); await waitFor(() => expect(openPath).toHaveBeenCalledWith(directory.id, directory.owner))
  })
  it('未添加反馈能展开看到每个文件及原因，清除只处理提示', async () => {
    const clear = vi.fn()
    render(<AttachmentRejections items={[{ name: '超额图片.png', reason: '每条消息最多添加 20 张图片' },{ name: '过大.txt', reason: '单文件超限' }]} onClear={clear} />)
    expect(screen.getByRole('alert')).toHaveTextContent('2 个文件未添加')
    fireEvent.click(screen.getByRole('button',{ name: '查看未添加的文件' }))
    expect(await screen.findByText('超额图片.png')).toBeInTheDocument()
    expect(screen.getByText('过大.txt')).toBeInTheDocument()
    expect(screen.getByText(/每条消息最多添加 20 张图片/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button',{ name: '清除未添加提示' })); expect(clear).toHaveBeenCalledOnce()
  })
  it.each([false, true])('文件卡仅显示名称与大小，不展示内部处理说明（历史=%s）', async (history) => {
    const { container } = render(<AttachmentCards items={[item(file)]} history={history} />)
    await waitFor(() => expect(request).toHaveBeenCalled())
    expect(screen.getByText(file.name)).toBeInTheDocument()
    const description = container.querySelector('[data-slot=attachment-description]')!
    expect(description).toHaveTextContent(/^4\.0 KiB$/)
    expect(description).not.toHaveAttribute('title')
    expect(screen.queryByText(/已保存|文档工具|按需|读取过程|未解析/)).not.toBeInTheDocument()
    const card = container.querySelector('[data-slot=attachment]')!
    const media = card.querySelector('[data-slot=attachment-media]')!
    if (history) {
      // 历史文件卡：无外边框、浅灰面卡、无阴影；图标去灰底，操作按钮 hover 才出
      expect(card).toHaveClass('border-0', 'rounded-xl', 'bg-secondary')
      expect(card).toHaveClass('has-data-[slot=attachment-content]:px-3', 'has-data-[slot=attachment-media]:px-3', 'has-data-[slot=attachment-media]:py-1.5')
      expect(card).not.toHaveClass('border')
      expect(card).not.toHaveClass('rounded-lg')
      expect(card).not.toHaveClass('bg-card')
      expect(card.className).not.toContain('shadow')
      expect(card.className).toContain('has-[>a,>button]:hover:bg-secondary')
      expect(card.className).not.toContain('has-[>a,>button]:hover:bg-muted/50')
      expect(media).toHaveClass('bg-transparent', 'group-data-[size=sm]/attachment:w-6')
      expect(media).not.toHaveClass('bg-muted')
      const actions = card.querySelector('[data-slot=attachment-actions]')!
      expect(actions).toHaveClass('absolute', 'opacity-0')
      expect(actions.className).toContain('group-hover/attachment:opacity-100')
      // 文件类型图标 24px，操作钮 28px / 图标 18px
      expect(media.querySelector('svg')).toHaveClass('size-6')
      const locate = screen.getByRole('button', { name: `定位 ${file.name}` })
      expect(locate).toHaveClass('size-7', 'text-muted-foreground', 'hover:bg-transparent', 'hover:text-foreground')
      expect(locate).not.toHaveClass('hover:bg-muted')
      expect(locate.querySelector('svg')).toHaveClass('size-4.5')
    } else {
      expect(card).toHaveClass('border')
      expect(media).toHaveClass('bg-muted')
      // 输入区也消费同一类型图标表（2026-12-10 用户反馈：之前只有通用文件图标）
      expect(media.querySelector('svg')).toHaveClass('size-5')
    }
  })

  it('输入区的文件卡显示类型图标（OFD 同族图标同样适用）', () => {
    const ofd: AttachmentRef = { ...image, id: '55555555-5555-5555-5555-555555555555', name: '发票.ofd', mime: 'application/octet-stream' }
    const { container } = render(<AttachmentCards items={[item(ofd)]} />)
    const media = container.querySelector('[data-slot=attachment-media]')!
    expect(media.querySelector('svg')).toHaveTextContent('OFD')
    expect(media.querySelector('svg')).toHaveClass('size-5')
    expect(media).toHaveClass('text-rose-500')
  })
  it('输入图片只显示方形缩略图和移除操作，不显示文件详情', async () => {
    const remove = vi.fn()
    const { container } = render(<AttachmentCards items={[item(image)]} onRemove={remove} />)
    await screen.findByAltText(image.name)
    expect(container.querySelector('[data-slot=attachment]')).toHaveAttribute('data-variant', 'image')
    expect(container.querySelector('[data-slot=attachment-content]')).toBeNull()
    expect(screen.queryByText('截图.png')).not.toBeInTheDocument()
    expect(screen.queryByText(/KB|图片随消息发送/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '移除 截图.png' }))
    expect(remove).toHaveBeenCalledWith(image.id)
  })
  it('文件操作按钮带 tooltip（定位 / 另存为）', async () => {
    render(<AttachmentCards items={[item(file)]} history />)
    const locate = screen.getByRole('button', { name: `定位 ${file.name}` })
    fireEvent.focus(locate)
    expect(await screen.findByText('定位')).toBeInTheDocument()
  })

  it('无专属字形的类型（OFD）有同族图标，预览钮打开右侧附件页', async () => {
    useWorkspaceStore.getState().reset()
    const ofd: AttachmentRef = { ...image, id: '44444444-4444-4444-4444-444444444444', name: '113034559969689.ofd', mime: 'application/octet-stream' }
    const { container } = render(<AttachmentCards items={[item(ofd)]} history />)
    await waitFor(() => expect(container.querySelector('[data-slot=attachment-description]')).not.toBeNull())
    // 类型由图标本身表达（文件轮廓 + OFD 字样），描述行回到只写大小
    const media = container.querySelector('[data-slot=attachment-media]')!
    expect(media.querySelector('svg')).toHaveTextContent('OFD')
    expect(media).toHaveClass('text-rose-500')
    expect(container.querySelector('[data-slot=attachment-description]')).toHaveTextContent(/^4\.0 KiB$/)
    const previewButton = screen.getByRole('button', { name: `预览 ${ofd.name}` })
    expect(previewButton).toHaveClass('size-7')
    fireEvent.click(previewButton)
    const tabs = Object.values(useWorkspaceStore.getState().scopes).flatMap(scope => scope.tabs)
    expect(tabs.find(tab => tab.kind === 'attachment')).toMatchObject({
      kind: 'attachment', attachmentId: ofd.id, mime: ofd.mime, size: ofd.size, title: ofd.name
    })
    useWorkspaceStore.getState().reset()
  })

  it('历史图片和普通文件分行靠右，正文仍在附件下方', async () => {
    const { container } = render(<MessageRow message={{ id: 'u1', role: 'user', content: '这两张是什么？', timestamp: 1,
      attachments: [image, { ...image, id: '33333333-3333-3333-3333-333333333333', name: '另一张.png' }, file] }} />)
    await screen.findByAltText(image.name)
    const group = container.querySelector('[data-slot=message-attachments]')!
    expect(group).toHaveClass('self-end')
    const rows = group.querySelectorAll('[data-slot=attachment-group]')
    expect(rows).toHaveLength(2)
    for (const row of rows) { expect(row).toHaveAttribute('data-layout', 'wrap'); expect(row).toHaveAttribute('data-align', 'end') }
    expect(rows[0].querySelectorAll('[data-variant=image][data-slot=attachment]')).toHaveLength(2)
    expect(rows[1]).toHaveTextContent(file.name)
    expect(group.nextElementSibling).toHaveAttribute('data-slot', 'bubble')
    expect(screen.queryByRole('button', { name: '定位 截图.png' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '定位 说明.txt' })).toBeInTheDocument()
  })
  it('导入中和失败图片也保持方形，失败原因和重试仍可访问', async () => {
    const retry = vi.fn()
    const pending: DraftAttachment = { key: 'pending', name: '未完成.png', size: 0, status: 'importing' }
    const { container, rerender } = render(<AttachmentCards items={[pending]} onRetry={retry} />)
    expect(container.querySelector('[data-slot=attachment]')).toHaveAttribute('data-variant', 'image')
    expect(screen.getByRole('status')).toHaveTextContent('导入中')
    rerender(<AttachmentCards items={[{ ...pending, status: 'error', error: '图片格式损坏' }]} onRetry={retry} />)
    expect(screen.getByRole('alert')).toHaveAttribute('title', '图片格式损坏')
    fireEvent.click(screen.getByRole('button', { name: '重试 未完成.png' }))
    expect(retry).toHaveBeenCalledWith('pending')
    await waitFor(() => expect(container.querySelector('[data-slot=attachment-content]')).toBeNull())
  })
})

describe('“作为文件发送”按事实判定', () => {
  it('模型不能原生接收且宿主没有本地解析器时为真；原生图片和可本地提取的文档为假', () => {
    const video: AttachmentRef = { ...image, name: '片段.mp4', mime: 'video/mp4' }
    const pdf: AttachmentRef = { ...image, name: '说明.pdf', mime: 'application/pdf' }
    expect(isReferenceOnlyAttachment(image, false)).toBe(true)
    expect(isReferenceOnlyAttachment(image, true)).toBe(false)
    expect(isReferenceOnlyAttachment(video, true)).toBe(true)
    expect(isReferenceOnlyAttachment(file, false)).toBe(false)
    expect(isReferenceOnlyAttachment(pdf, false)).toBe(false)
  })
})
