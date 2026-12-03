import type { DefaultsMethods, SessionDefaults } from '@shared/host-config'
import type { McpShellApi } from '@shared/mcp-ipc'
import type { RendererMcpMethods, RendererMcpEvent, McpResourceRef, McpPromptRef, McpElicitationRequest } from '@shared/mcp'
export type { McpExposure, McpServerDef, McpServerSummary, McpServerRuntimeStatus, McpToolInfo, McpPendingTrustFile, McpElicitationRequest } from '@shared/mcp'

type McpParams = { [K in keyof RendererMcpMethods]: RendererMcpMethods[K]['params'] }
type McpResults = { [K in keyof RendererMcpMethods]: RendererMcpMethods[K]['result'] }
type DefaultsParams = { [K in keyof DefaultsMethods]: DefaultsMethods[K]['params'] }
type DefaultsResults = { [K in keyof DefaultsMethods]: DefaultsMethods[K]['result'] }
/// <reference types="vite/client" />
/**
 * window.cogent 的类型声明（与 electron/preload/index.ts 的 api 形状保持一致）。
 * 不直接 import preload 源码的类型：preload 属 tsconfig.node 工程，renderer 属
 * tsconfig.web —— eslint 的 projectService 解析不了跨工程引用（报 cannot be
 * resolved），改为本地声明窄接口，同时呼应"白名单窄接口"纪律：这里写的就是
 * renderer 能看到的全部能力。preload 侧形状变更时两处同步改。
 *
 * 协议类型（ChatMessage/ModelSummary/SessionSummary 等）从 @shared 不可达（它们在
 * src/protocol，属于引擎协议而非壳契约），故此处按需内联渲染所需的最小形状。
 */
import type { AttachmentMethods, AttachmentRef, DirectoryRef, DirectoryOwner, NativeAttachmentSelection } from '@shared/attachments'
import type { FileMethods, FileContext, FileReference, FileActionRequest } from '@shared/files'
import type { OutputMethods, TurnOutputs } from '@shared/outputs'
import type { ChangeMethods, TurnChangesSummary } from '@shared/changes'
import type { FileViewMethods } from '@shared/file-views'
import type { RendererSettingsPatch, DirectoryOpenTarget } from '@shared/ipc'
import type { McpAppsOpenPanel, McpAppsPageTool } from '@shared/ipc'
import type { BrowserMethods, BrowserEvent } from '@shared/browser'
import type { SessionSearchMethods } from '@shared/session-search'
type SearchParams = { [K in keyof SessionSearchMethods]: SessionSearchMethods[K]['params'] }
type SearchResults = { [K in keyof SessionSearchMethods]: SessionSearchMethods[K]['result'] }
import type { SessionTitleMethods } from '@shared/session-title'

type TitleParams = { [K in keyof SessionTitleMethods]: SessionTitleMethods[K]['params'] }
type TitleResults = { [K in keyof SessionTitleMethods]: SessionTitleMethods[K]['result'] }
type OutputParams = { [K in keyof OutputMethods]: OutputMethods[K]['params'] }
type OutputResults = { [K in keyof OutputMethods]: OutputMethods[K]['result'] }
type ChangeParams = { [K in keyof ChangeMethods]: ChangeMethods[K]['params'] }
type ChangeResults = { [K in keyof ChangeMethods]: ChangeMethods[K]['result'] }
type FileParams = { [K in keyof FileMethods]: FileMethods[K]['params'] }
type FileResults = { [K in keyof FileMethods]: FileMethods[K]['result'] }
type AttachmentParams = { [K in keyof AttachmentMethods]: AttachmentMethods[K]['params'] }
type AttachmentResults = { [K in keyof AttachmentMethods]: AttachmentMethods[K]['result'] }

declare global {
  interface Window {
    cogent: {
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
      attachmentAction: (id: string, action: 'reveal' | 'save') => Promise<void>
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
      /** 选择插件目录或 .zip 安装（主进程弹窗选源后直调 Host） */
      installPlugin: (params: { kind: 'directory' | 'zip' }) => Promise<{ canceled: boolean; pluginId: string; storageKey: string; version?: string; skills: string[]; mcpServers: string[]; diagnostics: PluginDiagnostic[] }>
      /** 经 Host 核验路径后在系统文件管理器中打开插件目录 */
      revealPluginDir: (params: { pluginId: string; cwd?: string }) => Promise<{ ok: true }>
      /** MCP Apps 宿主（插件座 §5.3）：prepare 由 Main 校验窗口/文档代次并独占 token；其余按 instanceId 定向 */
      mcpApps: {
        capture: (params: { instanceId: string; rect: { x: number; y: number; width: number; height: number } }) => Promise<{ data: string; mimeType: 'image/png' }>
        cancel: (params: { instanceId: string; requestId: string }) => Promise<{ ok: true }>
        prepare: (params: { projectId?: string; sessionId: string; serverName: string; resourceUri: string; launchMode: 'tool-result' | 'surface' | 'file-route'; pluginId?: string; surfaceId?: string; fileLeaseId?: string; toolInput?: Record<string, unknown> }) => Promise<McpAppsOpenPanel>
        close: (params: { instanceId: string; reason?: 'tab-close' | 'reload' | 'disable' | 'rebind' | 'host-shutdown' }) => Promise<{ ok: true }>
;
        bindDraft: (params: { instanceId: string; sessionId: string }) => Promise<{ ok: true; generation: number }>
        callTool: (params: { instanceId: string; toolName: string; args: Record<string, unknown>; requestId?: string }) => Promise<{ content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }>
        readResource: (params: { instanceId: string; uri: string }) => Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }>
        pageToolsSync: (params: { instanceId: string; tools: McpAppsPageTool[] }) => Promise<{ ok: true }>
        pageToolRespond: (params: { instanceId: string; requestId: string; result?: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }; error?: string }) => Promise<{ ok: true }>
        onEvent: (callback: (event: { method: string; params: Record<string, unknown>; sequence?: number }) => void) => () => void
      }
      /** 查询 Agent 引擎服务连接状态（诊断） */
      restartHost: () => Promise<unknown>
      getStatus: () => Promise<{
        state: 'starting' | 'running' | 'stopped' | 'failed'
        nodeVersion: string | null
        error: string | null
      }>
      /** 引擎方法代理（method 白名单在 main 侧 ipc/engine.ts 收窄） */
      engineRequest: <M extends EngineMethod>(
        method: M,
        params: EngineMethodParams[M]
      ) => Promise<EngineMethodResult[M]>
      /** 订阅引擎事件流，返回取消订阅函数 */
      onEngineEvent: (callback: (event: EngineEvent) => void) => () => void
      /** 审批裁决（专属通道，不经 engineRequest 通用代理 —— 安全边界独立成路）：
          允许/拒绝引擎挂起中的写类工具调用；options.message = 拒绝附言（「告诉
          模型接下来怎么做」进工具结果给模型），options.always = 'workspace' 落
          工作区级始终允许规则（隐含允许本次） */
      respondApproval: (
        requestId: string,
        approved: boolean,
        options?: { message?: string; always?: 'workspace'; switchMode?: 'auto' | 'autonomous'; mcpAlways?: 'tool' | 'server-readonly' }
      ) => Promise<{ ok: true; summary?: SessionSummary }>
      /** 回答挂起中的 ask_user（交互座 4c-2；respondApproval 同款专属通道）：
          answers 按问题序（选项 label / 自由输入；多选问题 = string[]） */
      respondQuestion: (requestId: string, answers: Array<string | string[]>) => Promise<{ ok: true }>
      /** 裁决挂起中的 submit_plan（交互座 4c-3；同款专属通道）：批准可带
          switchMode（切档），拒绝可附 message 反馈；summary = 切档后摘要 */
      respondPlan: (
        requestId: string,
        approved: boolean,
        options?: { switchMode?: 'ask' | 'auto' | 'autonomous'; message?: string }
      ) => Promise<{ ok: true; summary?: SessionSummary }>
      /** 写入 API key（safeStorage 落盘 + 推引擎；明文只此一路出 renderer） */
      setApiKey: (providerId: string, apiKey: string) => Promise<{ ok: true }>
      /** 删除单条 API key（壳侧落盘移除 + 引擎内存表移除；清 key 的正路） */
      removeApiKey: (providerId: string) => Promise<{ ok: true }>
      /** 读单个 provider 的 key 明文（设置页全量回显；无记录返回空串） */
      getApiKey: (providerId: string) => Promise<string>
      /** 查询 key 配置状态（providerId + keyConfigured 布尔位） */
      listApiKeys: () => Promise<Array<{ providerId: string; keyConfigured: boolean }>>
      /** 凭据链路健康状态（启动期降级的 UI 呈现源；error 为 null = 健康） */
      getCredentialsStatus: () => Promise<{ error: string | null }>
      /** 读自定义 provider 定义（含内置 provider 的 baseUrl 覆盖；定义不含 key） */
      getCustomProviders: () => Promise<CustomProvidersPayload>
      /** 全量写自定义 provider 定义（落盘 + 引擎 running 时推 sync） */
      setCustomProviders: (
        providers: CustomProvidersPayload['providers'],
        overrides: CustomProvidersPayload['overrides']
      ) => Promise<{ ok: true }>
      /** 弹系统目录选择框（创建项目用）；用户取消返回 null */
      pickDirectory: () => Promise<string | null>
      /** 系统默认程序打开路径/目录（目录 = 资源管理器）；成功 null，失败错误串 */
      openPath: (target: DirectoryOpenTarget) => Promise<string | null>
      /** 打开（或聚焦已开的）运行时控制台窗口 */
      openConsole: () => Promise<void>
      /** 打开（或聚焦已开的）内嵌页面 demo 窗口（webview 容器，阶段 3a） */
      openEmbedded: () => Promise<void>
      /** 读会话级偏好（选中模型/思考力度）；形状与 shared/ipc.ts 的 SettingsFile 镜像 */
      getSettings: () => Promise<AppSettingsFile>
      /** 写会话级偏好（字段合并） */
      saveSettings: (partial: RendererSettingsPatch) => Promise<{ ok: true }>
      /** 扫描存储根统计占用（设置页·存储分区）；形状与 shared/ipc.ts 镜像 */
      getStorageUsage: () => Promise<StorageUsageResult>
      /** 窗口控制（自绘 header 专用） */
      minimizeWindow: () => Promise<void>
      toggleMaximizeWindow: () => Promise<void>
      closeWindow: () => Promise<void>
      /** 订阅「关闭窗口时」询问要求（closeBehavior=ask 的关窗弹窗触发） */
      onAskClose: (callback: () => void) => () => void
      /** 询问弹窗裁决回传（形状与 shared/ipc.ts 的 WindowCloseAnswer 镜像） */
      confirmClose: (answer: { action: 'minimize' | 'quit' | 'cancel'; remember: boolean }) => Promise<{ ok: true }>
      /** 弹系统 toast（条件判定在 renderer；Linux 不支持时 ok:false） */
      notifyToast: (payload: NotifyToastPayload) => Promise<{ ok: true } | { ok: false; reason: 'unsupported' }>
      /** 选自定义声音文件（拷进 sounds/ 落字段；取消返回 null） */
      pickSoundFile: (kind: 'turn-done' | 'approval' | 'question') => Promise<string | null>
      /** 清除自定义声音文件（恢复内置提示音） */
      clearSoundFile: (kind: 'turn-done' | 'approval' | 'question') => Promise<{ ok: true }>
      /** 打开系统通知设置页（Linux 未注册，按 platform 隐藏入口） */
      openNotificationSettings: () => Promise<void>
      /** 查系统通知开关快照（false = 系统层已关，null = 未知/默认开） */
      getSystemNotifyStatus: () => Promise<{ enabled: boolean | null }>
      /** 运行平台（'win32' | 'darwin' | 'linux'） */
      platform: string
      /** 主窗口是否启用了系统半透明材质（不支持的环境降级为实色皮肤并隐藏不透明度滑杆） */
      backdropSupported: boolean
      /** 订阅最大化状态变化，返回取消订阅函数 */
      onWindowState: (callback: (isMaximized: boolean) => void) => () => void
    }
  }
}

/** 引擎方法名（renderer 可触达的子集；白名单在 main 侧 ipc/engine.ts 收窄 ——
    providers.custom.sync 已退出：自定义 provider 的写路径只有 custom-providers:set） */
export type EngineMethod =
  | keyof RendererMcpMethods
  | keyof DefaultsMethods
  | keyof SessionSearchMethods
  | keyof SessionTitleMethods
  | keyof OutputMethods
  | keyof ChangeMethods
  | keyof FileMethods
  | keyof AttachmentMethods
  | 'session.list'
  | 'session.create'
  | 'session.delete'
  | 'session.messages'
  | 'session.setPinned'
  | 'session.rename'
  | 'session.archive'
  | 'session.listArchived'
  | 'session.setPermission'
  | 'session.setPlanMode'
  | 'session.compact'
  | 'session.continue'
  | 'project.list'
  | 'project.create'
  | 'project.rename'
  | 'project.update'
  | 'project.delete'
  | 'project.setPinned'
  | 'agent.submit'
  | 'agent.abort'
  | 'credentials.list'
  | 'models.list'
  | 'models.test'
  | 'models.discover'
  | 'inspect.entries'
  | 'inspect.entry'
  | 'skills.list'
  | 'skills.read'
  | 'skills.save'
  | 'skills.delete'
  | 'skills.setEnabled'
  | 'plugins.list'
  | 'plugins.read'
  | 'plugins.setEnabled'
  | 'plugins.uninstall'
  | 'plugins.refreshDevDir'
  | 'plugins.trust.decide'

/**
 * 会话级偏好文件形状（与 shared/ipc.ts SettingsFile 镜像；preload 侧同源导出）。
 * 版本字段由 main 维护，renderer 只读写业务字段。
 */
export interface AppSettingsFile {
  fileEditor?: string
  version: 1
  activeModelId?: string
  activeProviderId?: string
  thinkingLevel?: string
  /** 新会话默认权限（开关两态 ask↔auto；计划是独立开关不进默认） */
  defaultPermissionMode?: 'ask' | 'auto'
  /** 聊天输入框的发送组合键；缺省 = 'enter' */
  sendShortcut?: 'enter' | 'shift+enter' | 'ctrl+enter'
  /** 关闭最后一个窗口的行为（main 侧 close 拦截消费）；缺省 = 'ask' */
  closeBehavior?: 'minimize' | 'quit' | 'ask'
  /** Chromium 硬件加速；缺省 = true。main 启动期消费，改后重启生效 */
  hardwareAcceleration?: boolean
  /** —— 通知与提示音（形状与 shared/ipc.ts 的 SettingsFile 镜像；缺省注释见那边）—— */
  turnDoneNotify?: 'always' | 'never' | 'unfocused'
  approvalNotify?: boolean
  questionNotify?: boolean
  toastEnabled?: boolean
  soundEnabled?: boolean
  soundVolume?: number
  soundPitch?: number
  turnDoneSoundFile?: string
  approvalSoundFile?: string
  questionSoundFile?: string
}

/** toast 载荷（与 shared/ipc.ts 的 NotifyToastPayload 镜像；文案由 renderer 生成） */
export interface NotifyToastPayload {
  title: string
  body: string
}

/** 存储占用快照（与 shared/ipc.ts 的 StorageUsageResult/Entry 镜像）：
 *  顶层条目字节数事实，归类/排序/格式化在 features/settings/storage-view.ts */
export interface StorageUsageEntry {
  name: string
  dir: boolean
  bytes: number
}

export interface StorageUsageResult {
  root: string
  totalBytes: number
  entries: StorageUsageEntry[]
}

/** 会话摘要（与 protocol SessionSummary 镜像；optional 字段=未设置） */
export interface SessionSummary {
  id: string
  title: string
  /** 手动标题不再被首条消息自动命名覆盖。 */
  titleManual?: boolean
  createdAt: number
  updatedAt: number
  cwd?: string
  projectId?: string
  /** 置顶时间（毫秒）；缺省 = 未置顶 */
  pinnedAt?: number
  /** 归档时间（毫秒）；缺省 = 未归档（回收站语义） */
  archivedAt?: number
  /** 权限模式（缺省 = ask：写类工具先审批；auto = 完全访问；autonomous = 自主） */
  permissionMode?: PermissionMode
  /** 计划模式开关（正交于权限档）：true = 只读约束生效 + submit_plan 可用；缺省 = 关 */
  planEnabled?: boolean
}

/** 会话级权限模式（与 protocol PermissionMode 镜像；只读计划是正交开关不占档位） */
export type PermissionMode = 'auto' | 'ask' | 'autonomous'

/** 项目摘要（与 protocol ProjectSummary 镜像）：项目 = 目录绑定（多根，首个主根） */
export interface ProjectSummary {
  id: string
  name: string
  cwds: string[]
  createdAt: number
  /** 置顶时间（毫秒）；缺省 = 未置顶 */
  pinnedAt?: number
  /** 项目级默认权限模式（审批面板「允许，并切换为」落位）；缺省 = 未设置 */
  defaultPermissionMode?: PermissionMode
}

/** 与 protocol/types.ts 对应 method 的参数形状（renderer 侧镜像声明） */
export interface EngineMethodParams extends DefaultsParams, AttachmentParams, FileParams, OutputParams, ChangeParams, TitleParams, SearchParams, McpParams {
  'session.list': Record<string, never>
  'session.create': { title?: string; cwd?: string; projectId?: string; permissionMode?: PermissionMode; planEnabled?: boolean }
  'session.delete': { sessionId: string }
  'session.messages': { sessionId: string }
  'session.setPinned': { sessionId: string; pinned: boolean }
  'session.rename': { sessionId: string; title: string }
  'session.archive': { sessionId: string; archived: boolean }
  'session.listArchived': Record<string, never>
  'session.setPermission': { sessionId: string; mode: PermissionMode }
  'session.setPlanMode': { sessionId: string; enabled: boolean }
  'session.compact': { sessionId: string; instructions?: string }
  'session.continue': { sessionId: string }
  'project.list': Record<string, never>
  'project.create': { name: string; cwds: string[] }
  'project.rename': { projectId: string; name: string }
  'project.update': { projectId: string; name: string; cwds: string[] }
  'project.delete': { projectId: string }
  'project.setPinned': { projectId: string; pinned: boolean }
  'agent.submit': {
    sessionId: string
    text: string
    model?: string
    provider?: string
    thinkingLevel?: string
    attachmentIds?: string[]
    inputId?: string
    draftId?: string
    directories?: DirectoryRef[]
    skills?: Array<string | SubmittedSkillRef>
    mcpResources?: McpResourceRef[]
    mcpPrompts?: McpPromptRef[]
    command?: { name: 'init' }
  }
  'agent.abort': { sessionId: string }
  'credentials.list': Record<string, never>
  'models.list': Record<string, never>
  'models.test': { providerId: string; modelId: string }
  'models.discover': {
    providerId?: string
    baseUrl: string
    apiFormat?: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
    apiKey?: string
  }
  'inspect.entries': { sessionId: string }
  'inspect.entry': { sessionId: string; seq: number }
  'skills.list': { cwd?: string }
  'skills.read': { scope: SkillScope; name: string; cwd?: string }
  'plugins.list': { cwd?: string; projectId?: string }
  'plugins.read': { pluginId: string; cwd?: string; projectId?: string }
  'plugins.setEnabled': { pluginId: string; scope: 'user' | 'project'; cwd?: string; value: 'enabled' | 'disabled' | 'inherit' }
  'plugins.uninstall': { pluginId: string; deleteData?: boolean }
  'plugins.refreshDevDir': { cwd?: string }
  'plugins.trust.decide': { projectId: string; cwd: string; pluginId: string; snapshotSha256: string; decision: 'trust' | 'reject' }
  'skills.save': {
    scope: 'user' | 'project'
    name: string
    description: string
    body: string
    cwd?: string
    whenToUse?: string
    manualOnly?: boolean
    userInvocable?: boolean
    argumentHint?: string
  }
  'skills.delete': { scope: SkillScope; name: string; cwd?: string }
  'skills.setEnabled': { scope: 'user' | 'project'; name: string; value: 'enabled' | 'disabled' | 'inherit'; cwd?: string }
}

/** 任务清单条目（与 protocol TodoItem 镜像；todo_write 全量替换维护） */
export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** 与 protocol/types.ts 对应 method 的结果形状（renderer 侧镜像声明） */
export interface EngineMethodResult extends DefaultsResults, AttachmentResults, FileResults, OutputResults, ChangeResults, TitleResults, SearchResults, McpResults {
  'session.list': SessionSummary[]
  'session.create': SessionSummary
  'session.delete': { deleted: boolean; cleanupPending?: boolean; cleanupError?: string }
  'session.messages': { interactions?: { approvals: Extract<EngineEventBody, { method: 'approval.request' }>['params'][]; questions: Extract<EngineEventBody, { method: 'question.asked' }>['params'][]; plans: Extract<EngineEventBody, { method: 'plan.requested' }>['params'][]; elicitations?: McpElicitationRequest[] }; messages: ChatMessage[]; todos?: TodoItem[]; eventWatermark?: number; runtime?: { running: boolean; runId?: string; turnId?: string; activeMessageId?: string } }
  'session.setPinned': { summary: SessionSummary }
  'session.rename': { summary: SessionSummary }
  'session.archive': { summary: SessionSummary }
  'session.listArchived': SessionSummary[]
  'session.setPermission': { summary: SessionSummary }
  'session.setPlanMode': { summary: SessionSummary }
  'session.compact': { tokensBefore: number; tokensAfter: number }
  'session.continue': { ok: true; runId?: string; turnId?: string }
  'project.list': ProjectSummary[]
  'project.create': { summary: ProjectSummary }
  'project.rename': { summary: ProjectSummary }
  'project.update': { summary: ProjectSummary }
  'project.delete': { deleted: boolean }
  'project.setPinned': { summary: ProjectSummary }
  'agent.submit': { accepted: true; runId?: string; turnId?: string }
  'agent.abort': { aborted: boolean }
  'credentials.list': { providers: ProviderSummary[] }
  'models.list': { models: ModelSummary[]; defaultModel?: { provider: string; id: string } }
  'models.test': { elapsedMs: number }
  'models.discover': { models: DiscoveredModel[] }
  'inspect.entries': { entries: InspectEntrySummary[] }
  'inspect.entry': InspectEntryDetail
  'skills.list': { skills: SkillSummary[]; errors: string[]; stateErrors?: string[] }
  'skills.read': {
    description: string
    body: string
    whenToUse?: string
    manualOnly?: boolean
    userInvocable?: boolean
    argumentHint?: string
    license?: string
    compatibility?: string
    allowedTools?: string[]
    unsupportedRuntime?: 'context-fork'
    resourceFiles?: string[]
    readonly?: boolean
  }
  'skills.save': { ok: true }
  'skills.delete': { ok: true }
  'skills.setEnabled': { ok: true }
  'plugins.list': PluginListResult
  'plugins.read': PluginDetail
  'plugins.setEnabled': { ok: true }
  'plugins.uninstall': { ok: true }
  'plugins.refreshDevDir': { ok: true }
  'plugins.trust.decide': { ok: true }
}

/** 技能定义所在作用域（与 protocol SkillScope 镜像） */
export type SkillScope = 'user' | 'project' | 'bundled'

/** 技能发现来源类别（与 protocol SkillOrigin 镜像；plugin = 插件座第 2 级） */
export type SkillOrigin = 'cogent' | 'agents' | 'claude' | 'custom' | 'bundled' | 'plugin'

/** 用户消息显式携带的技能引用（与 protocol SubmittedSkillRef 镜像；旧转录只有 name） */
export interface SubmittedSkillRef {
  name: string
  pluginId?: string
  ref?: string
}

/** 插件座类型（与 protocol plugins.ts 镜像；插件座 §4.2 身份分离） */
export type PluginSourceKind = 'bundled' | 'local' | 'dev'
export type PluginManifestFormat = 'agent-plugins-1.0' | 'claude-compat' | 'codex-compat' | 'zcode-compat'
export interface PluginDiagnostic {
  level: 'error' | 'warn'
  component?: 'manifest' | 'skills' | 'mcp' | 'surface' | 'storage'
  code: string
  message: string
}
export interface PluginSkillComponent { name: string; qualifiedRef: string; dir: string }
export interface PluginMcpComponent { serverKey: string; registeredName: string; isolation: 'global' | 'workspace'; detail: string }
export interface PluginSurface { id: string; title: string; serverName: string; resourceUri: string; extensions?: string[] }
export interface PluginDescriptor {
  pluginId: string
  sourceKind: PluginSourceKind
  manifestFormat: PluginManifestFormat
  name: string
  version?: string
  description?: string
  author?: string
  license?: string
  storageKey?: string
  root: string
  dataDir: string
  skills: PluginSkillComponent[]
  mcpServers: PluginMcpComponent[]
  surfaces: PluginSurface[]
  diagnostics: PluginDiagnostic[]
  enabled: boolean
  userDisabled: boolean
  override?: boolean
  /** 当前项目尚未受信的插件 MCP（dev 来源需项目显式审阅） */
  pendingTrust?: { snapshotSha256: string; servers: Array<{ name: string; type: 'stdio' | 'http' | 'sse'; detail: string; envKeys: string[]; headerKeys: string[] }> }
  builtin: boolean
  uninstallable: boolean
}
export interface PluginListResult { plugins: PluginDescriptor[]; errors: string[] }
export interface PluginDetail extends PluginDescriptor {
  mcpDefs: Array<{ serverKey: string; registeredName: string; def: McpServerDef }>
}

/** 技能单条诊断（与 protocol SkillDiagnosticItem 镜像） */
export interface SkillDiagnosticItem {
  severity: 'warning' | 'error'
  message: string
}

/** 技能摘要（skills.list 行；body 另经 skills.read 取） */
export interface SkillSummary {
  name: string
  description: string
  scope: SkillScope
  origin?: SkillOrigin
  /** SKILL.md 绝对路径 */
  path: string
  baseDir: string
  /** frontmatter disable-model-invocation：不进模型清单，仅用户显式可调 */
  manualOnly: boolean
  userInvocable?: boolean
  whenToUse?: string
  argumentHint?: string
  allowedTools?: string[]
  unsupportedRuntime?: 'context-fork'
  resourceCount?: number
  readonly?: boolean
  /** 插件技能：来源插件安装身份与限定引用（agent.submit.skills / skill 工具精确寻址） */
  pluginId?: string
  qualifiedRef?: string
  enabled: boolean
  userDisabled: boolean
  /** 项目级状态文件对本名的显式覆盖（缺省 = 无覆盖） */
  override?: boolean
  /** 来自生态兼容目录（.agents / .claude）：只读发现 + 按名启停，编辑/删除禁用 */
  eco?: boolean
  /** 是否因错误未能加载（默认不启用） */
  invalid?: boolean
  /** 不可用技能是否仍可通过表单编辑修复 */
  editable?: boolean
  /** 归属该技能的行内提示 */
  diagnostics?: SkillDiagnosticItem[]
}

/**
 * 引擎事件帧：与 protocol RpcEvent 同形（{ jsonrpc, method, params }）。
 * 业务载荷在 params 里 —— 之前误声明成平铺形状，TS 没能拦住消费侧按顶层取字段的
 * bug（'sessionId' in event 永假 → 事件被静默丢弃），类型必须忠实于运行时形状。
 */
export type EngineEvent = EngineEventBody & { sequence?: number }
type EngineEventBody =
  | RendererMcpEvent
  | { method: 'project.changed'; params: { projectId: string; summary?: ProjectSummary } }
  | { method: 'host.disconnected'; params: { message: string } }
  | { method: 'session.defaultsChanged'; params: SessionDefaults }
  | { method: 'providers.custom.changed'; params: Record<string, never> }
  | { method: 'plugins.changed'; params: { reason: 'install' | 'uninstall' | 'enabled' | 'disabled' | 'refresh' | 'trust'; pluginId?: string } }
  | { method: 'fileViews.directoryChanged'; params: { contextId: string; directoryId: string; generation: number; error?: string } }
  | { method: 'message.source'; params: { sessionId: string; turnId: string; role: 'user' | 'assistant'; sourceId: string } }
  | { method: 'outputs.updated'; params: TurnOutputs }
  | { method: 'outputs.error'; params: { sessionId: string; turnId: string; message: string } }
  | { method: 'changes.updated'; params: TurnChangesSummary }
  | { method: 'changes.error'; params: { sessionId: string; turnId: string; message: string } }
  | { method: 'files.invalidated'; params: Record<string, never> }
  | { method: 'run.started'; params: { sessionId: string; turnId?: string; runId?: string; input?: { text: string; timestamp: number } } }
  | {
      method: 'run.completed'
      params: {
        runId?: string
        turnId?: string
        sessionId: string
        message?: ChatMessage
        /** 完整显示分段（工具循环保序，手动续写含旧前缀）；优先于 message 消费 */
        messages?: ChatMessage[]
        /** length = 输出被 token 上限截断 */
        stopReason?: string
      }
    }
  | {
      method: 'run.failed'
      params: {
        runId?: string
        turnId?: string
        sessionId: string
        message: string
        /** 明确的 run 终态原因；旧事件缺省按 error，不从按钮状态推断 */
        reason?: 'aborted' | 'error'
        /** Host完整显示分段（含中止尾段/续写旧前缀）；空数组有效，缺席走旧事件收尾 */
        messages?: ChatMessage[]
      }
    }
  | {
      /** 轮终实报（工具循环每轮 turn_end）：指示器 run 内实时跟随；终态后以
          segments 内 usage 为准，压缩时弃置（切压缩后估算） */
      method: 'context.updated'
      params: { sessionId: string; usage: MessageUsage }
    }
  | {
      method: 'message.delta'
      params: { sessionId: string; messageId: string; delta: string; kind?: 'text' | 'thinking' }
    }
  | { method: 'tool.started'; params: { sessionId: string; callId: string; name: string; kind: string; summary?: string } }
  | { method: 'tool.completed'; params: { sessionId: string; callId: string; isError: boolean; summary: string; diff?: string; fileRefs?: FileReference[]; mcpResult?: import('@shared/mcp').McpToolPresentation } }
  | { method: 'tool.progress'; params: { sessionId: string; callId: string; text: string } }
  | {
      method: 'approval.request'
      params: {
        sessionId: string
        requestId: string
        callId?: string
        toolName: string
        kind: string
        summary: string
        /** 写类目标在工作区根之外（面板据此隐藏「始终允许此工作区」） */
        outsideRoots?: boolean
        mcpMeta?: { serverName: string; originalToolName: string; destructive: boolean; openWorld: boolean }
      }
    }
  | { method: 'inspect.event'; params: { sessionId: string; entry: InspectEntrySummary } }
  | { method: 'todos.updated'; params: { sessionId: string; todos: TodoItem[] } }
  | {
      method: 'question.asked'
      params: {
        sessionId: string
        requestId: string
        questions: Array<{
          question: string
          header?: string
          options: Array<{ label: string; description?: string }>
          multiSelect?: boolean
        }>
      }
    }
  | { method: 'plan.requested'; params: { sessionId: string; requestId: string; plan: string } }
  | { method: 'session.summaryChanged'; params: { summary: SessionSummary } }
  | { method: 'compaction.started'; params: { sessionId: string; reason: 'threshold' | 'manual' } }
  | {
      method: 'compaction.pruned'
      params: {
        sessionId: string
        entries: Array<{ toolCallId: string; originalChars: number; prunedChars: number }>
      }
    }
  | {
      method: 'compaction.completed'
      params: {
        sessionId: string
        reason: 'threshold' | 'manual'
        tokensBefore?: number
        tokensAfter?: number
        summary?: string
        /** 被摘要区末条消息 timestamp（折叠条原位锚点）；失败时缺省 */
        summarizedUntil?: number
        /** 摘要请求的用量（与 protocol 镜像）：摘要不进 run 分段账，折叠条小字呈现 */
        summaryUsage?: MessageUsage
        error?: string
      }
    }

/**
 * 观测条目摘要（与 protocol InspectEntrySummary 镜像）：时间线一行。
 * 四层 kind 分组 = 学习解剖层次（接口/引擎/工具/会话 + 提示词）。
 */
export type InspectEntryKind =
  | 'run.started'
  | 'run.configured'
  | 'run.completed'
  | 'run.failed'
  | 'system.prompt'
  | 'turn.started'
  | 'turn.completed'
  | 'api.request'
  | 'api.response'
  | 'api.stream'
  | 'tool.started'
  | 'tool.completed'
  | 'approval.asked'
  | 'approval.decided'
  | 'skill.loaded'
  | 'mcpApps.opened'
  | 'mcpApps.closed'
  | 'mcpApps.toolCall'
  | 'mcpApps.pageToolCall'
  | 'document.imported'
  | 'title.started'
  | 'title.finished'

export interface InspectEntrySummary {
  seq: number
  ts: number
  kind: InspectEntryKind
  /** 所属 run 序号（时间线分组） */
  run: number
  title: string
  overview?: Array<{ label: string; value: string }>
  hasDetail: boolean
}

/** 观测条目详情（与 protocol InspectEntryDetail 镜像）：按块分 Tab/分节渲染 */
export interface InspectEntryDetail {
  seq: number
  blocks: Array<{ name: string; format: 'json' | 'text'; content: string }>
}

export interface ChatMessage {
  /** 来源与 UI key 分离；续写合并时区间一同平移。 */
  sources?: import('@shared/session-search').MessageSource[]
  turnId?: string
  fileContext?: FileContext
  attachments?: AttachmentRef[]
  directories?: DirectoryRef[]
  skills?: SubmittedSkillRef[]
  command?: { name: 'init' }
  id: string
  role: 'user' | 'assistant' | 'compaction'
  /**
   * UI 消息联合（stores/chat 的 MessageItem）判别辅助：内容消息恒 undefined，
   * 工具卡行（ToolItem）为 'tool' —— optional undefined 使 `item.type === 'tool'`
   * 能正确窄化联合（协议侧无此字段，纯 renderer 镜像层的判别技巧）
   */
  type?: undefined
  content: string
  /** 思考文本（仅 assistant 且模型开了思考才有；与 protocol ChatMessage.thinking 镜像） */
  thinking?: string
  /** token 用量（仅 assistant；与 protocol ChatMessage.usage 镜像），缺省 = 无数据不渲染统计行 */
  usage?: MessageUsage
  /** 模型耗时毫秒（仅 assistant；与 protocol ChatMessage.durationMs 镜像） */
  durationMs?: number
  /** 产生本回答的模型 id（与 protocol ChatMessage.model 镜像；UI 暂不展示） */
  model?: string
  /** 本条消息发起的工具调用（按发生序；与 protocol ChatMessage.toolCalls 镜像） */
  toolCalls?: ToolCallRecord[]
  /** 压缩元数据（仅 role 'compaction'；与 protocol ChatMessage.compaction 镜像）：
   *  content = checkpoint 摘要全文，折叠条展开可读；summaryUsage = 摘要调用
   *  自身的账（不进回合统计，折叠条小字呈现；旧引擎投影无此字段） */
  compaction?: { tokensBefore: number; tokensAfter?: number; summaryUsage?: MessageUsage }
  /** renderer 事件落账时记录归属；历史投影没有该字段，仍按相邻工作项推断。 */
  compactionInRun?: boolean
  /** 活跃流式占位（renderer store 本地，非协议；live 期 renderer 自建占位为
   *  true，封段翻 false，终态随权威快照消失）。id 一次分配终身不变 —— id 是
   *  渲染 key 的素材，封段换名会让正文行整体重挂（选区/动画状态丢失），
   *  见 docs/模块/消息呈现.md */
  placeholder?: boolean
  timestamp: number
}

/** 工具调用投影（工具卡数据形状；与 protocol ToolCallRecord 镜像） */
export interface ToolCallRecord {
  mcpResult?: import('@shared/mcp').McpToolPresentation
  fileRefs?: FileReference[]
  callId: string
  name: string
  /** 'read' | 'write' | 'edit' | 'exec' | 'network'（与 protocol ToolKind 镜像） */
  kind: string
  /** 参数一行摘要（工具卡标题） */
  summary: string
  status: 'ok' | 'error' | 'blocked'
  /** 结果一行摘要；错误/拒绝时为原因 */
  resultSummary?: string
  /** 执行起/止毫秒（与 protocol 镜像；聚合行「工具时长」区间并集用，缺省跳过） */
  startedAt?: number
  endedAt?: number
  /** edit 工具的展示 diff（与 protocol 镜像；缺省不渲染 diff 块） */
  diff?: string
}

/** 一次回答的 token 用量（与 protocol MessageUsage 镜像；见其字段注释） */
export interface MessageUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 思考 token（output 子集）；provider 未报告该细项时缺省 */
  reasoning?: number
  totalTokens: number
  /** 本次总成本 USD；无定价时缺省 */
  totalCost?: number
  /** 成本是否端点实报；false/缺省 = 目录估价（UI 加 ≈ 前缀） */
  totalCostFromProvider?: boolean
  /** 上下文明细三段估算（粗估口径带 ≈）；引擎未算/旧会话缺省 */
  contextEstimate?: ContextEstimate
}

/** 上下文明细估算（与 protocol ContextEstimate 镜像；见其字段注释） */
export interface ContextEstimate {
  systemPrompt: number
  toolDefs: number
  messages: number
  total: number
  skills?: number
  mcpTools?: number
  toolResults?: number
}

export interface ProviderSummary {
  id: string
  name: string
  keyConfigured: boolean
}

export type ThinkingLevelMap = Partial<Record<ThinkingLevelWithOff, string | null>>

export type ThinkingFormat =
  | 'openai'
  | 'openrouter'
  | 'deepseek'
  | 'together'
  | 'baseten'
  | 'zai'
  | 'qwen'
  | 'qwen-chat-template'
  | 'chat-template'
  | 'string-thinking'
  | 'ant-ling'

export interface DiscoveredModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: Array<'text' | 'image'>
  reasoning?: boolean
  thinkingLevelMap?: ThinkingLevelMap
}

export interface ModelSummary {
  input?: Array<'text' | 'image'>
  id: string
  name: string
  provider: string
  reasoning: boolean
  /** 该模型真实支持的思考力度档（含 'off'；引擎按 pi 目录判定） */
  thinkingLevels: ThinkingLevelWithOff[]
  /** 原始思考档位映射（供设置页编辑内置/自定义模型时无损回显） */
  thinkingLevelMap?: ThinkingLevelMap
  /** 当前模型生效的兼容覆盖 */
  compat?: ProviderCompatDef
  contextWindow: number
  maxTokens: number
  /** 是否用户添加（缺省 false = pi 目录原生）；默认模型设置 UI 锁 id */
  userDefined?: boolean
  /** 有效压缩触发阈值占比（pi reserve 制真值：1 − min(16384, ctx/4)/ctx）；
      指示器预警线画它，小窗模型显著前移（20K 窗 ≈75%）。缺省回落 0.9 */
  compactionThresholdRatio?: number
}

/**
 * 用户自定义模型定义（与 protocol/types.ts ModelDef 镜像；引擎侧补默认值构建）。
 * pi 输入模态只有 text | image（视频/PDF 无对应字段）。
 * thinkingLevelMap：各档映射（string = 启用下发值，null = 显式禁用）。
 */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 完整档位（含 'off'）：model.thinkingLevels 的元素类型 */
export type ThinkingLevelWithOff = 'off' | ThinkingLevel

export interface ModelDef {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: Array<'text' | 'image'>
  reasoning?: boolean
  thinkingLevels?: ThinkingLevel[]
  thinkingLevelMap?: ThinkingLevelMap
  /** 压缩参数覆盖 —— 盘上兼容字段：pi 不读、引擎不消费（触发线 = pi
      reserve 制 + 窗口自适应），仅为旧盘上数据保留 */
  compaction?: CompactionParamsOverride
  /** 思考预算（token 按档位）：推理模型思考硬钳制，防小窗输出
      预算被吃光。设置 UI 在「高级」折叠 */
  thinkingBudgets?: ThinkingBudgetsOverride
  /** 模型级端点兼容覆盖 */
  compat?: ProviderCompatDef
}

/** 思考预算（token 按档位），镜像 protocol/types.ts；xhigh/max 档引擎侧归 high */
export interface ThinkingBudgetsOverride {
  minimal?: number
  low?: number
  medium?: number
  high?: number
}

/** provider / model 级兼容覆盖（高级面），镜像 protocol/types.ts */
export interface ProviderCompatDef {
  thinkingFormat?: ThinkingFormat
  supportsReasoningEffort?: boolean
  supportsDeveloperRole?: boolean
  thinkingTokenBudgetField?: 'thinking_budget' | 'thinking_budget_tokens' | 'thinking_token_budget'
  supportsThinkingTokenBudget?: boolean
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  forceAdaptiveThinking?: boolean
  supportsTemperature?: boolean
}

/** 压缩触发参数的用户覆盖（ModelDef.compaction 的形状，镜像 protocol/types.ts） */
export interface CompactionParamsOverride {
  /** 占比触发线 (0,1]；默认 0.9 */
  thresholdRatio?: number
  /** 绝对余量下限（token）；默认 8192 */
  roomFloorTokens?: number
}

/** 自定义 provider 定义（与 protocol/types.ts CustomProviderDef 镜像；key 走 credentials 单独管理） */
export interface CustomProviderDef {
  /** custom/<slug> 形式 */
  id: string
  name: string
  baseUrl: string
  /** 模型 id 简写列表（与 modelDefs 合并注册，同 id 时 modelDefs 优先） */
  models: string[]
  /** 模型完整定义（带上下文/输出/模态/推理） */
  modelDefs?: ModelDef[]
  /** 端点 API 方言（缺省 openai-completions；anthropic 填根地址、openai 系带 /v1） */
  apiFormat?: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
  /** 禁用模型：不注册进 provider，下拉不出现 */
  disabledModels?: string[]
  /** 整 provider 禁用：保留定义不注册 */
  disabled?: boolean
  /** 端点兼容覆盖（高级面，仅 openai 系方言消费） */
  compat?: ProviderCompatDef
}

/**
 * 内置 provider 的本地调整（与 protocol/types.ts ProviderOverrideDef 镜像）：
 * baseUrl 空串 = 沿用官方端点；models = 用户新增（与目录并存）；disabledModels = 目录禁用。
 */
export interface ProviderOverrideDef {
  providerId: string
  baseUrl: string
  models?: ModelDef[]
  disabledModels?: string[]
}

export interface CustomProvidersPayload {
  providers: CustomProviderDef[]
  overrides: ProviderOverrideDef[]
}

export {}
