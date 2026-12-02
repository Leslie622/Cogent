/** 工具结果只在明确要求定位时改变焦点；viewId 必须匹配当前会话的 Host 实例。 */
import { useWorkspaceStore } from '@/stores/workspace'
export function revealToolResult(sessionId: string, result: { isError?: boolean; structuredContent?: unknown }): boolean {
  const content = result.structuredContent
  if (result.isError === true || typeof content !== 'object' || content === null) return false
  const reveal = content as { reveal?: unknown; viewId?: unknown; anchor?: unknown }
  return reveal.reveal === true && typeof reveal.viewId === 'string' && useWorkspaceStore.getState().revealMcpApp(sessionId, reveal.viewId, typeof reveal.anchor === 'string' ? reveal.anchor : '')
}
