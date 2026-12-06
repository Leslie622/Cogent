/**
 * 会话提示词兼容出口。
 * 提示词正本已归口至 `./prompts/`（系统前缀、回合动态段、提醒封装、宿主工具描述）；
 * 本文件只保留既有导入路径。上下文窗口的 7 类拆分由 `runtime/context/` 负责，
 * 旧的 6 维 `estimateContext` 已退役（2026-12-05，协议 5）。
 */
export {
  buildSystemPrompt,
  permissionSectionText,
  planModeSectionText,
  readGitBranch
} from '../prompts'

export interface ToolDeclLike {
  name: string
  description?: string
  parameters?: unknown
}
