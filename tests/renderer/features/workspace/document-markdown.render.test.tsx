/** 图表测量只使用自己的临时根，完成/失败各自释放，不影响其他图表或文件内容。 */
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiagramPlugin } from '@streamdown/mermaid'
import DocumentMarkdown from '@/features/files/visual/DocumentMarkdown'

const harness = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn(), plugins: null as { mermaid: DiagramPlugin } | null }))
vi.mock('mermaid', () => ({ default: { initialize: harness.initialize, render: harness.render } }))
vi.mock('@/components/agent/markdown', () => ({ Markdown: ({ content, documentPlugins }: { content: string; documentPlugins: { mermaid: DiagramPlugin } }) => {
  harness.plugins = documentPlugins
  return <p>{content}</p>
} }))
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('Markdown 图表测量根', () => {
  it('把真实测量容器交给 Mermaid，成功后释放且保留文档内容', async () => {
    harness.render.mockImplementation((_id: string, _source: string, container: Element) => {
      expect(container.parentElement).toBe(document.body)
      container.append(document.createElement('svg'))
      return Promise.resolve({ svg: '<svg viewBox="0 0 100 50" />' })
    })
    render(<DocumentMarkdown content="原始文档" />)
    const diagram = harness.plugins!.mermaid.getMermaid({ theme: 'dark' })
    await expect(diagram.render('diagram-a', 'flowchart LR\nA-->B')).resolves.toEqual({ svg: '<svg viewBox="0 0 100 50" />' })
    const container = harness.render.mock.calls[0][2] as Element
    expect(container.isConnected).toBe(false)
    expect(document.body.textContent).toBe('原始文档')
  })

  it('失败只清理本图的根；并发中的其他图继续测量并在完成后释放', async () => {
    const pending = new Map<string, { resolve: (value: { svg: string }) => void; reject: (error: Error) => void }>()
    harness.render.mockImplementation((id: string) => new Promise((resolve, reject) => { pending.set(id, { resolve, reject }) }))
    render(<DocumentMarkdown content="文档仍在" />)
    const diagram = harness.plugins!.mermaid.getMermaid()
    const a = diagram.render('a', 'flowchart LR\nA-->B')
    const b = diagram.render('b', 'flowchart TD\nC-->D')
    const roots = harness.render.mock.calls.map(call => call[2] as Element)
    expect(roots[0]).not.toBe(roots[1])
    pending.get('a')!.reject(new Error('无效图表'))
    await expect(a).rejects.toThrow('无效图表')
    expect(roots[0].isConnected).toBe(false)
    expect(roots[1].isConnected).toBe(true)
    pending.get('b')!.resolve({ svg: '<svg />' })
    await expect(b).resolves.toEqual({ svg: '<svg />' })
    expect(roots[1].isConnected).toBe(false)
  })
})
