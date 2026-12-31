import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import ts from 'typescript'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { pdfAssets } from './scripts/build/pdf-assets'
import { playwrightInjectedAsset } from './scripts/build/playwright-injected'
import { previewLicenses } from './scripts/build/preview-licenses'
import { rendererCsp } from './scripts/build/renderer-csp'

/** 合并 SDK 后仍以原包定位资源，避免图片 worker、扩展别名和包元数据指向 out/。 */
function preservePiModuleUrls(): Plugin {
  const sdkDirectory = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')))
  const renames: Readonly<Record<string, string>> = {
    __filename: '__cogentPiFilename',
    __dirname: '__cogentPiDirname'
  }
  const isSkippedIdentifier = (node: ts.Identifier): boolean => {
    const parent = node.parent
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
    if (ts.isPropertyAssignment(parent) && parent.name === node) return true
    if (ts.isMethodDeclaration(parent) && parent.name === node) return true
    if (ts.isPropertyDeclaration(parent) && parent.name === node) return true
    if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true
    if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true
    if (ts.isQualifiedName(parent) && parent.right === node) return true
    if (ts.isImportSpecifier(parent) && parent.propertyName === node) return true
    if (ts.isExportSpecifier(parent) && parent.propertyName === node) return true
    if (ts.isMetaProperty(parent)) return true
    if ((ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) && parent.label === node) return true
    return false
  }
  return {
    name: 'cogent:pi-resource-urls',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?', 1)[0]
      const modulePath = relative(sdkDirectory, cleanId).replaceAll('\\', '/')
      if (modulePath.startsWith('..') || !modulePath.endsWith('.js')) return null
      if (!code.includes('import.meta.url') && !code.includes('__filename') && !code.includes('__dirname')) return null
      // 用 TypeScript AST 定位真实语法节点，避免字符串、注释、正则或属性名被误改写。
      const sourceFile = ts.createSourceFile(cleanId, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      const replacements: Array<{ start: number; end: number; text: string }> = []
      const visit = (node: ts.Node): void => {
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isMetaProperty(node.expression) &&
          node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
          node.expression.name.text === 'meta' &&
          node.name.text === 'url'
        ) {
          replacements.push({ start: node.getStart(sourceFile), end: node.getEnd(), text: '__cogentPiModuleUrl' })
          return
        }
        if (ts.isIdentifier(node) && Object.hasOwn(renames, node.text) && !isSkippedIdentifier(node)) {
          const replacement = renames[node.text]
          const text = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? `${node.text}: ${replacement}`
            : replacement
          replacements.push({ start: node.getStart(sourceFile), end: node.getEnd(), text })
          return
        }
        ts.forEachChild(node, visit)
      }
      visit(sourceFile)
      if (replacements.length === 0) return null
      // 倒序替换保证前段字符偏移不受影响；shebang 须留在文件首行。
      let out = code
      for (let i = replacements.length - 1; i >= 0; i--) {
        const { start, end, text } = replacements[i]
        out = out.slice(0, start) + text + out.slice(end)
      }
      if (!replacements.some(item => item.text === '__cogentPiModuleUrl')) return { code: out, map: null }
      // 只解析公开入口，不执行原包入口；保留原始 URL，SDK 自己的资源加载规则不变。
      // SDK 的局部路径变量另命名，避免与 electron-vite 注入的 CJS shim 重名。
      const decl = `const __cogentPiModuleUrl = new URL(${JSON.stringify(modulePath)}, import.meta.resolve('@earendil-works/pi-coding-agent')).href;\n`
      if (out.startsWith('#!')) {
        const newline = out.indexOf('\n')
        out = newline >= 0 ? `${out.slice(0, newline + 1)}${decl}${out.slice(newline + 1)}` : `${out}\n${decl}`
      } else {
        out = decl + out
      }
      return { code: out, map: null }
    }
  }
}

const brandAppName = process.env.COGENT_APP_NAME?.trim() || 'Cogent'
const pluginBuild = process.env.COGENT_PLUGIN_BUILD === '1'
const pluginOutput = process.env.COGENT_PLUGIN_OUTPUT || 'out-plugin'
const brandStorageDir = process.env.COGENT_STORAGE_DIR?.trim() || '.cogent'
const brandDefine = {
  __COGENT_APP_NAME__: JSON.stringify(brandAppName),
  __COGENT_STORAGE_DIR__: JSON.stringify(brandStorageDir)
}

function brandHtmlTitle(name: string): Plugin {
  const escaped = name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return {
    name: 'cogent:brand-html-title',
    transformIndexHtml(html) {
      return html.replace('<title>Cogent</title>', `<title>${escaped}</title>`)
    }
  }
}

export default defineConfig({
  // main 双入口：index = Electron 主进程；host = Host（独立 Node 引擎进程）。
  // host 与主进程同管线构建（产物 out/main/host.js），但运行时由独立
  // Node 拉起（自带 resources/runtime 官方 node22，三级链见
  // src/electron/main/host/runtime.ts），与 Electron 内置 Node 无关。
  // coding-agent、TypeBox 与纯 JS 依赖合并，消除首次安装时数百个同步文件打开；
  // pi-ai、厂商 SDK、含原生/路径定位的包（pi-tui/codemode/telemetry/jiti/quickjs/photon）
  // 保持 external，沿用同一份方言懒加载缓存与原生二进制路径。资源 URL 由上方插件保留。
  // mcp = 对外 MCP Server（阶段 5a）：外部 MCP 客户端 stdio spawn 的独立
  // 入口（out/main/mcp.js），与 host 同管线同 node22 —— 不经 Electron。
  main: {
    define: brandDefine,
    plugins: [preservePiModuleUrls(), playwrightInjectedAsset()],
    build: {
      ...(pluginBuild ? { outDir: resolve(pluginOutput, 'main') } : {}),
      externalizeDeps: {
        exclude: [
          '@earendil-works/pi-coding-agent',
          'typebox',
          'zod',
          '@modelcontextprotocol/sdk',
          'hono',
          '@hono/node-server',
          'ws',
          'diff',
          'image-size',
          'ignore',
          'cross-spawn',
          'highlight.js',
          'lovely-mermaid'
        ],
        include: [
          '@earendil-works/pi-tui',
          '@earendil-works/pi-codemode',
          '@earendil-works/pi-telemetry',
          'jiti',
          'quickjs-wasi',
          '@silvia-odwyer/photon-node',
          'turndown',
          '@joplin/turndown-plugin-gfm',
          '@mixmark-io/domino'
        ]
      },
      rollupOptions: {
        preserveEntrySignatures: 'exports-only',
        input: {
          ...(pluginBuild ? { 'plugin-entry': resolve('src/electron/main/plugin/plugin-entry.ts') } : { index: resolve('src/electron/main/index.ts') }),
          host: resolve('src/host/index.ts'),
          mcp: resolve('src/host/mcp-server/main.ts'),
          'search-worker': resolve('src/host/runtime/search/worker.ts'),
          'usage-worker': resolve('src/host/runtime/usage/worker.ts'),
          'archive-worker': resolve('src/host/runtime/archive/worker.ts'),
          'attachment-worker': resolve('src/host/runtime/attachments/worker.ts'),
          'file-view-worker': resolve('src/host/runtime/file-views/scan-worker.ts'),
          'change-diff-worker': resolve('src/host/runtime/changes/diff-worker.ts'),
          'office-worker': resolve('src/host/runtime/office/worker-main.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      ...(pluginBuild ? { outDir: resolve(pluginOutput, 'preload') } : {}),
      rollupOptions: {
        // 双入口：index = 主 UI/console 宿主（sandbox:false）；guest = webview
        // 第三方页面桥（sandbox:true —— 沙箱 preload 不支持 ESM，故全段
        // 输出 CJS，index 同转 CJS 由 Electron 非沙箱 preload 兼容）
        input: {
          index: resolve('src/electron/preload/index.ts'),
          guest: resolve('src/electron/preload/guest.ts'),
          'browser-dialog': resolve('src/electron/preload/browser-dialog.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    cacheDir: resolve(pluginBuild ? 'node_modules/.vite-plugin-renderer' : 'node_modules/.vite-renderer'),
    // opaque Office iframe的模块请求Origin为null；仅开发服务器放行，生产由只读scheme提供CORS。
    server: { host: '127.0.0.1', cors: { origin: ['null', /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/] } },
    build: {
      ...(pluginBuild ? { outDir: resolve(pluginOutput, 'renderer') } : {}),
      // electron-vite 默认不压缩；压缩生产资源，保留许可注释与功能静态加载。
      minify: true,
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html'), 'office-preview': resolve('src/renderer/office-preview.html') },
        output: { comments: { legal: true } }
      }
    },
    define: brandDefine,
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react(), tailwindcss(), pdfAssets(), previewLicenses(), brandHtmlTitle(brandAppName), rendererCsp()]
  }
})
