/** 桌面展示租约与执行器回执的 RPC 入口：参数在这里收窄一次，归属、持久引用与文档代次由服务核对。只经受信 stdio 到达。 */
import { z } from 'zod'
import { HTML_RENDER_DEFAULT_THEMES, type HtmlRenderTheme, readHtmlRenderTheme } from '../../../shared/html-render/theme'
import type { HtmlRenderService } from './service'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const acquire = z.object({
  windowId: z.number().int().nonnegative(),
  docGen: z.number().int().nonnegative(),
  sessionId: id,
  renderId: z.uuid()
})
const release = z.object({ leaseId: z.uuid() })
const document = z.object({ windowId: z.number().int().nonnegative(), docGen: z.number().int().nonnegative() })

export function htmlRenderHandlers(service: HtmlRenderService, viewerTheme: { current?: HtmlRenderTheme } = {}): Array<[string, (raw: unknown) => unknown]> {
  return [
    ['htmlRenders.acquire', (raw) => service.acquire(acquire.parse(raw))],
    // 幂等：文档代次结束已撤销过的租约，Main 迟到的释放不算错误
    ['htmlRenders.release', (raw) => { service.release(release.parse(raw).leaseId); return { ok: true as const } }],
    ['htmlRenders.releaseDocument', (raw) => { const params = document.parse(raw); return { released: service.releaseDocument(params.windowId, params.docGen) } }],
    // 查看器登记的主题只收变量清单内的名字与安全字符；此后预览与测量按它出图
    ['htmlRenders.setTheme', (raw) => { viewerTheme.current = readHtmlRenderTheme(raw, HTML_RENDER_DEFAULT_THEMES.light); return { ok: true as const } }],
    ['html.preview.result', (raw) => service.bridge.acceptPreview(raw)],
    ['html.measure.result', (raw) => service.bridge.acceptMeasure(raw)]
  ]
}
