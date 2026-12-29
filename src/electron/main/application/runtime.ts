/** 可复用业务装配：不持有 app、托盘、单实例锁和宿主退出权。 */
import { app } from 'electron'
import { storageRoot } from '../storage-root'
import { checkCurrentCaller, guardSubframeNavigation } from '../ipc/trusted'
import { resolveEngineNode } from '../host/runtime'
import { rendererFontDirs, resolveExistingBundledSkillsDir, resolveExistingBundledPluginsDir, resolveExistingHtmlRenderDir, resolveExistingRuntimeResourcesDir, resolveUnpackedMainEntry } from '../app-paths'
import { RuntimeToolchainManager, resolveHostToolchainEnv } from '../toolchain-manager'
import { HostManager, type ImSessionSource } from '../host/manager'
import { CredentialStore } from '../credentials/store'
import { McpCredentialStore } from '../credentials/mcp-store'
import { McpAppsSandbox } from '../sandbox-protocol'
import { StaticHtmlPrinter } from '../office/static-print'
import { HtmlRenderExecutor } from '../html-render/executor'
import { HtmlRenderFonts } from '../html-render/fonts'
import { installDocumentProtocol } from '../document-protocol'
import { registerIpc } from '../ipc'
import { createHtmlRenderDisplay } from '../ipc/html-render'
import { registerMcpIpc } from '../ipc/mcp'
import { registerNotifyIpc } from '../notifications'
import { hardenWebviewAttachment } from '../webview-policy'
import { clearMcpAccessFile, refreshMcpAccessFile, watchMcpAccessSettings } from '../host/mcp-access'
import { desktopInstance, inDesktopInstance } from './context'
import { runShutdownSteps } from '../../../node/shutdown'
import { nativeWindow, type IpcDeps } from '../ipc/context'
import { ApplicationHostLifecycle } from './host-lifecycle'
import { HTML_RENDER_PLUGIN_SCHEME, HTML_RENDER_SCHEME } from '../../../protocol'
import { sharedBrowserSettings } from '../browser/settings'
import { sharedExternalBrowserManager } from '../browser/external/manager'
import type { Im3PageRegistry } from '../browser/im3/discovery'

export function createApplicationRuntime(options: Pick<IpcDeps, 'getWindow' | 'getNativeWindow'> & {
  imSession?: ImSessionSource
  im3Browser?: Im3PageRegistry
}): {
  host: HostManager
  start(): Promise<void>
  restart(): Promise<ReturnType<HostManager['getStatus']>>
  replaceDevelopmentEntry(entry: string, worker: string): Promise<void>
  revoke(): void
  dispose(): Promise<void>
} {
  const instance = desktopInstance()
  const lifetime = new AbortController()
  const revoked = (): void => lifetime.abort()
  instance?.signal.addEventListener('abort', revoked, { once: true })
  if (instance?.signal.aborted) lifetime.abort()
  const credentials = new CredentialStore()
  const mcpCredentials = new McpCredentialStore()
  try { credentials.assertAvailable() } catch (error) { credentials.noteStartupError((error as Error).message); console.error('[main] credential store unavailable:', error) }
  const runtimeResources = resolveExistingRuntimeResourcesDir()
  const toolchain = new RuntimeToolchainManager(storageRoot(), runtimeResources)
  const host = new HostManager({
    signal: lifetime.signal,
    entryPath: resolveUnpackedMainEntry('host.js'), nodeBin: resolveEngineNode(), handshakeTimeoutMs: 60000,
    beforeSend: checkCurrentCaller,
    env: { ...resolveHostToolchainEnv(runtimeResources, resolveUnpackedMainEntry('office-worker.js'), toolchain.activeRoot),
      COGENT_DESKTOP_USER_DATA: instance?.desktopUserData ?? app.getPath('userData'),
      ...(instance ? { COGENT_HOME: instance.dataRoot } : {}) },
    readCredentials: () => inDesktopInstance(instance, () => credentials.readAll()),
    readMcpCredentials: () => inDesktopInstance(instance, () => mcpCredentials.readAll()),
    bundledSkillsDir: resolveExistingBundledSkillsDir() ?? undefined,
    bundledPluginsDir: resolveExistingBundledPluginsDir() ?? undefined,
    htmlRenderDir: resolveExistingHtmlRenderDir() ?? undefined,
    enableHttpRpc: true,
    imSession: options.imSession,
    im3BrowserAvailable: options.im3Browser !== undefined,
    readIm3BrowserEnabled: () => options.im3Browser !== undefined && inDesktopInstance(instance, () => {
      const settings = sharedBrowserSettings()
      return settings.aiControl() && settings.im3Browser()
    }),
  })
  const unsubscribeIm = options.imSession?.subscribe(snapshot => host.updateImSession(snapshot))
  const printer = new StaticHtmlPrinter()
  host.setOfficePrintSink((event, generation) => {
    if (event.method === 'office.print.cancel') { printer.cancel(event.params.requestId); return }
    void printer.print(event.params).then(
      pdfBase64 => host.confirmOfficePrint({ requestId: event.params.requestId, pdfBase64 }, generation),
      error => host.confirmOfficePrint({ requestId: event.params.requestId, error: String(error).slice(0, 2000) }, generation)
    ).catch(error => console.error('[office] 打印确认失败:', error))
  })
  const sandbox = new McpAppsSandbox(params => inDesktopInstance(instance, () => host.request('mcpApps.readResource', params)))
  const htmlRenderScheme = instance ? HTML_RENDER_PLUGIN_SCHEME : HTML_RENDER_SCHEME
  const htmlRenderFonts = new HtmlRenderFonts(rendererFontDirs())
  const htmlRender = createHtmlRenderDisplay(host, htmlRenderFonts, htmlRenderScheme)
  const handleRender = htmlRender.handler()
  sandbox.install(instance ? request => htmlRender.matches(request.url) ? handleRender(request) : undefined : undefined)
  const uninstallHtmlRender = instance ? undefined : htmlRender.install()
  const removeHtmlNavigationGuard = guardSubframeNavigation((navigation, contents) => {
    if (!htmlRender.matches(navigation.url) && !htmlRender.matches(navigation.frameUrl)) return undefined
    return !lifetime.signal.aborted && htmlRender.navigationAllowed(navigation, contents.id)
  })
  const htmlRenderExecutor = new HtmlRenderExecutor(host, htmlRenderFonts, {}, htmlRenderScheme)
  host.setHtmlRenderSink((event, generation) => htmlRenderExecutor.handle(event, generation))
  installDocumentProtocol()
  let stopWatch: (() => void | Promise<void>) | undefined
  const lifecycle = new ApplicationHostLifecycle(host, lifetime, async () => {
    await stopWatch?.()
    if (lifetime.signal.aborted) return
    stopWatch = watchMcpAccessSettings(host, lifetime.signal)
    await refreshMcpAccessFile(host, lifetime.signal)
  })
  const restart = async (): Promise<ReturnType<HostManager['getStatus']>> => {
    await lifecycle.restart()
    return host.getStatus()
  }
  const externalBrowser = sharedExternalBrowserManager({
    userData: instance?.desktopUserData ?? app.getPath('userData'),
    channel: app.isPackaged ? 'stable' : 'dev',
    getProtectedPorts: () => { const port = host.getHttpPort(); return port === undefined ? [] : [port] }
  })
  registerIpc({ ...options, host, mcpApps: sandbox, htmlRender, im3Browser: options.im3Browser, externalBrowser }, credentials, restart, lifetime.signal)
  registerMcpIpc(host, mcpCredentials)
  registerNotifyIpc({ getWindow: () => nativeWindow(options) })
  hardenWebviewAttachment()
  let stopping: Promise<void> | undefined
  return {
    host,
    start: () => inDesktopInstance(instance, () => lifecycle.start()),
    restart: () => inDesktopInstance(instance, restart),
    replaceDevelopmentEntry: (entry, worker) => inDesktopInstance(instance, () => lifecycle.replaceDevelopmentEntry(entry, worker)),
    revoke: () => lifecycle.revoke(),
    dispose() {
      lifecycle.revoke()
      stopping ??= inDesktopInstance(instance, () => runShutdownSteps([
        // 先排空/终止 Host，使握手、凭据和设置刷新中的 RPC 必然结算，再等它们的 owner。
        { name: 'Host', close: () => lifecycle.dispose() },
        { name: 'MCP 设置监听', close: async () => { await stopWatch?.() } },
        { name: '静态打印', close: () => printer.dispose() },
        { name: 'HTML 可视化执行器', close: () => htmlRenderExecutor.dispose() },
        { name: 'HTML 展示授权', close: () => htmlRender.dispose() },
        { name: 'HTML 展示协议', close: () => { uninstallHtmlRender?.(); removeHtmlNavigationGuard() } },
        { name: '外部浏览器桥', close: () => externalBrowser.dispose() },
        { name: 'IM 会话订阅', close: () => { unsubscribeIm?.() } },
        { name: 'MCP 入口', close: clearMcpAccessFile },
        { name: '实例撤销监听', close: () => { instance?.signal.removeEventListener('abort', revoked) } }
      ])).catch(error => { stopping = undefined; throw error })
      return stopping
    },
  }
}
