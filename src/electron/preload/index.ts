import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { initialPresentation } from '../../shared/presentation'
import { createHostBridge } from './host-bridge'
import { createImBridge } from './im-bridge'
import type { CogentApi } from '../../shared/cogent-api'
import type { EngineEvent, EngineMethod, EngineMethodParams, EngineMethodResult } from '../../shared/renderer-contracts'
import { MCP_IPC, type McpShellApi } from '../../shared/mcp-ipc'
import type { FileActionRequest } from '../../shared/files'
import type { AttachmentChunk, AttachmentRef, DirectoryOwner, NativeAttachmentSelection } from '../../shared/attachments'
import { FILE_VIEWS_CHANNEL, type FileViewMethods } from '../../shared/file-views'
import { BROWSER_CHANNEL, type BrowserMethods, type BrowserEvent } from '../../shared/browser'
import {
  IPC,
  type AppStatus,
  type ApiKeyStatus,
  type CredentialsStatus,
  type NotifyKind,
  type NotifyToastPayload,
  type RendererSettingsPatch,
  type SettingsFile,
  type StorageUsageResult,
  type WindowCloseAnswer,
  type DirectoryOpenTarget
} from '../../shared/ipc'
import type {
  CustomProviderDef,
  ProviderOverrideDef,
  SecretRespondAnswer,
  SessionSummary
} from '../../protocol'

/** 引擎事件帧：RpcEvent（method + params），renderer 侧按 method 分发 */
type EngineEventFrame = EngineEvent

/** custom-providers IPC 的载荷（定义不含 key —— key 走 credentials 单独管理） */
type CustomProvidersPayload = { providers: CustomProviderDef[]; overrides: ProviderOverrideDef[] }

/**
 * renderer 与主进程之间的唯一通道。
 * 规则（docs/约定.md）：只暴露显式白名单方法，禁止转发任意 channel；
 * 暴露的 API 形状即 CogentApi，renderer 侧类型由此导出。
 */
const presentation = initialPresentation(process.argv)
const hostBridge = createHostBridge(ipcRenderer, presentation)
const mainImDocument = process.isMainFrame && process.argv.some(arg => arg === '--im3-plugin-view-role=main')
const mainStandalone = process.isMainFrame && process.argv.includes('--cogent-main-document') && presentation.mode === 'standalone'
const imBridge = mainImDocument || mainStandalone ? createImBridge(ipcRenderer, mainImDocument) : undefined
void imBridge?.synchronize().catch(() => console.error('[preload] IM 账号状态读取失败'))
void hostBridge.synchronize().catch(error => console.error('[preload] 宿主呈现状态读取失败:', error))
// preload 由 node tsconfig 检查；Electron 的隔离世界在运行时提供 DOM 事件入口。
const preloadWindow = globalThis as unknown as { addEventListener(type: 'unload', listener: () => void, options: { once: boolean }): void }
preloadWindow.addEventListener('unload', () => { hostBridge.dispose(); imBridge?.dispose() }, { once: true })
const api = {
  host: hostBridge.api,
  ...(imBridge && { im: imBridge.api }),
  mcp: {
    probe: params => ipcRenderer.invoke(MCP_IPC.probe, params),
    elicitationRespond: params => ipcRenderer.invoke(MCP_IPC.elicitationRespond, params),
    detectExternalConfigs: (selectedPaths?: string[]) => ipcRenderer.invoke(MCP_IPC.detectExternalConfigs, selectedPaths),
    openUrl: (url: string) => ipcRenderer.invoke(MCP_IPC.openUrl, url)
  } satisfies McpShellApi,
  fileViewsRequest: <M extends keyof FileViewMethods>(method: M, params: FileViewMethods[M]['params']): Promise<FileViewMethods[M]['result']> => ipcRenderer.invoke(FILE_VIEWS_CHANNEL, { method, params }),
  browserRequest: <M extends keyof BrowserMethods>(method: M, params: BrowserMethods[M]['params']): Promise<BrowserMethods[M]['result']> => ipcRenderer.invoke(BROWSER_CHANNEL.request, { method, params }),
  onBrowserEvent: (callback: (event: BrowserEvent) => void): (() => void) => {
    const listener = (_event: unknown, event: BrowserEvent): void => callback(event)
    ipcRenderer.on(BROWSER_CHANNEL.event, listener)
    return () => ipcRenderer.removeListener(BROWSER_CHANNEL.event, listener)
  },
  fileAction: (request: FileActionRequest): Promise<{ canceled: boolean }> => ipcRenderer.invoke(IPC.filesAction, request),
  configureFileEditor: (): Promise<{ canceled: boolean }> => ipcRenderer.invoke(IPC.filesConfigureEditor),
  pickAttachments: (draftId: string): Promise<NativeAttachmentSelection[]> => ipcRenderer.invoke(IPC.attachmentsPick, draftId),
  pickAttachmentDirectory: (draftId: string): Promise<NativeAttachmentSelection[]> => ipcRenderer.invoke(IPC.attachmentsPickDirectory, draftId),
  clipboardFiles: (draftId: string): Promise<NativeAttachmentSelection[]> => ipcRenderer.invoke(IPC.attachmentsClipboard, draftId),
  attachmentFromFile: (draftId: string, file: File): Promise<NativeAttachmentSelection | null> => {
    // 原生 API 校验真实 File；不能把 renderer 自报字符串当成拖入/粘贴来源。
    const path = webUtils.getPathForFile(file)
    return path === '' ? Promise.resolve(null) : ipcRenderer.invoke(IPC.attachmentsFromFile, { draftId, path })
  },
  importAttachmentSelection: (draftId: string, selectionId: string, operationId: string): Promise<AttachmentRef> => ipcRenderer.invoke(IPC.attachmentsImportSelection, { draftId, selectionId, operationId }),
  releaseAttachmentSelection: (draftId: string, selectionId: string): Promise<void> => ipcRenderer.invoke(IPC.attachmentsReleaseSelection, { draftId, selectionId }),
  openAttachmentDirectory: (id: string, owner: DirectoryOwner): Promise<string | null> => ipcRenderer.invoke(IPC.attachmentsOpenDirectory, { id, owner }),
  attachmentPreview: (id: string, thumbnail: boolean): Promise<string> => ipcRenderer.invoke(IPC.attachmentsPreview, { id, thumbnail }),
  attachmentRead: (id: string, offset: number, length: number): Promise<AttachmentChunk> => ipcRenderer.invoke(IPC.attachmentsRead, { id, offset, length }),
  attachmentAction: (id: string, action: 'reveal' | 'save'): Promise<{ canceled: boolean }> => ipcRenderer.invoke(IPC.attachmentsAction, { id, action }),
  /** 选择本地目录或 .zip 导入技能（主进程弹窗选源后直调 Host） */
  importSkills: (params: {
    scope: 'user' | 'project'
    cwd?: string
    kind: 'directory' | 'zip'
    overwrite?: boolean
  }): Promise<{ canceled: boolean; imported: string[]; skipped: string[] }> =>
    ipcRenderer.invoke(IPC.skillsImport, params),
  /** 选择保存路径导出单枚技能为 .zip */
  exportSkill: (params: {
    scope: 'user' | 'project' | 'bundled'
    cwd?: string
    name: string
  }): Promise<{ canceled: boolean }> => ipcRenderer.invoke(IPC.skillsExport, params),
  /** 经 Host 核验路径后在系统文件管理器中打开技能目录 */
  revealSkillDir: (params: {
    scope: 'user' | 'project' | 'bundled'
    cwd?: string
    name: string
  }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.skillsReveal, params),
  /** 子智能体定义目录（不带 cwd = 用户目录；带 cwd = 该项目的 .cogent/agents）：Host 核验后由主进程打开 */
  revealAgentDir: (params?: { cwd?: string }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.agentsReveal, params),
  /** 选择插件目录或 .zip 安装（主进程弹窗选源后直调 Host plugins.install） */
  installPlugin: (params: { kind: 'directory' | 'zip' }): Promise<{ canceled: boolean; pluginId: string; storageKey: string; version?: string; skills: string[]; agents?: string[]; mcpServers: string[]; diagnostics: import('../../protocol').PluginDiagnostic[] }> =>
    ipcRenderer.invoke(IPC.pluginsInstall, params),
  /** 经 Host 核验路径后在系统文件管理器中打开插件目录 */
  revealPluginDir: (params: { pluginId: string; cwd?: string }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.pluginsReveal, params),
  /** MCP Apps 宿主（插件座 §5.3）：prepare 由 Main 校验窗口/文档代次并独占 token；其余按 instanceId 定向 */
  mcpApps: {
    capture: (params: { instanceId: string; purpose?: 'office-reference'; rect: { x: number; y: number; width: number; height: number } }): Promise<{ data: string; mimeType: 'image/png' }> => ipcRenderer.invoke(IPC.mcpAppsCapture, params),
    cancel: (params: { instanceId: string; requestId: string }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.mcpAppsCancel, params),
    prepare: (params: { projectId?: string; sessionId: string; serverName: string; resourceUri: string; launchMode: 'tool-result' | 'surface' | 'file-route'; pluginId?: string; surfaceId?: string; fileLeaseId?: string; toolInput?: Record<string, unknown> }): Promise<import('../../shared/ipc').McpAppsOpenPanel> =>
      ipcRenderer.invoke(IPC.mcpAppsPrepare, params),
    close: (params: { instanceId: string; reason?: 'tab-close' | 'reload' | 'disable' | 'rebind' | 'host-shutdown' }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.mcpAppsClose, params),
    bindDraft: (params: { instanceId: string; sessionId: string }): Promise<{ ok: true; generation: number }> => ipcRenderer.invoke(IPC.mcpAppsBindDraft, params),
    callTool: (params: { instanceId: string; toolName: string; args: Record<string, unknown>; requestId?: string }): Promise<{ content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }> => ipcRenderer.invoke(IPC.mcpAppsCallTool, params),
    readResource: (params: { instanceId: string; uri: string }): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }> => ipcRenderer.invoke(IPC.mcpAppsReadResource, params),
    pageToolsSync: (params: { instanceId: string; tools: Array<import('../../shared/ipc').McpAppsPageTool> }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.mcpAppsPageToolsSync, params),
    pageToolRespond: (params: { instanceId: string; requestId: string; result?: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }; error?: string }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.mcpAppsPageToolRespond, params),
    /** Main → renderer：按实例归属窗口定向转发的 mcpApps.* 事件（RpcEvent 帧） */
    onEvent: (callback: (event: { method: string; params: Record<string, unknown>; sequence?: number }) => void): (() => void) => {
      const listener = (_event: unknown, frame: { method: string; params: Record<string, unknown>; sequence?: number }): void => callback(frame)
      ipcRenderer.on(IPC.mcpAppsEvent, listener)
      return () => ipcRenderer.removeListener(IPC.mcpAppsEvent, listener)
    }
  },
  /** 对话内 HTML 可视化：全部经 Main 校验窗口/文档代次；renderer 只拿临时展示授权 URL，页面字节不经过这里 */
  htmlRender: {
    acquire: (params: { sessionId: string; renderId: string; theme: import('../../shared/ipc').HtmlRenderThemeWire }): Promise<import('../../shared/ipc').HtmlRenderView> =>
      ipcRenderer.invoke(IPC.htmlRenderAcquire, params),
    release: (params: { leaseId: string }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.htmlRenderRelease, params),
    source: (params: { leaseId: string }): Promise<{ html: string; sha256: string }> => ipcRenderer.invoke(IPC.htmlRenderSource, params),
    exportHtml: (params: { leaseId: string }): Promise<{ canceled: boolean; path?: string }> => ipcRenderer.invoke(IPC.htmlRenderExport, params),
    openLink: (params: { leaseId: string; url: string }): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.htmlRenderOpenLink, params),
    setTheme: (params: import('../../shared/ipc').HtmlRenderThemeWire): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.htmlRenderTheme, params),
    /** Main → renderer：某份展示文档的 frame 已不在原页面上，展示块据此重新装载 */
    onLost: (callback: (event: import('../../shared/ipc').HtmlRenderLost) => void): (() => void) => {
      const listener = (_event: unknown, frame: import('../../shared/ipc').HtmlRenderLost): void => callback(frame)
      ipcRenderer.on(IPC.htmlRenderLost, listener)
      return () => ipcRenderer.removeListener(IPC.htmlRenderLost, listener)
    }
  },
  /** 查询 Agent 引擎服务连接状态（诊断） */
  restartHost: (): Promise<AppStatus> => ipcRenderer.invoke(IPC.appRestart),
  getStatus: (): Promise<AppStatus> => ipcRenderer.invoke(IPC.appStatus),

  /** 引擎方法代理：method 名受 ipc/engine.ts 白名单收窄，载荷类型由 ProtocolMethods 约束 */
  engineRequest: <M extends EngineMethod>(
    method: M,
    params: EngineMethodParams[M]
  ): Promise<EngineMethodResult[M]> => ipcRenderer.invoke(IPC.engineRequest, { method, params }),
  browserControl: {
    subscribe: receive => {
      const listener = (_event: Electron.IpcRendererEvent, notice: import('../../shared/browser/control').ControlNotice) => receive(notice)
      ipcRenderer.on(IPC.browserControlNotice, listener)
      return () => ipcRenderer.removeListener(IPC.browserControlNotice, listener)
    },
    respond: response => ipcRenderer.invoke(IPC.browserControlResponse, response)
  },
  browserSettings: {
    get: () => ipcRenderer.invoke(IPC.browserSettingsGet),
    set: patch => ipcRenderer.invoke(IPC.browserSettingsSet, patch),
    onChanged: callback => {
      const listener = (_event: unknown, snapshot: import('../../shared/ipc').BrowserSettingsSnapshot): void => callback(snapshot)
      ipcRenderer.on(IPC.browserSettingsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.browserSettingsChanged, listener)
    }
  },
  externalBrowser: {
    status: () => ipcRenderer.invoke(IPC.externalBrowserStatus),
    connect: browser => ipcRenderer.invoke(IPC.externalBrowserConnect, { browser }),
    disconnect: (installId, revoke) => ipcRenderer.invoke(IPC.externalBrowserDisconnect, { installId, revoke }),
    setAlias: (installId, alias) => ipcRenderer.invoke(IPC.externalBrowserSetAlias, { installId, alias }),
    selectProfile: (browser, installId) => ipcRenderer.invoke(IPC.externalBrowserSelectProfile, { browser, installId }),
    addEndpoint: (label, url) => ipcRenderer.invoke(IPC.externalBrowserAddEndpoint, { label, url }),
    removeEndpoint: id => ipcRenderer.invoke(IPC.externalBrowserRemoveEndpoint, { id }),
    addIsolated: (label, browser) => ipcRenderer.invoke(IPC.externalBrowserAddIsolated, { label, browser }),
    launchIsolated: id => ipcRenderer.invoke(IPC.externalBrowserLaunchIsolated, { id }),
    removeIsolated: id => ipcRenderer.invoke(IPC.externalBrowserRemoveIsolated, { id }),
    setCustomPath: (browser, path) => ipcRenderer.invoke(IPC.externalBrowserSetCustomPath, { browser, path }),
    openExtensionDir: () => ipcRenderer.invoke(IPC.externalBrowserOpenExtDir)
  },
  im3Pages: {
    list: params => ipcRenderer.invoke(IPC.im3PagesList, params ?? {}),
    present: page => ipcRenderer.invoke(IPC.im3PagesPresent, { page })
  },
  workspaceContext: {
    submit: params => ipcRenderer.invoke(IPC.desktopSubmit, params),
    submission: params => ipcRenderer.invoke(IPC.desktopSubmission, params),
    onStatusRequest: callback => {
      const listener = (_event: unknown, request: import('../../protocol').WorkspaceStatusRequest, visible: boolean | 'unknown'): void => callback(request, visible)
      ipcRenderer.on(IPC.workspaceStatusRequest, listener)
      return () => ipcRenderer.removeListener(IPC.workspaceStatusRequest, listener)
    },
    statusResult: result => ipcRenderer.invoke(IPC.workspaceStatusResult, result)
  },

  /** 订阅引擎事件流（run/message/tool/approval 各域事件），返回取消订阅函数 */
  onEngineEvent: (callback: (event: EngineEventFrame) => void): (() => void) => {
    const listener = (_event: unknown, frame: EngineEventFrame): void => callback(frame)
    ipcRenderer.on(IPC.engineEvent, listener)
    return () => ipcRenderer.removeListener(IPC.engineEvent, listener)
  },

  /** 审批裁决（专属通道，不经 engineRequest 通用代理 —— 安全边界独立成路）：
      允许/拒绝引擎挂起中的写类工具调用；options.message = 拒绝附言（「告诉模型
      接下来怎么做」），options.always = 'workspace' 落工作区级始终允许规则，
      options.switchMode = 「允许，并切换为」（切会话模式 + 记项目默认，
      result.summary = 切换后的会话摘要） */
  respondApproval: (
    requestId: string,
    approved: boolean,
    options?: { message?: string; always?: 'workspace'; switchMode?: 'auto' | 'autonomous'; mcpAlways?: 'tool' | 'server-readonly' }
  ): Promise<{ ok: true; summary?: SessionSummary }> =>
    ipcRenderer.invoke(IPC.approvalRespond, { requestId, approved, ...options }),

  /** 回答挂起中的 ask_user（交互座 4c-2；respondApproval 同款专属通道）：
      answers 按问题序，元素 = 选项 label / 自由输入（多选问题 = string[]） */
  respondQuestion: (
    requestId: string,
    answers: Array<string | string[]>
  ): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.questionRespond, { requestId, answers }),

  /** 裁决挂起中的 submit_plan（交互座 4c-3；同款专属通道）：批准 = 关计划
      开关（权限档不动），拒绝可附 message 反馈（进工具结果给模型修订）；
      result.summary = 批准后的会话摘要 */
  respondPlan: (
    requestId: string,
    approved: boolean,
    options?: { message?: string }
  ): Promise<{ ok: true; summary?: SessionSummary }> =>
    ipcRenderer.invoke(IPC.planRespond, { requestId, approved, ...options }),

  /** 保存或拒绝挂起中的私密凭据卡（通用凭据请求；专属通道，不通用代理） */
  respondSecret: (requestId: string, answer: SecretRespondAnswer): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.secretRespond, { requestId, ...answer }),

  /** 写入 API key：safeStorage 落盘 + 推给引擎内存（key 明文只此一路出 renderer） */
  setApiKey: (providerId: string, apiKey: string): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.credentialsSet, { providerId, apiKey }),

  /** 删除单条 API key（壳侧落盘移除 + 引擎内存表移除；清 key 的正路） */
  removeApiKey: (providerId: string): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.credentialsRemove, { providerId }),

  /** 读单个 provider 的 key 明文（设置页全量回显用；无记录返回空串） */
  getApiKey: (providerId: string): Promise<string> =>
    ipcRenderer.invoke(IPC.credentialsGet, { providerId }),

  /** 查询 key 配置状态（只回 providerId + keyConfigured 布尔位） */
  setHostedSearch: (providerId: string, revision: string, enabled: boolean): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.credentialsHostedSearch, { providerId, revision, enabled }),
  listApiKeys: (): Promise<ApiKeyStatus[]> => ipcRenderer.invoke(IPC.credentialsList),

  /** 凭据链路健康状态（启动期降级的 UI 呈现源；error 为 null = 健康） */
  getCredentialsStatus: (): Promise<CredentialsStatus> => ipcRenderer.invoke(IPC.credentialsStatus),

  /** 读自定义 provider 定义（含内置 provider 的 baseUrl 覆盖） */
  getCustomProviders: (): Promise<CustomProvidersPayload> => ipcRenderer.invoke(IPC.customProvidersGet),

  /** 全量写自定义 provider 定义（落盘 + 引擎 running 时推 sync） */
  setCustomProviders: (providers: CustomProvidersPayload['providers'], overrides: CustomProvidersPayload['overrides']): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.customProvidersSet, { providers, overrides }),

  /** 读会话级偏好（选中模型/思考力度）；形状见 shared/ipc.ts 的 SettingsFile */
  getSettings: (): Promise<SettingsFile> => ipcRenderer.invoke(IPC.settingsGet),
  /** 写会话级偏好（字段合并） */
  saveSettings: (partial: RendererSettingsPatch): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.settingsSave, partial),
  /** 扫描存储根统计占用（设置页·存储分区）；根路径 + 顶层条目字节数 */
  getStorageUsage: (): Promise<StorageUsageResult> => ipcRenderer.invoke(IPC.storageUsage),
  /** 打开（或聚焦已开的）运行时控制台窗口 */
  openConsole: (): Promise<void> => ipcRenderer.invoke(IPC.consoleOpen),
  /** 打开（或聚焦已开的）内嵌页面 demo 窗口（webview 容器，阶段 3a） */
  openEmbedded: (): Promise<void> => ipcRenderer.invoke(IPC.embeddedOpen),

  /** 弹系统目录选择框（创建项目用）；用户取消返回 null */
  pickDirectory: (): Promise<string | null> => ipcRenderer.invoke(IPC.workspacePickDirectory),

  /** 系统默认程序打开路径/目录（目录 = 资源管理器）；成功 null，失败错误串 */
  openPath: (target: DirectoryOpenTarget): Promise<string | null> => ipcRenderer.invoke(IPC.shellOpenPath, target),

  /** 窗口控制（自绘 header 专用，白名单动作） */
  minimizeWindow: (): Promise<void> => ipcRenderer.invoke(IPC.windowMinimize),
  toggleMaximizeWindow: (): Promise<void> => ipcRenderer.invoke(IPC.windowMaximizeToggle),
  closeWindow: (): Promise<void> => ipcRenderer.invoke(IPC.windowClose),
  /** 订阅「关闭窗口时」询问要求（closeBehavior=ask 的关窗弹窗触发） */
  onAskClose: (callback: () => void): (() => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(IPC.windowAskClose, listener)
    return () => ipcRenderer.removeListener(IPC.windowAskClose, listener)
  },
  /** 询问弹窗裁决回传（cancel = 用户取消，仅复位询问态） */
  confirmClose: (answer: WindowCloseAnswer): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.windowConfirmClose, answer),
  /** 弹系统 toast（条件判定在 renderer，main 只展示；Linux 不支持时 ok:false） */
  notifyToast: (payload: NotifyToastPayload): Promise<{ ok: true } | { ok: false; reason: 'unsupported' }> =>
    ipcRenderer.invoke(IPC.notifyToast, payload),
  /** 选自定义声音文件（拷进 sounds/ 落字段，返回文件名；取消返回 null） */
  pickSoundFile: (kind: NotifyKind): Promise<string | null> =>
    ipcRenderer.invoke(IPC.soundPickFile, kind),
  /** 清除自定义声音文件（恢复内置提示音） */
  clearSoundFile: (kind: NotifyKind): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.soundClearFile, kind),
  /** 打开系统通知设置页（Linux 未注册本通道，renderer 按 platform 隐藏入口） */
  openNotificationSettings: (): Promise<void> => ipcRenderer.invoke(IPC.openNotificationSettings),
  /** 查系统通知开关快照（Windows 注册表；false = 系统层已关，null = 未知/默认开） */
  getSystemNotifyStatus: (): Promise<{ enabled: boolean | null }> =>
    ipcRenderer.invoke(IPC.notifySystemStatus),
  /** 运行平台（'win32' | 'darwin' | 'linux'；平台分支 UI 的判定源） */
  platform: process.platform,
  /** 主窗口是否启用了系统半透明材质（仅 Win11 22H2+、开启硬件加速且 GPU 合成实际启用；其余平台与子窗口均为 false） */
  backdropSupported: process.argv.includes('--cogent-backdrop=1'),
  /** 订阅最大化状态变化（自绘 header 的最大化/还原图标切换） */
  onWindowState: (callback: (isMaximized: boolean) => void): (() => void) => {
    const listener = (_event: unknown, isMaximized: boolean): void => callback(isMaximized)
    ipcRenderer.on(IPC.windowState, listener)
    return () => ipcRenderer.removeListener(IPC.windowState, listener)
  }
} as const satisfies CogentApi

export type { CogentApi }

contextBridge.exposeInMainWorld('cogent', api)
