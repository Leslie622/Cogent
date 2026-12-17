/**
 * 主窗口内容安全策略（P0-04）。生产主文档由 `loadFile` 以 `file://` 加载，CSP 必须随文档本身在解析期生效：
 * 以 `<meta http-equiv>` 写在 `<head>` 最前，内联启动脚本按 SHA-256 精确放行；开发态 Vite HMR 与
 * react-refresh 预载是内联模块脚本，另给只放宽脚本与 WebSocket 的开发策略。Electron 40.9.3 实测
 * `webRequest.onHeadersReceived` 对 `file://` 也会触发并能注入 CSP 头，但 meta 不依赖该运行时行为，故只用 meta。
 *
 * 来源约定：脚本/样式/字体/Worker 只来自应用自身（`'self'`，对 `file://` 文档即同方案资源）；
 * 用户文件经 Host 租约桥 `http://127.0.0.1:<随机端口>`、`blob:` 与 `data:` 到达，提示音走 `cogent-sound:`，
 * MCP Apps 使用 `cogent-sandbox:`。可视化块在独立版使用 `cogent-html:`，在 IM3 使用沙箱协议下的可视化专用域名。
 * 任何第三方网页内容都在 webview/iframe 里，不进入主文档。
 */
import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'
import { officePreviewCsp } from '../../src/shared/office-preview-csp'
import { HTML_RENDER_PLUGIN_DOMAIN, HTML_RENDER_PLUGIN_SCHEME, HTML_RENDER_SCHEME, MCP_APPS_SANDBOX_SCHEME } from '../../src/protocol'

export interface ContentSecurityPolicyOptions {
  /** 构建产物中无 `src` 的内联脚本原文（与浏览器对 textContent 的哈希口径一致）。 */
  readonly inlineScripts: readonly string[]
  /** 开发态：放行 Vite 注入的内联模块脚本与任意 HMR WebSocket。 */
  readonly dev?: boolean
}

const INLINE_SCRIPT = /<script(?=[^>]*>)(?![^>]*\ssrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi

/** 与 HTML 解析器一致：输入流先把 CRLF/CR 归一为 LF，再取 `<script>` 与 `</script>` 之间的原文（script 为原始文本，不解码实体）。 */
export function collectInlineScripts(html: string): string[] {
  return [...html.replaceAll('\r\n', '\n').replaceAll('\r', '\n').matchAll(INLINE_SCRIPT)].map(match => match[1])
}

export function contentSecurityPolicy({ inlineScripts, dev = false }: ContentSecurityPolicyOptions): string {
  const directives: string[] = ["default-src 'self'"]
  if (dev) {
    directives.push("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'", "connect-src 'self' data: blob: ws: http://127.0.0.1:* cogent-sound:")
  } else {
    const hashes = inlineScripts.map(script => `'sha256-${createHash('sha256').update(script).digest('base64')}'`)
    directives.push(`script-src 'self' 'wasm-unsafe-eval'${hashes.length > 0 ? ' ' + hashes.join(' ') : ''}`, "connect-src 'self' data: blob: http://127.0.0.1:* cogent-sound:")
  }
  directives.push(
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: http://127.0.0.1:* ${HTML_RENDER_SCHEME}: ${HTML_RENDER_PLUGIN_SCHEME}://*.${HTML_RENDER_PLUGIN_DOMAIN}`,
    "font-src 'self' data: blob:",
    "media-src 'self' data: blob: http://127.0.0.1:* cogent-sound:",
    "worker-src 'self' blob:",
    `frame-src ${MCP_APPS_SANDBOX_SCHEME}: ${HTML_RENDER_SCHEME}: cogent-document:${dev ? ' http://127.0.0.1:* http://localhost:*' : ''}`,
    "object-src 'none'",
    "base-uri 'self'"
  )
  return directives.join('; ')
}

export function cspMetaTag(policy: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="${policy.replaceAll('"', '&quot;')}">`
}

export function rendererCsp(): Plugin {
  return {
    name: 'cogent-renderer-csp',
    transformIndexHtml: {
      order: 'post',
      handler(html, context) {
        const dev = context.bundle === undefined
        const filename = (context as { filename?: string }).filename
        if (filename !== undefined && filename.endsWith('office-preview.html')) {
          const code = dev ? 'http://localhost:* http://127.0.0.1:*' : 'cogent-document:'
          const policy = officePreviewCsp({ code, dev })
          if (!/<head[^>]*>/i.test(html)) throw new Error('Office入口缺少<head>，无法写入CSP')
          const meta = cspMetaTag(policy)
          return /<meta[^>]*charset\s*=/i.test(html) ? html.replace(/<meta[^>]*charset\s*=[^>]*>/i, tag => tag + meta) : html.replace(/<head[^>]*>/i, tag => tag + meta)
        }
        const policy = contentSecurityPolicy({ inlineScripts: dev ? [] : collectInlineScripts(html), dev })
        // 紧随编码声明（若有）：先让解析器确定编码，再在任何脚本、样式与外链之前生效。
        if (!/<head[^>]*>/i.test(html)) throw new Error('renderer index.html 缺少 <head>，无法写入 CSP')
        const meta = cspMetaTag(policy)
        if (/<meta[^>]*charset\s*=/i.test(html)) return html.replace(/<meta[^>]*charset\s*=[^>]*>/i, tag => `${tag}\n    ${meta}`)
        return html.replace(/<head[^>]*>/i, tag => `${tag}\n    ${meta}`)
      }
    }
  }
}
