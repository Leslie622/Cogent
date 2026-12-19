/**
 * IPC 注册中心：每个域一个文件（session / agent / approval / settings…），
 * 入口统一挂载，保持 main 入口干净。
 * 新增域：shared/ipc.ts 加契约 → ipc/ 下加文件 → 在此挂载一行。
 */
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
import { registerWorkspaceContextIpc } from './workspace-context'
import { registerSettingsIpc } from './settings'
import { registerStorageIpc } from './storage'
import { registerAttachmentIpc } from './attachments'
import { registerSkillsIpc } from './skills'
import { registerAgentsIpc } from './agents'
import { registerPluginsIpc } from './plugins'
import { registerMcpAppsIpc } from './mcp-apps'
import { registerHtmlRenderIpc } from './html-render'
import { registerFileIpc } from './files'
import { registerFileViewsIpc } from './file-views'
import { registerBrowserIpc } from './browser'
import { createFileViewPreviewSource } from '../file-views/preview'

import type { IpcDeps } from './context'
import type { AppStatus } from '../../../shared/ipc'
export type { IpcDeps } from './context'

export function registerIpc(deps: IpcDeps, store: CredentialStore, restart: () => Promise<AppStatus>, signal: AbortSignal): void {
  registerAppIpc(deps.host, restart)
  registerWindowIpc()
  registerConsoleIpc()
  registerEmbeddedIpc()
  registerGuestIpc(deps)
  registerEngineIpc(deps, signal)
  registerApprovalIpc(deps)
  registerCredentialsIpc(deps.host, store)
  registerCustomProvidersIpc(deps.host)
  registerWorkspaceIpc(deps)
  registerWorkspaceContextIpc(deps, signal)
  registerSettingsIpc()
  registerStorageIpc()
  registerAttachmentIpc(deps)
  registerSkillsIpc(deps)
  registerAgentsIpc(deps)
  registerPluginsIpc(deps)
  if (deps.mcpApps !== undefined) registerMcpAppsIpc(deps, deps.mcpApps)
  if (deps.htmlRender !== undefined) registerHtmlRenderIpc(deps, deps.htmlRender)
  registerFileIpc(deps)
  registerFileViewsIpc(deps, signal)
  registerBrowserIpc({ ...deps, resolveBrowserPreview: (source, selectedRoot) => createFileViewPreviewSource(deps, source.leaseId, selectedRoot) })
}
