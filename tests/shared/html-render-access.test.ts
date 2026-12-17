/**
 * 对话内 HTML 可视化的特权入口只走受信通道（docs/计划/对话内HTML可视化实现.md §10「协议/权限」）：
 * 展示租约与预览回执不进 renderer 通用代理、不开 HTTP/WS；预览与测量的控制帧不出网络；
 * 随工具结果外发的只有引用——没有路径、授权与页面字节。规则在 protocol/method-access.ts 与 host/http/guest-access.ts，
 * 这里按本功能的条目逐个钉住，改表时放开任何一条都会被抓到。
 */
import { describe, expect, it } from 'vitest'
import type { RpcEvent } from '../../src/protocol'
import { htmlRenderOf, httpMethodMinScope, rendererAllowedMethods } from '../../src/protocol'
import type { AuthorizationPrincipal } from '../../src/host/http/auth'
import { GuestSessionAccess } from '../../src/host/http/guest-access'

/** 只经 Main 的专属 IPC 与私有 stdio 到达的方法 */
const PRIVILEGED = ['htmlRenders.acquire', 'htmlRenders.release', 'htmlRenders.releaseDocument', 'htmlRenders.setTheme', 'html.preview.result']
/** Host 与隐藏执行器之间的控制帧 */
const DESKTOP_ONLY = ['html.preview.request', 'html.preview.cancel', 'html.measure.request', 'html.measure.cancel']
const event = (method: string, params: unknown): RpcEvent => ({ jsonrpc: '2.0', method, params })
const REFERENCE = { version: 1, renderId: '5281ccdd-de4f-4111-a9c0-c67ee339b4e8', title: '季度销量', sha256: 'a'.repeat(64), height: 378, heights: [[728, 378]] }

describe('html-render/通道', () => {
  it('特权方法不进 renderer 通用代理，也不开 HTTP/WS', () => {
    const allowed = rendererAllowedMethods()
    for (const method of PRIVILEGED) {
      expect(allowed.has(method), method).toBe(false)
      expect(httpMethodMinScope(method), method).toBeUndefined()
    }
  })

  it('预览与测量的控制帧不出网络：admin、只读、Guest 与对外委托都收不到', () => {
    const access = new GuestSessionAccess()
    const principals: AuthorizationPrincipal[] = [
      { scope: 'admin' },
      { scope: 'readonly' },
      { scope: 'write', guest: { kind: 'guest', subjectId: 'a', generation: 1 } },
      { scope: 'write', delegation: { kind: 'external-mcp', subjectId: 'mcp', generation: 1, allowWrites: true } }
    ]
    for (const principal of principals) {
      for (const method of DESKTOP_ONLY) expect(access.allowsEvent(principal, event(method, { requestId: 'r1', html: '<html>' })), method).toBe(false)
    }
  })

  it('随工具结果外发的只有引用：路径、授权与页面字节塞不进去；别的工具带同名字段不取', () => {
    expect(htmlRenderOf('html_render', { htmlRender: REFERENCE })).toEqual(REFERENCE)
    expect(htmlRenderOf('bash', { htmlRender: REFERENCE })).toBeUndefined()
    expect(htmlRenderOf('html_render', { htmlRender: { ...REFERENCE, path: 'C:/secret.html', grant: 'a'.repeat(48), html: '<html>页面字节</html>' } })).toEqual(REFERENCE)
  })
})
