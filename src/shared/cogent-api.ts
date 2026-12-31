/** 主窗/控制台preload能力的唯一类型合同；实际IPC仍由main逐项准入。 */
import type { EngineMethod, EngineMethodParams, EngineMethodResult, EngineEvent, SkillScope, PluginDiagnostic, SessionSummary, CustomProvidersPayload, AppSettingsFile } from './renderer-contracts'
import type { AttachmentChunk, AttachmentRef, DirectoryOwner, NativeAttachmentSelection } from './attachments'
import type { FileActionRequest } from './files'
import type { FileViewMethods } from './file-views'
import type { BrowserMethods, BrowserEvent } from './browser'
import type { McpShellApi } from './mcp-ipc'
import type { CogentHostApi } from './presentation'
import type { CogentImApi } from './im'
import type { AppStatus, BrowserSettingsPatch, BrowserSettingsSnapshot, ExternalBrowserStatusWire, Im3PagesListParams, Im3PagesListResult, Im3PagesPresentResult, RendererSettingsPatch, DirectoryOpenTarget, McpAppsOpenPanel, McpAppsPageTool, StorageUsageResult, NotifyToastPayload, HtmlRenderView, HtmlRenderThemeWire, HtmlRenderLost } from './ipc'
import type { AgentSubmitResult, DesktopSubmissionStatus, DesktopSubmitInput, SecretRespondAnswer, WorkspaceStatusRequest, WorkspaceStatusResult } from '../protocol'
export interface CogentApi {
  /** 新版壳提供；旧版独立壳与外部只读桥可以没有此扩展。 */
  host?: CogentHostApi
  im?: CogentImApi
  mcp: McpShellApi
  fileViewsRequest: <M extends keyof FileViewMethods>(method: M, params: FileViewMethods[M]['params']) => Promise<FileViewMethods[M]['result']>
  browserRequest: <M extends keyof BrowserMethods>(method: M, params: BrowserMethods[M]['params']) => Promise<BrowserMethods[M]['result']>
  onBrowserEvent: (callback: (event: BrowserEvent) => void) => () => void
  fileAction: (request: FileActionRequest) => Promise<{ canceled: boolean }>
  configureFileEditor: () => Promise<{ canceled: boolean }>
  pickAttachments: (draftId: string) => Promise<NativeAttachmentSelection[]>
  pickAttachmentDirectory: (draftId: string) => Promise<NativeAttachmentSelection[]>
  clipboardFiles: (draftId: string) => Promise<NativeAttachmentSelection[]>
  attachmentFromFile: (draftId: string, file: File) => Promise<NativeAttachmentSelection | null>
  importAttachmentSelection: (draftId: string, selectionId: string, operationId: string) => Promise<AttachmentRef>
  releaseAttachmentSelection: (draftId: string, selectionId: string) => Promise<void>
  openAttachmentDirectory: (id: string, owner: DirectoryOwner) => Promise<string | null>
  attachmentPreview: (id: string, thumbnail: boolean) => Promise<string>
  /** 附件预览页按受管 id 分块读原件（256 KiB/次），不传路径。 */
  attachmentRead: (id: string, offset: number, length: number) => Promise<AttachmentChunk>
  attachmentAction: (id: string, action: 'reveal' | 'save') => Promise<{ canceled: boolean }>
  importSkills: (params: {
    scope: 'user' | 'project'
    cwd?: string
    kind: 'directory' | 'zip'
    overwrite?: boolean
  }) => Promise<{ canceled: boolean; imported: string[]; skipped: string[] }>
  exportSkill: (params: {
    scope: SkillScope
    cwd?: string
    name: string
  }) => Promise<{ canceled: boolean }>
  revealSkillDir: (params: {
    scope: SkillScope
    cwd?: string
    name: string
  }) => Promise<{ ok: true }>
  /** 经 Host 核验子智能体定义目录后（不带 cwd = 用户目录；带 cwd = 该项目的 .cogent/agents），在系统文件管理器中打开（子会话座设置页） */
  revealAgentDir: (params?: { cwd?: string }) => Promise<{ ok: true }>
  installPlugin: (params: { kind: 'directory' | 'zip' }) => Promise<{ canceled: boolean; pluginId: string; storageKey: string; version?: string; skills: string[]; agents?: string[]; mcpServers: string[]; diagnostics: PluginDiagnostic[] }>
  revealPluginDir: (params: { pluginId: string; cwd?: string }) => Promise<{ ok: true }>
  mcpApps: {
    capture: (params: { instanceId: string; purpose?: 'office-reference'; rect: { x: number; y: number; width: number; height: number } }) => Promise<{ data: string; mimeType: 'image/png' }>
    cancel: (params: { instanceId: string; requestId: string }) => Promise<{ ok: true }>
    prepare: (params: { projectId?: string; sessionId: string; serverName: string; resourceUri: string; launchMode: 'tool-result' | 'surface' | 'file-route'; pluginId?: string; surfaceId?: string; fileLeaseId?: string; toolInput?: Record<string, unknown> }) => Promise<McpAppsOpenPanel>
    close: (params: { instanceId: string; reason?: 'tab-close' | 'reload' | 'disable' | 'rebind' | 'host-shutdown' }) => Promise<{ ok: true }>

    bindDraft: (params: { instanceId: string; sessionId: string }) => Promise<{ ok: true; generation: number }>
    callTool: (params: { instanceId: string; toolName: string; args: Record<string, unknown>; requestId?: string }) => Promise<{ content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }>
    readResource: (params: { instanceId: string; uri: string }) => Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }>
    pageToolsSync: (params: { instanceId: string; tools: McpAppsPageTool[] }) => Promise<{ ok: true }>
    pageToolRespond: (params: { instanceId: string; requestId: string; result?: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }; error?: string }) => Promise<{ ok: true }>
    onEvent: (callback: (event: { method: string; params: Record<string, unknown>; sequence?: number }) => void) => () => void
  }
  /** 对话内 HTML 可视化：renderer 只持引用与查看状态，页面字节与展示授权留在 Main 与 Host */
  htmlRender: {
    acquire: (params: { sessionId: string; renderId: string; theme: HtmlRenderThemeWire }) => Promise<HtmlRenderView>
    release: (params: { leaseId: string }) => Promise<{ ok: true }>
    source: (params: { leaseId: string }) => Promise<{ html: string; sha256: string }>
    exportHtml: (params: { leaseId: string }) => Promise<{ canceled: boolean; path?: string }>
    openLink: (params: { leaseId: string; url: string }) => Promise<{ ok: true }>
    setTheme: (params: HtmlRenderThemeWire) => Promise<{ ok: true }>
    /** 展示文档的 frame 已不在原页面上（外部地址自导航被拦后落成错误页），返回取消订阅函数 */
    onLost: (callback: (event: HtmlRenderLost) => void) => () => void
  }
  restartHost: () => Promise<AppStatus>
  getStatus: () => Promise<AppStatus>
  engineRequest: <M extends EngineMethod>(
    method: M,
    params: EngineMethodParams[M]
  ) => Promise<EngineMethodResult[M]>
  onEngineEvent: (callback: (event: EngineEvent) => void) => () => void
  browserControl?: import('./browser/control').ControlApi
  browserSettings?: {
    get: () => Promise<BrowserSettingsSnapshot>
    set: (patch: BrowserSettingsPatch) => Promise<BrowserSettingsSnapshot>
    onChanged: (callback: (snapshot: BrowserSettingsSnapshot) => void) => () => void
  }
  externalBrowser?: {
    status: () => Promise<ExternalBrowserStatusWire>
    connect: (browser: 'chrome' | 'edge') => Promise<ExternalBrowserStatusWire>
    disconnect: (installId: string, revoke?: boolean) => Promise<ExternalBrowserStatusWire>
    setAlias: (installId: string, alias: string) => Promise<ExternalBrowserStatusWire>
    selectProfile: (browser: 'chrome' | 'edge', installId?: string) => Promise<ExternalBrowserStatusWire>
    addEndpoint: (label: string, url: string) => Promise<ExternalBrowserStatusWire>
    removeEndpoint: (id: string) => Promise<ExternalBrowserStatusWire>
    addIsolated: (label: string, browser: 'chrome' | 'edge') => Promise<ExternalBrowserStatusWire>
    launchIsolated: (id: string) => Promise<ExternalBrowserStatusWire>
    removeIsolated: (id: string) => Promise<ExternalBrowserStatusWire>
    setCustomPath: (browser: 'chrome' | 'edge', path?: string) => Promise<ExternalBrowserStatusWire>
    openExtensionDir: () => Promise<{ ok: boolean; dir: string | null }>
  }
  im3Pages?: {
    list: (params?: Im3PagesListParams) => Promise<Im3PagesListResult>
    present: (page: string) => Promise<Im3PagesPresentResult>
  }
  workspaceContext?: {
    submit: (params: DesktopSubmitInput) => Promise<AgentSubmitResult>
    submission: (params: { sessionId: string; inputId: string }) => Promise<DesktopSubmissionStatus>
    onStatusRequest: (callback: (request: WorkspaceStatusRequest, windowVisible: boolean | 'unknown') => void) => () => void
    statusResult: (result: WorkspaceStatusResult) => Promise<void>
  }
  respondApproval: (
    requestId: string,
    approved: boolean,
    options?: { message?: string; always?: 'workspace'; switchMode?: 'auto' | 'autonomous'; mcpAlways?: 'tool' | 'server-readonly' }
  ) => Promise<{ ok: true; summary?: SessionSummary }>
  respondQuestion: (requestId: string, answers: Array<string | string[]>) => Promise<{ ok: true }>
  respondPlan: (
    requestId: string,
    approved: boolean,
    options?: { message?: string }
  ) => Promise<{ ok: true; summary?: SessionSummary }>
  /** 保存或拒绝挂起中的私密凭据卡（专属通道，值不进聊天记录与通用引擎代理） */
  respondSecret: (requestId: string, answer: SecretRespondAnswer) => Promise<{ ok: true }>
  setApiKey: (providerId: string, apiKey: string) => Promise<{ ok: true }>
  removeApiKey: (providerId: string) => Promise<{ ok: true }>
  getApiKey: (providerId: string) => Promise<string>
  listApiKeys: () => Promise<import('./ipc').ApiKeyStatus[]>
  setHostedSearch: (providerId: string, revision: string, enabled: boolean) => Promise<{ ok: true }>
  getCredentialsStatus: () => Promise<{ error: string | null }>
  getCustomProviders: () => Promise<CustomProvidersPayload>
  setCustomProviders: (
    providers: CustomProvidersPayload['providers'],
    overrides: CustomProvidersPayload['overrides']
  ) => Promise<{ ok: true }>
  pickDirectory: () => Promise<string | null>
  openPath: (target: DirectoryOpenTarget) => Promise<string | null>
  openConsole: () => Promise<void>
  openEmbedded: () => Promise<void>
  getSettings: () => Promise<AppSettingsFile>
  saveSettings: (partial: RendererSettingsPatch) => Promise<{ ok: true }>
  getStorageUsage: () => Promise<StorageUsageResult>
  minimizeWindow: () => Promise<void>
  toggleMaximizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>
  onAskClose: (callback: () => void) => () => void
  confirmClose: (answer: { action: 'minimize' | 'quit' | 'cancel'; remember: boolean }) => Promise<{ ok: true }>
  notifyToast: (payload: NotifyToastPayload) => Promise<{ ok: true } | { ok: false; reason: 'unsupported' }>
  pickSoundFile: (kind: 'turn-done' | 'approval' | 'question') => Promise<string | null>
  clearSoundFile: (kind: 'turn-done' | 'approval' | 'question') => Promise<{ ok: true }>
  openNotificationSettings: () => Promise<void>
  getSystemNotifyStatus: () => Promise<{ enabled: boolean | null }>
  platform: string
  backdropSupported: boolean
  onWindowState: (callback: (isMaximized: boolean) => void) => () => void
}
