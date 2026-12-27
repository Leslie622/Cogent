import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FILE_LOADING_DELAY_MS, readFileLoadingElapsed, resetFileLoadingClock } from '@/components/FileLoadingIcon'
import { FileLoadingState } from '@/components/FileLoadingState'
import { OfficeLoadingState } from '@/features/files/visual/office/OfficeLoadingState'

afterEach(() => {
  resetFileLoadingClock()
  vi.restoreAllMocks()
})

describe('文件加载纯图标扫光占位', () => {
  it.each([
    ['report.pdf', 'pdf'],
    ['spec.docx', 'word'],
    ['sheet.xlsx', 'table'],
    ['deck.pptx', 'powerpoint'],
    ['app.ts', 'typescript'],
    ['notes.md', 'markdown'],
    ['README.md', 'readme'],
    ['photo.png', 'image'],
    ['unknown.xyz123', 'file']
  ])('按文件类型 %s 展示对应图标且不输出任何可见文案', (path, expectedIcon) => {
    render(<FileLoadingState path={path} label="正在加载文件" />)
    const status = screen.getByRole('status', { name: '正在加载文件' })
    expect(status).toHaveAttribute('aria-busy', 'true')
    expect(status).toHaveAttribute('data-file-loading', '')
    expect(status).toHaveAttribute('data-file-icon', expectedIcon)
    expect(status).toHaveAttribute('data-file-loading-delay', String(FILE_LOADING_DELAY_MS))
    expect(status).toHaveClass('file-loading-delayed')
    expect(status).toHaveTextContent('')
    const icon = status.querySelector('.file-loading-icon')
    expect(icon).not.toBeNull()
    expect(status.querySelector('.file-loading-sheen')).not.toBeNull()
  })

  it.each([
    ['spec.docx', 'word'],
    ['legacy.doc', 'word'],
    ['budget.xlsx', 'table'],
    ['old.xls', 'table'],
    ['slides.pptx', 'powerpoint']
  ])('OfficeLoadingState 对 %s 使用 CSP 安全的内联 SVG data URI 且不输出可见文案', (name, expectedIcon) => {
    render(<OfficeLoadingState name={name} label="正在加载文档" />)
    const status = screen.getByRole('status', { name: '正在加载文档' })
    expect(status).toHaveAttribute('data-file-icon', expectedIcon)
    expect(status).toHaveTextContent('')
    const icon = status.querySelector<HTMLElement>('.file-loading-icon')!
    expect(icon.style.getPropertyValue('--file-loading-icon-light')).toMatch(/^url\("data:image\/svg\+xml;utf8,/)
  })

  it('同标签同文件多阶段切换时续接原计时与相位，已过阈值不再重复延迟隐藏', () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)

    const stage1 = render(<FileLoadingState path="D:/repo/spec.docx" scopeKey="tab-1" label="阶段一" />)
    expect(screen.getByRole('status', { name: '阶段一' })).toHaveAttribute('data-file-loading-delay', String(FILE_LOADING_DELAY_MS))

    // 60ms 后进入阶段二（ZIP 校验）：剩余延迟应为 180 - 60 = 120ms，而不是重新从 180ms 开始
    now = 1060
    const stage2 = render(<OfficeLoadingState name="spec.docx" scopeKey="tab-1" label="阶段二" />)
    stage1.unmount()
    const status2 = screen.getByRole('status', { name: '阶段二' })
    expect(status2).toHaveAttribute('data-file-loading-delay', '120')
    expect(status2).toHaveClass('file-loading-delayed')

    // 260ms 后跨阶段切到阶段三（如 PDF 首绘或 iframe 接管）：已超 180ms 阈值，直接可见且保持扫光相位
    now = 1260
    expect(readFileLoadingElapsed('tab-1', 'spec.docx')).toBe(260)
    const stage3 = render(<FileLoadingState path="spec.docx" scopeKey="tab-1" label="阶段三" />)
    stage2.unmount()
    const status3 = screen.getByRole('status', { name: '阶段三' })
    expect(status3).toHaveAttribute('data-file-loading-delay', '0')
    expect(status3).not.toHaveClass('file-loading-delayed')
    const icon3 = status3.querySelector<HTMLElement>('.file-loading-icon')!
    expect(icon3.style.getPropertyValue('--file-loading-phase')).toBe('-260ms')

    // 切到同标签的另一个快文件：应重新获得完整的防闪烁延迟
    stage3.unmount()
    now = 1280
    render(<FileLoadingState path="D:/repo/other.ts" scopeKey="tab-1" label="另一个文件" />)
    expect(screen.getByRole('status', { name: '另一个文件' })).toHaveAttribute('data-file-loading-delay', String(FILE_LOADING_DELAY_MS))
  })

  it('跨 iframe 传入 initialElapsedMs 时正确扣除已等待时长', () => {
    render(<OfficeLoadingState name="spec.docx" initialElapsedMs={240} label="沙箱文档" />)
    const status = screen.getByRole('status', { name: '沙箱文档' })
    expect(status).toHaveAttribute('data-file-loading-delay', '0')
    expect(status).not.toHaveClass('file-loading-delayed')
    const icon = status.querySelector<HTMLElement>('.file-loading-icon')!
    expect(icon.style.getPropertyValue('--file-loading-phase')).toBe('-240ms')
  })
})
