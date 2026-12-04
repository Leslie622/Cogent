/** 文件 Markdown 复用正文管线并启用数学/图表；图表测量不参与外壳布局。 */
import { createMathPlugin } from '@streamdown/math'
import { createMermaidPlugin } from '@streamdown/mermaid'
import mermaid from 'mermaid'
import 'katex/dist/katex.min.css'
import { Markdown } from '@/components/agent/markdown'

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

export default function DocumentMarkdown({ content }: { content: string }) {
  return <Markdown content={content} documentPlugins={documentPlugins} />
}
