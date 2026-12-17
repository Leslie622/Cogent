/** 预览组件、随包图表和受控字体的许可随渲染层一起构建，供独立版和 IM3 分发。 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

const sources = [
  ['zcode/LICENSE', 'licenses/file-preview/Zcode-LICENSE'],
  ['zcode/来源说明.md', 'licenses/file-preview/补丁来源说明.md'],
  ['duke-sheets/LICENSE', 'licenses/file-preview/duke-sheets-LICENSE'],
  ...[
    ['@pierre/diffs', 'LICENSE.md'], ['@pierre/diffs/node_modules/shiki', 'LICENSE'],
    ['docx-preview', 'LICENSE'], ['@extend-ai/react-xlsx', 'LICENSE'],
    ['@extend-ai/react-docx', 'LICENSE'], ['@aiden0z/pptx-renderer', 'LICENSE'],
    ['react-pdf', 'LICENSE'], ['pdfjs-dist', 'LICENSE'],
    ['@streamdown/math', 'LICENSE'], ['@streamdown/mermaid', 'LICENSE'],
    ['katex', 'LICENSE'], ['mermaid', 'LICENSE']
  ].map(([name, file]) => [`${name}/${file}`, `node_modules/${name}/${file}`])
]

export function previewLicenses(): Plugin {
  return {
    name: 'cogent-preview-licenses',
    generateBundle() {
      for (const [name, source] of sources) this.emitFile({ type: 'asset', fileName: `licenses/file-preview/${name}`, source: readFileSync(resolve(source)) })
      for (const fileName of readdirSync(resolve('licenses/html-render'))) {
        const file = `licenses/html-render/${fileName}`
        this.emitFile({ type: 'asset', fileName: file, source: readFileSync(resolve(file)) })
      }
      for (const fileName of ['LICENSE-HarmonyOS-Sans.txt', 'LICENSE-Inter.txt', 'OFL.txt']) {
        const source = readFileSync(resolve('src/renderer/src/assets/fonts', fileName))
        this.emitFile({ type: 'asset', fileName: `licenses/fonts/${fileName}`, source })
      }
    }
  }
}
