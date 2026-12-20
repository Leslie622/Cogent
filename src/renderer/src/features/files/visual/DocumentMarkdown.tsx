/** 文件 Markdown 复用正文管线并启用数学/图表；图表测量不参与外壳布局。 */
import { createMathPlugin } from '@streamdown/math'
import { createMermaidPlugin } from '@streamdown/mermaid'
import mermaid from 'mermaid'
import 'katex/dist/katex.min.css'
import { Markdown } from '@/components/agent/markdown'
import { useRef } from 'react'
import { useFileReference } from '../references/file-reference-context'
import { FileReferenceAction } from '../references/reference-action'
import { readSurfaceSelection, readTextSurface } from '../references/dom-text'
import { findQuotedText, findRelatedText, selectedText } from '../references/text-reference'
import { useTextHighlight } from '../references/use-text-highlight'
import { markdownSection, markdownSourcePositions, markdownSourceSpan } from '../references/markdown-source'

const documentRehypePlugins = [markdownSourcePositions]

const diagrams = createMermaidPlugin({ config: { securityLevel: 'strict' } })
const documentPlugins = {
  math: createMathPlugin({ singleDollarTextMath: true }),
  mermaid: {
    ...diagrams,
    getMermaid(config?: Parameters<typeof diagrams.getMermaid>[0]) {
      // 保留插件的默认配置与初始化；渲染改用 Mermaid 公开的容器参数。
      const instance = diagrams.getMermaid(config ?? {})
      return {
        ...instance,
        async render(id: string, source: string) {
          const measurement = document.createElement('div')
          measurement.dataset.mermaidMeasurement = ''
          // 图表必须有真实布局才能测字；固定、裁剪的独立根不撑开 body 或触发全页滚动条。
          measurement.style.cssText = 'position:fixed;inset:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict'
          document.body.append(measurement)
          try { return await mermaid.render(id, source, measurement) }
          finally { measurement.remove() }
        }
      }
    }
  }
}

export default function DocumentMarkdown({ content, active = true }: { content: string; active?: boolean }) {
  const root = useRef<HTMLDivElement>(null)
  const highlight = useTextHighlight(active)
  const quote = useFileReference('markdown', active, async (target, signal, material) => {
    if (target.kind !== 'markdown' || root.current === null || !active) throw new Error('文档预览尚未就绪')
    const view = root.current
    const surface = readTextSurface(view)
    const { from, to } = await findQuotedText(surface.text, target, material.excerpt, material.sameContent, signal)
    const peers = await findRelatedText(surface.text, material.together?.others, signal)
    if (root.current !== view || !view.isConnected || view.getClientRects().length === 0) throw new Error('文档预览已变化')
    const range = surface.range(from, to)
    if (range === undefined) throw new Error('无法恢复预览中的文字范围')
    if (target.section !== undefined && await markdownSection(view, range) !== target.section)
      throw new Error('原摘录所属标题已变化，请在新版辨认')
    signal.throwIfAborted()
    highlight.show(range, peers.flatMap(({ from, to }) => surface.range(from, to) ?? []), material.together?.lifetime)
    return material.sameContent ? 'exact' : 'relocated'
  })
  const add = () => void quote.submit(async () => {
    const selection = root.current && readSurfaceSelection(root.current)
    if (!selection) throw new Error('请先在预览中选择文字')
    const blocks = Array.from(root.current!.querySelectorAll('h1,h2,h3,h4,h5,h6,p,pre,td,th')).filter(block =>
      block.closest('[hidden],[aria-hidden="true"]') === null)
    const block = (node: Node) => Math.max(0, blocks.findIndex(item => item.contains(node))) + 1
    const sourceSpan = markdownSourceSpan(content, selection.range)
    const [result, section] = await Promise.all([
      selectedText(selection.text, selection.start, selection.end, 'markdown',
        block(selection.range.startContainer), block(selection.range.endContainer)),
      markdownSection(root.current!, selection.range)
    ])
    return { ...result, target: { ...result.target, sourceSpan, section }, check: () => {
      const current = root.current && readSurfaceSelection(root.current)
      if (!current || current.start !== selection.start || current.end !== selection.end) throw new Error('文字选区已变化')
    } }
  })
  return <>
    <FileReferenceAction {...quote} add={add} />
    {quote.enabled && <style>{highlight.css}</style>}
    <div ref={root}><Markdown content={content} documentPlugins={documentPlugins} documentRehypePlugins={documentRehypePlugins} /></div>
  </>
}
