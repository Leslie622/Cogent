/** RPC 域路由的装配依赖；每域用 Pick 声明自己实际消费的服务。 */
import type { KernelNotifier } from '../kernel/contract'
import type { CredentialRegistry } from '../runtime/credentials'
import type { FileViewsService } from '../runtime/file-views/service'
import type { FileService } from '../runtime/files/reader'
import type { McpAppsOwner } from '../runtime/mcp/apps-owner'
import type { McpRuntimeManager } from '../runtime/mcp/runtime'
import type { PluginStore } from '../runtime/plugins/store'
import type { ProjectRegistry } from '../runtime/project'
import type { SessionManager } from '../runtime/session/manager'
import type { AgentRegistry } from '../runtime/subagents/registry'
import type { SkillStore } from '../runtime/skills/store'

export interface RuntimeRpcContext {
  sessions: SessionManager
  projects: ProjectRegistry
  credentials: CredentialRegistry
  fileViews: FileViewsService
  files: FileService
  getEventWatermark: () => number
  mcpApps: McpAppsOwner
  mcpRuntime: McpRuntimeManager
  pluginStore: PluginStore
  skillStore: SkillStore
  agentRegistry: AgentRegistry
  notify: KernelNotifier
  applyRuntimeKey: (providerId: string, apiKey?: string) => Promise<void>
  STORAGE_ROOT: string
}
