/**
 * IPC 注册中心：每个域一个文件（session / agent / approval / settings…），
 * 入口统一挂载，保持 main 入口干净。
 * 新增域：shared/ipc.ts 加契约 → ipc/ 下加文件 → 在此挂载一行。
 */
import type { BrowserWindow } from 'electron'
import type { HostManager } from '../host/manager'
import type { CredentialStore } from '../credentials/store'
import { registerAppIpc } from './app'
import { registerWindowIpc } from './window'
import { registerConsoleIpc } from './console'
import { registerEmbeddedIpc } from './embedded'
import { registerGuestIpc } from './guest'
import { registerEngineIpc } from './engine'
import { registerApprovalIpc } from './approval'
import { registerCredentialsIpc } from './credentials'
import { registerCustomProvidersIpc } from './custom-providers'
import { registerWorkspaceIpc } from './workspace'
import { registerSettingsIpc } from './settings'
import { registerStorageIpc } from './storage'
import { registerAttachmentIpc } from './attachments'
import { registerSkillsIpc } from './skills'
import { registerPluginsIpc } from './plugins'
import { registerRuntimeToolchainIpc } from './runtime-toolchain'
import type { RuntimeToolchainManager } from '../runtime-toolchain'
import { registerMcpAppsIpc } from './mcp-apps'
import type { McpAppsSandbox } from '../sandbox-protocol'
import { registerFileIpc } from './files'
import { registerFileViewsIpc } from './file-views'
import { registerBrowserIpc } from './browser'
import { createFileViewPreviewSource } from '../file-views/preview'

export interface IpcDeps {
  host: HostManager
  /** 主窗口引用（窗口域外的零星转发用；事件转发已广播化，见 ipc/engine.ts） */
  getWindow: () => BrowserWindow | null
  /** MCP Apps 沙箱（协议源 + 实例登记；缺省 = 未装配，相关 IPC 不注册） */
  mcpApps?: McpAppsSandbox
  runtimeToolchain?: RuntimeToolchainManager
}

export function registerIpc(deps: IpcDeps, store: CredentialStore): void {
  registerAppIpc(deps.host)
  registerWindowIpc()
  registerConsoleIpc()
  registerEmbeddedIpc()
  registerGuestIpc(deps)
  registerEngineIpc(deps)
  registerApprovalIpc(deps)
  registerCredentialsIpc(deps.host, store)
  registerCustomProvidersIpc(deps.host)
  registerWorkspaceIpc(deps)
  registerSettingsIpc()
  registerStorageIpc()
  registerAttachmentIpc(deps)
  registerSkillsIpc(deps)
  registerPluginsIpc(deps)
  if (deps.runtimeToolchain !== undefined) registerRuntimeToolchainIpc(deps, deps.runtimeToolchain)
  if (deps.mcpApps !== undefined) registerMcpAppsIpc(deps, deps.mcpApps)
  registerFileIpc(deps)
  registerFileViewsIpc(deps)
  registerBrowserIpc({ ...deps, resolveBrowserPreview: (source, selectedRoot) => createFileViewPreviewSource(deps, source.leaseId, selectedRoot) })
}
