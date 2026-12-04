/**
 * MCP Apps 渲染层公共类型与 JSON-RPC 中继工具（docs/模块/MCPApps.md）。
 * 握手由官方 AppBridge 处理，app 发 ui/initialize 并收取宿主能力；
 * app 发 tools/call / resources/read / ui/message / ui/update-model-context / notifications/tools/list_changed；
 * 宿主向 app 发 tools/call（页面工具）与 ui/notifications/tool-result。
 */
import type { McpAppsPageTool } from '@shared/ipc'

/** 解析 app 的 tools/list 结果（页面工具目录） */
export function parsePageTools(result: unknown): McpAppsPageTool[] {
  const tools = (result as { tools?: unknown } | null)?.tools
  if (!Array.isArray(tools)) return []
  return tools.flatMap((tool): McpAppsPageTool[] => {
    if (typeof tool !== 'object' || tool === null) return []
    const t = tool as Partial<McpAppsPageTool>
    const schema: unknown = t.inputSchema
    if (typeof t.name !== 'string' || typeof schema !== 'object' || schema === null || Array.isArray(schema)) return []
    return [{ name: t.name, ...(t.title !== undefined && { title: t.title }), ...(t.description !== undefined && { description: t.description }), inputSchema: schema as Record<string, unknown>, ...(t.annotations !== undefined && { annotations: t.annotations }) }]
  })
}

/** 页面工具结果 / callServerTool 结果的公共形状（与壳契约 pageToolRespond.result 一致） */
export interface ToolResultBody { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }

/** 把页面 callServerTool 的结果整理成 JSON-RPC result（content/structuredContent/isError） */
export function toolCallResultBody(result: unknown): ToolResultBody {
  const r = result as { content?: unknown; structuredContent?: unknown; isError?: boolean }
  return { content: Array.isArray(r.content) ? r.content.filter((b): b is Record<string, unknown> => typeof b === 'object' && b !== null) : [], ...(r.structuredContent !== undefined && { structuredContent: r.structuredContent }), ...(r.isError === true && { isError: true }) }
}
