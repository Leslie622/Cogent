/** 主窗口 CSP：内联启动脚本按哈希放行，开发/生产分治，来源只含应用自身、回环租约桥与固定私有协议。 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { collectInlineScripts, contentSecurityPolicy, cspMetaTag, rendererCsp } from '../../scripts/build/renderer-csp'
import { officePreviewCsp } from '../../src/shared/office-preview-csp'

const indexHtml = readFileSync(resolve('src/renderer/index.html'), 'utf8')

describe('主窗口内容安全策略', () => {
  it('Office独立入口拒绝所有远程和本机文件，不能继承主窗loopback或frame权限', () => {
    const build = rendererCsp().transformIndexHtml as unknown as { handler(html: string, context: Record<string, unknown>): string }
    const html = build.handler(readFileSync(resolve('src/renderer/office-preview.html'), 'utf8'), { filename: '/renderer/office-preview.html', bundle: {} })
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("script-src cogent-document: 'wasm-unsafe-eval'")
    expect(html).toContain("frame-src 'none'")
    expect(html).toContain("form-action 'none'")
    expect(html).toContain(cspMetaTag(officePreviewCsp({ code: 'cogent-document:' })))
    expect(html).not.toMatch(/https?:|file:|unsafe-inline.*script-src/)
  })
  it('只收集无 src 的内联脚本，原文与文件一致且按解析器口径归一换行', () => {
    const scripts = collectInlineScripts(indexHtml)
    expect(scripts).toHaveLength(2)
    expect(scripts[0]).toContain("hash === '#console'")
    expect(scripts[1]).toContain('startup-shell')
    expect(collectInlineScripts('<script type="module" src="./a.js"></script><script>\r\nx\r\ny</script><script src="b.js"></script>')).toEqual(['\nx\ny'])
  })

  it('生产策略按 SHA-256 放行内联脚本，脚本来源不含 unsafe-inline 与任何远端', () => {
    const scripts = collectInlineScripts(indexHtml)
    const policy = contentSecurityPolicy({ inlineScripts: scripts })
    const scriptSrc = policy.split('; ').find(directive => directive.startsWith('script-src'))!
    expect(scriptSrc).toBe("script-src 'self' 'wasm-unsafe-eval' " + scripts.map(script => `'sha256-${createHash('sha256').update(script).digest('base64')}'`).join(' '))
    expect(scriptSrc).not.toContain('unsafe-inline')
    expect(policy).toContain("style-src 'self' 'unsafe-inline'")
    expect(policy).toContain('frame-src cogent-sandbox:')
    expect(policy).toContain("worker-src 'self' blob:")
    expect(policy).toContain("connect-src 'self' data: blob: http://127.0.0.1:* cogent-sound:")
    expect(policy).not.toMatch(/https?:\/\/(?!(?:127\.0\.0\.1|localhost):\*)/)
    expect(policy).not.toMatch(/\b(?:https|ws|wss|file):(?:\/\/|\*)/)
  })

  it('开发策略放行 Vite 内联模块脚本与 HMR WebSocket，但仍不放开远端脚本来源', () => {
    const policy = contentSecurityPolicy({ inlineScripts: [], dev: true })
    expect(policy).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'")
    expect(policy).toContain('connect-src')
    expect(policy).toContain('ws:')
    expect(policy).not.toContain('sha256-')
    expect(policy).not.toMatch(/https?:\/\/(?!(?:127\.0\.0\.1|localhost):\*)/)
  })

  it('meta 写在 <head> 最前并转义引号；缺少 <head> 时构建失败而不是静默跳过', () => {
    const build = rendererCsp().transformIndexHtml as unknown as { handler(html: string, context: Record<string, unknown>): string }
    const html = build.handler(indexHtml, { bundle: {}, chunk: {} })
    // 紧随编码声明：先让解析器确定编码，再在任何样式、脚本与外链之前生效。
    expect(html).toMatch(/^<!doctype html>[\s\S]*?<head>\r?\n    <meta charset="UTF-8" \/>\r?\n    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'sha256-/)
    const meta = html.indexOf('<meta http-equiv="Content-Security-Policy"')
    expect(meta).toBeLessThan(html.indexOf('<style>'))
    expect(meta).toBeLessThan(html.indexOf('<script>'))
    expect(meta).toBeLessThan(html.indexOf('<title>'))
    expect(build.handler('<html><head><title>x</title></head><body></body></html>', { bundle: {} })).toMatch(/<head>\r?\n    <meta http-equiv="Content-Security-Policy"[^>]*><title>x<\/title>/)
    expect((html.match(/<meta http-equiv="Content-Security-Policy"/g) ?? []).length).toBe(1)
    const dev = build.handler(indexHtml, { server: {} })
    expect(dev).toContain("'unsafe-inline'")
    expect(() => build.handler('<html><body></body></html>', { bundle: {} })).toThrow('<head>')
    expect(cspMetaTag(`default-src 'self'; script-src "x"`)).toBe('<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src &quot;x&quot;">')
  })
})
