/** 附件预览页：无内嵌渲染的类型（OFD/压缩包）只给元信息与定位/另存，超预览容量
 *  的类型在 IPC 之前就拒绝；字节读取按受管 id 分块由 main 提供，页面不接收路径。 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentPane } from '@/features/workspace/AttachmentPane'
import type { WorkspaceTab } from '@/stores/workspace'

// 重查看器各自有专测；附件页只验类型分流与容量门，不引入 react-pdf/Office 的模块期依赖。
vi.mock('@/features/files/PdfPreview', () => ({ default: () => null }))
vi.mock('@/features/files/visual/office/OfficePreview', () => ({ default: () => null }))

const tab = (patch: Partial<Extract<WorkspaceTab, { kind: 'attachment' }>>): Extract<WorkspaceTab, { kind: 'attachment' }> => ({
  id: 'tab-1', scopeId: 's', createdAt: 1, kind: 'attachment',
  attachmentId: '22222222-2222-2222-2222-222222222222',
  mime: 'application/octet-stream', size: 35_710, title: '113034559969689.ofd', ...patch
})

afterEach(cleanup)

describe('附件预览页', () => {
  it('OFD 没有内嵌渲染时如实说明并给定位/另存，大小左侧标类型', () => {
    const { container } = render(<AttachmentPane tab={tab({})} active />)
    expect(screen.getByText('此类型没有内嵌预览')).toBeInTheDocument()
    const toolbar = container.querySelector('[data-attachment-toolbar]')!
    expect(toolbar).toHaveTextContent(/OFD.*34\.9 KiB/)
    // 工具行与空态都提供定位/另存（工具行常驻，空态在无法内嵌时给出行动点）
    expect(screen.getAllByRole('button', { name: '定位原件' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '另存为' })).toHaveLength(2)
  })

  it('超过预览容量的文本不读字节，直接给容量说明', () => {
    render(<AttachmentPane tab={tab({ mime: 'text/plain', title: '超大日志.txt', size: 21 * 1024 * 1024 })} active />)
    expect(screen.getByText(/文件超过 20 MiB 预览容量，请用系统打开/)).toBeInTheDocument()
  })
})
