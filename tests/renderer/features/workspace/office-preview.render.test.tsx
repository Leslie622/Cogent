/** Office入口验证不可信ZIP预算和原始字节异步代次；版式由各格式真实库/Electron验收。 */
import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import OfficePreview, { validateOfficeArchive } from '@/features/files/visual/office/OfficePreview'
import { ArchiveWorkerFake } from './office-archive-worker-fake'

vi.mock('@/features/files/visual/office/DocxPreview', () => ({ default: ({ buffer }: { buffer: ArrayBuffer }) => <p>文档字节 {new Uint8Array(buffer)[0]}</p> }))
beforeEach(() => { ArchiveWorkerFake.instances = []; vi.stubGlobal('Worker', ArchiveWorkerFake) })
afterEach(() => vi.unstubAllGlobals())
const props = { name: 'a.docx', tabId: 'office', active: true, onOpenUrl: vi.fn() }
const archive = () => zipSync({ 'word/document.xml': strToU8('<document/>') }).buffer

describe('Office视觉入口', () => {
  it('实际校验ZIP；坏包、大成员和过多条目明确拒绝', () => {
    expect(() => validateOfficeArchive(archive(), 'a.docx')).not.toThrow()
    expect(() => validateOfficeArchive(new ArrayBuffer(4), 'a.docx')).toThrow()
    const big = zipSync({ 'word/large.xml': new Uint8Array(33 * 1024 ** 2) })
    expect(() => validateOfficeArchive(big.buffer, 'a.docx')).toThrow('预算')
    const many = zipSync(Object.fromEntries(Array.from({ length: 4001 }, (_, i) => [String(i), new Uint8Array()])))
    expect(() => validateOfficeArchive(many.buffer, 'a.xlsx')).toThrow('预算')
    expect(() => validateOfficeArchive(new ArrayBuffer(4), 'legacy.doc')).not.toThrow()
  })
  it('验证完成之前不挂载查看器，同一原始 buffer 验证后才交付', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(archive())))
    render(<OfficePreview {...props} url="blob:validating" />)
    await waitFor(() => expect(ArchiveWorkerFake.instances).toHaveLength(1))
    const loading = screen.getByRole('status', { name: '正在读取文档' })
    expect(loading).toHaveAttribute('data-file-icon', 'word')
    expect(loading).toHaveTextContent('')
    expect(screen.queryByText(/文档字节/)).toBeNull()
    const worker = ArchiveWorkerFake.instances[0]
    expect(worker.transfers).toEqual([worker.request!.buffer])
    await act(async () => { worker.complete(); await Promise.resolve() })
    expect(screen.getByText('文档字节 80')).toBeInTheDocument()
    expect(worker.terminateCount).toBe(1)
  })
  it('替换URL中止旧fetch，迟到的旧字节不能覆盖新文件', async () => {
    let complete!: (response: Response) => void
    let signal!: AbortSignal
    vi.stubGlobal('fetch', vi.fn((url: string, options: RequestInit) => {
      if (url === 'blob:first') { signal = options.signal as AbortSignal; return new Promise(resolve => { complete = resolve }) }
      return Promise.resolve(new Response(archive()))
    }))
    const view = render(<OfficePreview {...props} url="blob:first" />)
    view.rerender(<OfficePreview {...props} url="blob:second" />)
    expect(signal.aborted).toBe(true)
    await waitFor(() => expect(ArchiveWorkerFake.instances).toHaveLength(1))
    await act(async () => { ArchiveWorkerFake.instances[0].complete(); await Promise.resolve() })
    await screen.findByText('文档字节 80')
    await act(async () => { complete(new Response('old-broken')); await Promise.resolve() })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('文档字节 80')).toBeInTheDocument()
  })
  it('换 URL 或相同 URL 换文件名会终止旧 Worker，迟到验证不能覆盖当前文件', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response(archive()))))
    const view = render(<OfficePreview {...props} url="blob:first" />)
    await waitFor(() => expect(ArchiveWorkerFake.instances).toHaveLength(1))
    const old = ArchiveWorkerFake.instances[0]
    view.rerender(<OfficePreview {...props} url="blob:second" />)
    expect(old.terminateCount).toBe(1)
    await waitFor(() => expect(ArchiveWorkerFake.instances).toHaveLength(2))
    await act(async () => { ArchiveWorkerFake.instances[1].complete(); await Promise.resolve() })
    act(() => old.reply({ ok: false, error: '旧文件坏包' }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('文档字节 80')).toBeInTheDocument()
    view.rerender(<OfficePreview {...props} name="renamed.docx" url="blob:second" />)
    expect(screen.queryByText(/文档字节/)).toBeNull()
    await waitFor(() => expect(ArchiveWorkerFake.instances).toHaveLength(3))
    view.unmount()
    expect(ArchiveWorkerFake.instances[2].terminateCount).toBe(1)
  })
  it('校验失败或 Worker 不可用时明确显示失败，不挂查看器', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(archive())))
    const first = render(<OfficePreview {...props} url="blob:bad-zip" />)
    await waitFor(() => expect(ArchiveWorkerFake.instances).toHaveLength(1))
    await act(async () => { ArchiveWorkerFake.instances[0].reply({ ok: false, error: 'ZIP CRC 损坏' }); await Promise.resolve() })
    expect(screen.getByRole('alert')).toHaveTextContent('CRC 损坏')
    expect(screen.queryByText(/文档字节/)).toBeNull()
    first.unmount()
    vi.stubGlobal('Worker', class { constructor() { throw new Error('unavailable') } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(archive())))
    render(<OfficePreview {...props} url="blob:no-worker" />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Worker 无法启动'))
  })
  it('字节读取失败显示诊断，不显示空白成功查看器', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 500 })))
    render(<OfficePreview {...props} url="blob:bad" />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('字节加载失败'))
    expect(screen.queryByText(/文档字节/)).toBeNull()
  })
})
