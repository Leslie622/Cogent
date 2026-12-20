/** 文件 Markdown 复用正文管线并启用数学/图表；图表测量不参与外壳布局。预览态不提供新增引用入口，仅保留历史引用回跳高亮。 */
import { createMathPlugin } from '@streamdown/math'
import { createMermaidPlugin } from '@streamdown/mermaid'
import mermaid from 'mermaid'
import 'katex/dist/katex.min.css'
import { Markdown } from '@/components/agent/markdown'
import { useRef } from 'react'
import { useFileReference } from '../references/file-reference-context'
import { readTextSurface } from '../references/dom-text'
import { findQuotedText, findRelatedText } from '../references/text-reference'
import { useTextHighlight } from '../references/use-text-highlight'
import { markdownSection, markdownSourcePositions } from '../references/markdown-source'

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
  return <>
    {quote.enabled && <style>{highlight.css}</style>}
    <div ref={root}><Markdown content={content} documentPlugins={documentPlugins} documentRehypePlugins={documentRehypePlugins} /></div>
  </>
}
