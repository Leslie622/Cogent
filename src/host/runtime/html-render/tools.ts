/**
 * 模型直调的两个可视化工具（对话内 HTML 可视化）。
 *
 * `html_preview` 在 execute 内完成全部工作；`html_render` 的 execute 只暂存候选，最终确认在 afterToolCall 的
 * settle、持久发布在转录提交之后。两个工具都是 model-only：页面工具与嵌套调用无法借 executeTool 绕过最终确认。
 * 工具只读：不改用户源文件，文件读取仍走既有来源授权（kind 为 read，计划模式可用）。
 */
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { JsonValue } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { HTML_PREVIEW_TOOL_NAME, HTML_RENDER_LIMITS, HTML_RENDER_TOOL_NAME } from '../../../protocol'
import { HTML_PREVIEW_DESCRIPTION, HTML_RENDER_DESCRIPTION, formatHtmlPreviewReport } from '../prompts/tools'
import type { HtmlRenderLibraryCatalog } from './libraries'
import type { HtmlRenderCaller, HtmlRenderInput, HtmlRenderService, HtmlPreviewInput } from './service'

const pageInput = {
  html: Type.Optional(Type.String({ maxLength: HTML_RENDER_LIMITS.inlineUnits })),
  path: Type.Optional(Type.String({ minLength: 1, maxLength: 32768 }))
}
const previewParameters = Type.Object({
  ...pageInput,
  width: Type.Optional(Type.Integer({ minimum: HTML_RENDER_LIMITS.minWidth, maximum: HTML_RENDER_LIMITS.maxWidth })),
  appearance: Type.Optional(Type.Union([Type.Literal('light'), Type.Literal('dark')])),
  offsetY: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 }))
})
const renderParameters = Type.Object({
  ...pageInput,
  title: Type.String({ minLength: 1, maxLength: HTML_RENDER_LIMITS.titleUnits }),
  height: Type.Optional(Type.Integer({ minimum: HTML_RENDER_LIMITS.minHint, maximum: HTML_RENDER_LIMITS.maxHint }))
})

export interface HtmlRenderToolPorts {
  service: Pick<HtmlRenderService, 'preview' | 'stage'>
  /** 每次调用现算：回合身份与文件来源随当轮运行取，cwd 取工具上下文 */
  caller: (cwd: string) => HtmlRenderCaller
}

/** 模型侧声明，说明里的随包图表库清单取自装载后的目录；上下文明细估算与请求里的 toolsAdded 同源。 */
export function htmlRenderToolDeclarations(catalog: Pick<HtmlRenderLibraryCatalog, 'describe' | 'libraries'>): Array<{ name: string; description: string; parameters: unknown }> {
  const libraries = catalog.libraries.length > 0
    ? `\n随包图表库（script 的 src 只认这些地址）：\n${catalog.describe()}`
    : '\n随包图表库当前不可用：图表请直接手写内联 SVG 或 Canvas。'
  return [
    { name: HTML_PREVIEW_TOOL_NAME, description: HTML_PREVIEW_DESCRIPTION + libraries, parameters: previewParameters },
    { name: HTML_RENDER_TOOL_NAME, description: HTML_RENDER_DESCRIPTION + libraries, parameters: renderParameters }
  ]
}

/** 页面点名了清单外的图表库时，把可用写法一并告诉模型。 */
function libraryHint(catalog: Pick<HtmlRenderLibraryCatalog, 'describe' | 'libraries'>, issues: readonly string[]): string {
  if (!issues.some((issue) => issue.includes('改用随包图表库'))) return ''
  return catalog.libraries.length > 0 ? `\n可用图表库：\n${catalog.describe()}` : '\n随包图表库当前不可用：图表请直接手写内联 SVG 或 Canvas。'
}

export function createHtmlRenderTools(ports: HtmlRenderToolPorts, catalog: Pick<HtmlRenderLibraryCatalog, 'describe' | 'libraries'>): ToolDefinition[] {
  return [
    defineTool({
      name: HTML_PREVIEW_TOOL_NAME,
      label: '预览 HTML',
      description: htmlRenderToolDeclarations(catalog)[0].description,
      parameters: previewParameters,
      exposure: 'model-only',
      async execute(_callId, params: HtmlPreviewInput, signal, _update, ctx): Promise<AgentToolResult> {
        const outcome = await ports.service.preview(ports.caller(ctx.cwd), params, signal)
        return {
          content: [
            ...(outcome.image !== undefined ? [{ type: 'image' as const, data: outcome.image.data, mimeType: outcome.image.mimeType }] : []),
            { type: 'text', text: formatHtmlPreviewReport(outcome.report) + libraryHint(catalog, outcome.report.issues) }
          ],
          // details 进转录与日志：按 JSON 值落盘，不带类实例
          details: { htmlPreview: JSON.parse(JSON.stringify(outcome.report)) as JsonValue }
        }
      }
    }),
    defineTool({
      name: HTML_RENDER_TOOL_NAME,
      label: '发布 HTML',
      description: htmlRenderToolDeclarations(catalog)[1].description,
      parameters: renderParameters,
      exposure: 'model-only',
      // 这里只是候选：完整扩展链确认后由 settle 换成带持久引用的回执，转录提交后才投影到对话
      async execute(callId, params: HtmlRenderInput, signal, _update, ctx): Promise<AgentToolResult> {
        await ports.service.stage(ports.caller(ctx.cwd), callId, params, signal)
        return { content: [{ type: 'text', text: '可视化已准备好，等待最终确认。' }], details: {} }
      }
    })
  ]
}
