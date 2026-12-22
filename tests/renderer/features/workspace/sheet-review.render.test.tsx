import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { SheetReferenceReview } from '@/features/files/references/office/sheet-review'
import type { Preview } from '@/stores/file-preview'

const inspectMock = vi.hoisted(() => vi.fn())
const digestMock = vi.hoisted(() => vi.fn(() => Promise.resolve('a'.repeat(64))))

vi.mock('@/lib/files/inspect-selection', () => ({
  inspectSelection: inspectMock,
  describeSheetFormula: () => undefined,
}))

vi.mock('@/lib/files/reference-identity', () => ({
  fileReferenceContent: digestMock,
}))

function makePreview(): Preview {
  return {
    tabId: 't1',
    leaseId: 'lease-1',
    scope: { contextId: 'c1', workspaceScopeId: 'w1' } as Preview['scope'],
    rawTarget: 'book.xlsx',
    operationId: 'op-1',
    generation: 1,
    descriptor: {
      fileId: 'f1',
      serviceId: 's1',
      source: 'current-workspace',
      name: 'book.xlsx',
      path: '/book.xlsx',
      kind: 'office',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: 1024,
      version: 'v1',
    },
    loading: false,
    error: null,
    text: null,
    encoding: null,
    url: 'blob:mock',
    document: null,
    bytes: 1024,
    touchedAt: 0,
    evicted: false,
  }
}

describe('SheetReferenceReview', () => {
  afterEach(() => {
    cleanup()
    inspectMock.mockReset()
  })

  it('toggles raw checkbox via Checkbox root and label without locking forever', async () => {
    let resolveInspect!: (value: unknown) => void
    inspectMock.mockImplementation(() => new Promise(resolve => { resolveInspect = resolve }))
    const quote = { enabled: true, busy: false, error: undefined, submit: vi.fn(() => Promise.resolve(true)) }
    const port = {} as MessagePort
    render(
      <SheetReferenceReview
        quote={quote}
        preview={makePreview()}
        getPort={() => port}
        read={() => Promise.resolve({
          target: { kind: 'cells', sheet: '总览', row: 1, column: 1, endRow: 2, endColumn: 2 },
          excerpt: 'A1 "x"\nB1 "y"',
        })}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '引用所选单元格' }))
    await screen.findByText('总览 · 分享预览')

    const checkbox = screen.getByRole('checkbox', { name: '分享原值与公式' })
    const addBtn = screen.getByRole('button', { name: '加入对话' })
    expect(checkbox.getAttribute('aria-checked')).toBe('false')
    expect(addBtn.hasAttribute('disabled')).toBe(false)

    // Click checkbox directly
    fireEvent.click(checkbox)
    await waitFor(() => expect(inspectMock).toHaveBeenCalledTimes(1))
    expect(screen.getByText('正在读取…')).toBeTruthy()
    expect(addBtn.hasAttribute('disabled')).toBe(true)

    resolveInspect({
      status: 'read',
      cells: [{ row: 1, column: 1, type: 'text', value: 'x' }],
    })
    await waitFor(() => expect(checkbox.getAttribute('aria-checked')).toBe('true'))
    expect(screen.queryByText('正在读取…')).toBeNull()
    expect(addBtn.hasAttribute('disabled')).toBe(false)

    // Uncheck via label text
    fireEvent.click(screen.getByText('分享原值与公式'))
    await waitFor(() => expect(checkbox.getAttribute('aria-checked')).toBe('false'))
  })

  it('shows disabled state while loading raw and recovers on click of label text', async () => {
    inspectMock.mockResolvedValue({
      status: 'read',
      cells: [{ row: 1, column: 1, type: 'text', value: 'x' }],
    })
    const quote = { enabled: true, busy: false, error: undefined, submit: vi.fn(() => Promise.resolve(true)) }
    const port = {} as MessagePort
    function Wrapper() {
      const startRef = useRef<(() => void) | null>(null)
      return (
        <>
          <button type="button" onClick={() => startRef.current?.()}>open</button>
          <SheetReferenceReview
            quote={quote}
            preview={makePreview()}
            getPort={() => port}
            hideTrigger
            startRef={startRef}
            read={() => Promise.resolve({
              target: { kind: 'cells', sheet: '总览', row: 1, column: 1, endRow: 2, endColumn: 2 },
              excerpt: 'A1 "x"\nB1 "y"',
            })}
          />
        </>
      )
    }
    render(<Wrapper />)
    fireEvent.click(screen.getByText('open'))
    await screen.findByText('总览 · 分享预览')

    // Click label text directly
    fireEvent.click(screen.getByText('分享原值与公式'))
    const checkbox = screen.getByRole('checkbox', { name: '分享原值与公式' })
    await waitFor(() => expect(checkbox.getAttribute('aria-checked')).toBe('true'))
    expect(screen.getByRole('button', { name: '加入对话' }).hasAttribute('disabled')).toBe(false)
  })

  it('recovers and shows error when raw inspection fails', async () => {
    inspectMock.mockRejectedValue(new Error('核对失败'))
    const quote = { enabled: true, busy: false, error: undefined, submit: vi.fn(() => Promise.resolve(true)) }
    const port = {} as MessagePort
    render(
      <SheetReferenceReview
        quote={quote}
        preview={makePreview()}
        getPort={() => port}
        read={() => Promise.resolve({
          target: { kind: 'cells', sheet: '总览', row: 1, column: 1, endRow: 2, endColumn: 2 },
          excerpt: 'A1 "x"\nB1 "y"',
        })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '引用所选单元格' }))
    await screen.findByText('总览 · 分享预览')
    fireEvent.click(screen.getByRole('checkbox', { name: '分享原值与公式' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('核对失败')
    expect(screen.getByRole('button', { name: '加入对话' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('checkbox', { name: '分享原值与公式' }).getAttribute('aria-checked')).toBe('false')
  })
})
