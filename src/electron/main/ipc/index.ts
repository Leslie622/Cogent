/**
 * IPC 注册中心：每个域一个文件（session / agent / approval / settings…），
 * 入口统一挂载，保持 main 入口干净。
 * 新增域：shared/ipc.ts 加契约 → ipc/ 下加文件 → 在此挂载一行。
 */
import { app } from 'electron'
import type { CredentialStore } from '../credentials/store'
import { sharedExternalBrowserManager } from '../browser/external/manager'
import { desktopInstance } from '../application/context'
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
  const externalBrowser = deps.externalBrowser ?? sharedExternalBrowserManager({
    userData: desktopInstance()?.desktopUserData ?? app.getPath('userData'),
    channel: app.isPackaged ? 'stable' : 'dev',
    getProtectedPorts: () => { const port = deps.host.getHttpPort(); return port === undefined ? [] : [port] }
  })
  const ipcDeps: IpcDeps = { ...deps, externalBrowser }
  registerAppIpc(ipcDeps.host, restart)
  registerWindowIpc()
  registerConsoleIpc()
  registerEmbeddedIpc()
  registerGuestIpc(ipcDeps)
  registerEngineIpc(ipcDeps, signal)
  registerApprovalIpc(ipcDeps)
  registerCredentialsIpc(ipcDeps.host, store)
  registerCustomProvidersIpc(ipcDeps.host)
  registerWorkspaceIpc(ipcDeps)
  registerWorkspaceContextIpc(ipcDeps, signal)
  registerSettingsIpc()
  registerStorageIpc()
  registerAttachmentIpc(ipcDeps)
  registerSkillsIpc(ipcDeps)
  registerAgentsIpc(ipcDeps)
  registerPluginsIpc(ipcDeps)
  if (ipcDeps.mcpApps !== undefined) registerMcpAppsIpc(ipcDeps, ipcDeps.mcpApps)
  if (ipcDeps.htmlRender !== undefined) registerHtmlRenderIpc(ipcDeps, ipcDeps.htmlRender)
  registerFileIpc(ipcDeps)
  registerFileViewsIpc(ipcDeps, signal)
  registerBrowserIpc({ ...ipcDeps, resolveBrowserPreview: (source, selectedRoot) => createFileViewPreviewSource(ipcDeps, source.leaseId, selectedRoot) })
}
