/** 模型直调的两个可视化工具、RPC 入口与工具摘要：说明、模型侧回执、暂存语义与参数收窄。 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { HTML_PREVIEW_TOOL_NAME, HTML_RENDER_TOOL_NAME } from '../../../../src/protocol'
import { HtmlRenderLibraryCatalog } from '../../../../src/host/runtime/html-render/libraries'
import { createHtmlRenderTools, htmlRenderToolDeclarations } from '../../../../src/host/runtime/html-render/tools'
import { htmlRenderHandlers } from '../../../../src/host/runtime/html-render/handlers'
import { HTML_PREVIEW_DESCRIPTION, HTML_RENDER_DESCRIPTION, formatHtmlPreviewReport, formatHtmlRenderReceipt, type HtmlPreviewReport } from '../../../../src/host/runtime/prompts/tools'
import { HTML_RENDER_DEFAULT_THEMES } from '../../../../src/shared/html-render/theme'
import { toolDeclarations, toolMeta } from '../../../../src/host/runtime/tool-meta'

const CDN = 'https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js'
const library = { name: 'echarts', version: '6.1.0', urls: [CDN], script: 'window.echarts = {}', bridges: [] }
const catalog = new HtmlRenderLibraryCatalog([library], [])
const report: HtmlPreviewReport = { width: 728, contentHeight: 1800.4, capturedTop: 0, capturedHeight: 1500, truncated: true, issues: [], console: [{ level: 'log', text: 'ready' }, { level: 'error', text: 'boom' }], consoleDropped: 3, imageAttached: true }
const callerOf = (cwd: string) => ({ sessionId: 's1', rootSessionId: 's1', files: { sessionId: 's1', turnId: 't1' }, cwd, seesImages: true })
const ctx = (cwd: string) => ({ cwd }) as never

describe('html-render/工具说明', () => {
  it('两个工具都是 model-only；说明带上随包图表库的写法，没有库时明说', () => {
    const [preview, render] = htmlRenderToolDeclarations(catalog)
    expect(preview).toMatchObject({ name: HTML_PREVIEW_TOOL_NAME, description: HTML_PREVIEW_DESCRIPTION + `\n随包图表库（script 的 src 只认这些地址）：\necharts 6.1.0：<script src="${CDN}"></script>` })
    expect(render).toMatchObject({ name: HTML_RENDER_TOOL_NAME, description: HTML_RENDER_DESCRIPTION + `\n随包图表库（script 的 src 只认这些地址）：\necharts 6.1.0：<script src="${CDN}"></script>` })
    expect(htmlRenderToolDeclarations(HtmlRenderLibraryCatalog.empty).map((tool) => tool.description.at(-1))).toEqual(['。', '。'])
    expect(htmlRenderToolDeclarations(HtmlRenderLibraryCatalog.empty)[0].description).toContain('随包图表库当前不可用：图表请直接手写内联 SVG 或 Canvas。')
    // 页面规则写明用主题变量与可访问标签
    expect(HTML_PREVIEW_DESCRIPTION).toContain('--chart-1')
    expect(HTML_PREVIEW_DESCRIPTION).toContain('--content-size')
    expect(HTML_PREVIEW_DESCRIPTION).toContain('可访问标签')
    // 真壳实测出来的写法：画布取色走主题桥、明暗切换靠事件与 light-dark、截图等页面不再变化
    expect(HTML_PREVIEW_DESCRIPTION).toContain('window.cogentTheme.get("--chart-1")')
    expect(HTML_PREVIEW_DESCRIPTION).toContain('cogent:themechange')
    expect(HTML_PREVIEW_DESCRIPTION).toContain('不要用 prefers-color-scheme')
    // 展示实例的页面根是透明的，直接融进对话的底：页面自己铺根底色会显出一块矩形（真壳阅读检查实测）
    expect(HTML_PREVIEW_DESCRIPTION).toContain('不要给 html、body 或 :root 设背景色、背景图或 color-scheme')
    expect(HTML_PREVIEW_DESCRIPTION).toContain('截图等页面不再变化才拍')
    expect(HTML_RENDER_DESCRIPTION).not.toContain('截图等页面不再变化才拍')
    // 库的随包桥接怎么用由清单说了算：用法跟在库的后面
    const themed = new HtmlRenderLibraryCatalog([{ ...library, bridges: [{ script: 'x', usage: '随包主题 cogent：图表用 echarts.initCogent(el, () => option)。' }] }], [])
    for (const tool of htmlRenderToolDeclarations(themed)) expect(tool.description).toContain(`<script src="${CDN}"></script>\n  随包主题 cogent：图表用 echarts.initCogent(el, () => option)。`)
    // 上下文明细与请求里的 toolsAdded 同源
    expect(toolDeclarations(htmlRenderToolDeclarations(catalog)).map((tool) => tool.name)).toEqual(expect.arrayContaining([HTML_PREVIEW_TOOL_NAME, HTML_RENDER_TOOL_NAME]))
  })
})

describe('html-render/工具执行', () => {
  it('html_preview 在 execute 内完成：截图只回给模型，文字是几何与资源回执，details 留报告', async () => {
    const preview = vi.fn().mockResolvedValue({ image: { data: 'cG5n', mimeType: 'image/png' as const }, report })
    const caller = vi.fn(callerOf)
    const tools = createHtmlRenderTools({ service: { preview, stage: vi.fn() }, caller }, catalog)
    expect(tools.map((tool) => [tool.name, tool.exposure])).toEqual([[HTML_PREVIEW_TOOL_NAME, 'model-only'], [HTML_RENDER_TOOL_NAME, 'model-only']])
    const signal = new AbortController().signal
    const result = await tools[0].execute('call-1', { html: '<p>x</p>', width: 600 }, signal, undefined, ctx('D:\\work'))
    expect(preview).toHaveBeenCalledExactlyOnceWith(callerOf('D:\\work'), { html: '<p>x</p>', width: 600 }, signal)
    expect(caller).toHaveBeenCalledExactlyOnceWith('D:\\work')
    expect(result.content).toEqual([{ type: 'image', data: 'cG5n', mimeType: 'image/png' }, { type: 'text', text: formatHtmlPreviewReport(report) }])
    expect(result.details).toEqual({ htmlPreview: report })
    // 页面点名了清单外的图表库：把可用写法一并告诉模型；没有随包库时改成手写 SVG 或 Canvas
    const previewText = async (outcome: HtmlPreviewReport, libraries: HtmlRenderLibraryCatalog) => {
      const tools = createHtmlRenderTools({ service: { preview: vi.fn().mockResolvedValue({ report: outcome }), stage: vi.fn() }, caller }, libraries)
      return ((await tools[0].execute('call-2', {}, undefined, undefined, ctx('/w'))).content as Array<{ text?: string }>)[0].text
    }
    const missingLibrary: HtmlPreviewReport = { ...report, imageAttached: false, imageNote: '执行器没有返回截图', issues: ['外部脚本 https://cdn.example.com/d3.js：请内联脚本，或改用随包图表库'] }
    const hinted = await previewText(missingLibrary, catalog)
    expect(hinted).toContain(`\n可用图表库：\necharts 6.1.0：<script src="${CDN}"></script>`)
    expect(hinted).toContain('未附截图：执行器没有返回截图。')
    expect(hinted).toContain('其中 error 1 条，另有 3 条未列出')
    expect(await previewText({ ...report, issues: ['相邻模块 ./d3.js：请内联脚本，或改用随包图表库'] }, HtmlRenderLibraryCatalog.empty)).toContain('\n随包图表库当前不可用：图表请直接手写内联 SVG 或 Canvas。')
  })

  it('html_render 的 execute 只暂存候选：不带引用，不声称已发布', async () => {
    const stage = vi.fn().mockResolvedValue(undefined)
    const tools = createHtmlRenderTools({ service: { preview: vi.fn(), stage }, caller: callerOf }, catalog)
    const signal = new AbortController().signal
    const result = await tools[1].execute('call-9', { html: '<p>x</p>', title: '季度销量', height: 500 }, signal, undefined, ctx('/w'))
    expect(stage).toHaveBeenCalledExactlyOnceWith(callerOf('/w'), 'call-9', { html: '<p>x</p>', title: '季度销量', height: 500 }, signal)
    expect(result).toEqual({ content: [{ type: 'text', text: '可视化已准备好，等待最终确认。' }], details: {} })
    // 暂存失败（页面不合规、超预算）原样抛给模型
    stage.mockRejectedValueOnce(new Error('页面使用了依赖视口高度的单位 100vh：请改成固定像素高度，或让内容自然撑开'))
    await expect(tools[1].execute('call-10', { html: '<p>x</p>', title: 'x' }, undefined, undefined, ctx('/w'))).rejects.toThrow('依赖视口高度的单位')
  })
})

describe('html-render/RPC 入口', () => {
  function setup() {
    const service = {
      acquire: vi.fn((params: unknown) => Promise.resolve({ leaseId: 'lease-1', params })),
      release: vi.fn(),
      releaseDocument: vi.fn(() => 2),
      bridge: { acceptPreview: vi.fn(() => ({ accepted: true })), acceptMeasure: vi.fn(() => ({ accepted: false })) }
    }
    const viewer: { current?: unknown } = {}
    const handlers = Object.fromEntries(htmlRenderHandlers(service as never, viewer as never))
    return { service, viewer, handlers }
  }
  const acquireParams = () => ({ windowId: 1, docGen: 0, sessionId: 'root-session', renderId: randomUUID() })

  it('只经受信 stdio 到达的六个入口；参数在这里收窄一次', async () => {
    const { service, handlers } = setup()
    expect(Object.keys(handlers).sort()).toEqual(['html.measure.result', 'html.preview.result', 'htmlRenders.acquire', 'htmlRenders.release', 'htmlRenders.releaseDocument', 'htmlRenders.setTheme'])
    const params = acquireParams()
    expect(await handlers['htmlRenders.acquire'](params)).toMatchObject({ leaseId: 'lease-1' })
    expect(service.acquire).toHaveBeenCalledExactlyOnceWith(params)
    for (const bad of [{ ...params, renderId: 'not-a-uuid' }, { ...params, windowId: -1 }, { ...params, docGen: 1.5 }, { ...params, sessionId: '../x' }, { ...params, sessionId: '' }, null, 'x']) {
      expect(() => handlers['htmlRenders.acquire'](bad), JSON.stringify(bad)).toThrow()
    }
    expect(await handlers['htmlRenders.release']({ leaseId: randomUUID() })).toEqual({ ok: true })
    expect(service.release).toHaveBeenCalledOnce()
    expect(() => handlers['htmlRenders.release']({ leaseId: 'x' })).toThrow()
    expect(await handlers['htmlRenders.releaseDocument']({ windowId: 1, docGen: 0 })).toEqual({ released: 2 })
    expect(service.releaseDocument).toHaveBeenCalledExactlyOnceWith(1, 0)
    expect(() => handlers['htmlRenders.releaseDocument']({ windowId: -1, docGen: 0 })).toThrow()
    // 执行器回执原样交给桥：入口不替桥核对 requestId 与形状
    const previewId = randomUUID(), measureId = randomUUID()
    expect(await handlers['html.preview.result']({ requestId: previewId })).toEqual({ accepted: true })
    expect(await handlers['html.measure.result']({ requestId: measureId })).toEqual({ accepted: false })
    expect(service.bridge.acceptPreview).toHaveBeenCalledExactlyOnceWith({ requestId: previewId })
    expect(service.bridge.acceptMeasure).toHaveBeenCalledExactlyOnceWith({ requestId: measureId })
  })

  it('查看器登记的主题只收变量清单内的名字与安全字符，缺项按缺省主题补齐', () => {
    const { service, viewer, handlers } = setup()
    void service
    expect(handlers['htmlRenders.setTheme']({ appearance: 'dark', variables: { '--background': 'red', '--unknown': 'x', '--foreground': 'blue;color:', '--chart-1': 'oklch(0.7 0.18 293.5)' } })).toEqual({ ok: true })
    expect(viewer.current).toEqual({ appearance: 'dark', variables: { ...HTML_RENDER_DEFAULT_THEMES.dark.variables, '--background': 'red', '--chart-1': 'oklch(0.7 0.18 293.5)' } })
    expect(handlers['htmlRenders.setTheme']('nonsense')).toEqual({ ok: true })
    expect(viewer.current).toEqual(HTML_RENDER_DEFAULT_THEMES.light)
  })
})

describe('html-render/回执与摘要', () => {
  it('预览回执不回灌页面：几何、截取范围、资源与控制台', () => {
    expect(formatHtmlPreviewReport(report)).toBe(
      '视口 728px，页面内容高 1800px；截图覆盖 0–1500px，未到页面底部：可带 offsetY 分段查看。\n资源齐全，没有缺失或不支持的依赖。\n控制台（其中 error 1 条，另有 3 条未列出）：\n- [log] ready\n- [error] boom'
    )
    expect(formatHtmlPreviewReport({ ...report, truncated: false, imageAttached: false, issues: ['图片 ./a.png：缺失'], console: [], consoleDropped: 0 })).toBe(
      '视口 728px，页面内容高 1800px；截图覆盖 0–1500px。\n未附截图：当前模型不支持图片输入。以上几何与控制台仍可参考。\n缺失、被拒或不支持的资源：\n- 图片 ./a.png：缺失\n控制台没有输出。'
    )
  })

  it('发布回执只回标题与高度来源；摘要不把整页 HTML 带进历史', () => {
    expect(formatHtmlRenderReceipt('季度销量', true)).toBe('可视化「季度销量」已发布，会显示在对话里。（内部操作：不要在回复中重复粘贴页面，也不要仅凭此回执声称已做过视觉检查。）')
    expect(formatHtmlRenderReceipt('季度销量', false)).toContain('宽度测量没有完成，初始高度先按提示值显示，随后由页面自动校正。')
    const page = '<!doctype html><html><body>SECRET-PAGE-BODY</body></html>'.repeat(50)
    expect(toolMeta(HTML_PREVIEW_TOOL_NAME)).toMatchObject({ kind: 'read' })
    expect(toolMeta(HTML_PREVIEW_TOOL_NAME)?.summarize({ html: page, width: 600 })).toBe('html_preview(内联, 600px)')
    expect(toolMeta(HTML_RENDER_TOOL_NAME)?.summarize({ path: 'D:\\w\\chart.html', title: '季度销量' })).toBe('html_render(文件, 季度销量)')
    expect(toolMeta(HTML_RENDER_TOOL_NAME)?.summarize({ html: page, title: '  ' })).toBe('html_render(内联)')
    expect(toolMeta(HTML_PREVIEW_TOOL_NAME)?.summarize(null)).toBe('html_preview(内联)')
  })
})
