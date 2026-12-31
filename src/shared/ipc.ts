/**
 * Electron 三端契约（renderer ↔ preload ↔ main）。
 * 只放 channel 常量与载荷类型，禁止任何运行时依赖。
 *
 * 注意分界：这是"壳内部"的契约；跨项目复用的引擎协议在 src/protocol/，
 * 两者不要混用 —— 引擎换宿主时壳契约不受影响。
 */
import type { ShortcutOverrides } from './shortcuts'

export const IPC = {
  filesAction: 'files:action',
  filesConfigureEditor: 'files:configure-editor',
  attachmentsPick: 'attachments:pick',
  attachmentsClipboard: 'attachments:clipboard',
  attachmentsPickDirectory: 'attachments:pick-directory',
  attachmentsFromFile: 'attachments:from-file',
  attachmentsImportSelection: 'attachments:import-selection',
  attachmentsReleaseSelection: 'attachments:release-selection',
  attachmentsOpenDirectory: 'attachments:open-directory',
  attachmentsPreview: 'attachments:preview',
  attachmentsRead: 'attachments:read',
  attachmentsAction: 'attachments:action',
  /** renderer → main：选择目录或 .zip 导入技能（路径不经 renderer，main 弹窗后直调 Host） */
  skillsImport: 'skills:import',
  /** renderer → main：选择保存位置导出技能为 .zip */
  skillsExport: 'skills:export',
  /** renderer → main：经 Host 核验后在系统文件管理器打开技能目录 */
  skillsReveal: 'skills:reveal',
  /** renderer → main：经 Host 核验后在系统文件管理器打开子智能体定义目录 */
  agentsReveal: 'agents:reveal',
  /** renderer → main：选择插件目录或 .zip 安装（路径不经 renderer，main 弹窗后直调 Host plugins.install） */
  pluginsInstall: 'plugins:install',
  /** renderer → main：经 Host 核验后在系统文件管理器打开插件目录 */
  pluginsReveal: 'plugins:reveal',
  /** MCP Apps 宿主专属通道（插件座 §5.3）：全部经 handleTrusted 校验窗口角色与文档代次，
   * Main 独占 token / generation 并转 Host；沙箱代理只拿 sandboxUrl */
  mcpAppsPrepare: 'mcp-apps:prepare',
  mcpAppsCancel: 'mcp-apps:cancel',
  mcpAppsClose: 'mcp-apps:close',
  mcpAppsCallTool: 'mcp-apps:call-tool',
  mcpAppsReadResource: 'mcp-apps:read-resource',
  mcpAppsCapture: 'mcp-apps:capture',
  mcpAppsPageToolsSync: 'mcp-apps:page-tools-sync',
  mcpAppsPageToolRespond: 'mcp-apps:page-tool-respond',
  mcpAppsBindDraft: 'mcp-apps:bind-draft',
  /** main → renderer：引擎 mcpApps.* 事件按实例归属窗口定向转发（载荷 = protocol RpcEvent） */
  mcpAppsEvent: 'mcp-apps:event',
  /** 对话内 HTML 可视化专属通道：全部经 handleTrusted 校验窗口角色与文档代次。renderer 只拿临时展示授权 URL；
   * 页面字节由 Main 向 Host 核持久引用后经私有 stdio 取得，不经 renderer（docs/模块/对话内HTML可视化.md） */
  htmlRenderAcquire: 'html-render:acquire',
  htmlRenderRelease: 'html-render:release',
  /** 查看成品源码 / 复制：按原字节回传冻结页面 */
  htmlRenderSource: 'html-render:source',
  /** 另存 HTML：原生保存对话框选目标，按原字节导出 */
  htmlRenderExport: 'html-render:export',
  /** 页面经消息桥请求打开的外链：只收 http(s)，走系统浏览器 */
  htmlRenderOpenLink: 'html-render:open-link',
  /** 查看器登记当前主题：预览与测量按同一主题出图 */
  htmlRenderTheme: 'html-render:theme',
  /** main → renderer：某份展示文档的 frame 被页面自己导到了外部地址、已落成错误页（展示块需要重新装载） */
  htmlRenderLost: 'html-render:lost',
  /** renderer → main：查询 Agent 引擎服务连接状态 */
  appStatus: 'app:status',
  appRestart: 'app:restart',
  /** renderer → main：引擎方法通用代理（载荷 { method, params }；白名单校验在 ipc/engine.ts） */
  engineRequest: 'engine:request',
  desktopSubmit: 'workspace:submit',
  desktopSubmission: 'workspace:submission',
  browserControlNotice: 'browser:control-notice',
  browserControlResponse: 'browser:control-response',
  browserSettingsGet: 'browser-settings:get',
  browserSettingsSet: 'browser-settings:set',
  browserSettingsChanged: 'browser-settings:changed',
  externalBrowserStatus: 'external-browser:status',
  externalBrowserConnect: 'external-browser:connect',
  externalBrowserDisconnect: 'external-browser:disconnect',
  externalBrowserSetAlias: 'external-browser:set-alias',
  externalBrowserSelectProfile: 'external-browser:select-profile',
  externalBrowserAddEndpoint: 'external-browser:add-endpoint',
  externalBrowserRemoveEndpoint: 'external-browser:remove-endpoint',
  externalBrowserAddIsolated: 'external-browser:add-isolated',
  externalBrowserLaunchIsolated: 'external-browser:launch-isolated',
  externalBrowserRemoveIsolated: 'external-browser:remove-isolated',
  externalBrowserSetCustomPath: 'external-browser:set-custom-path',
  externalBrowserOpenExtDir: 'external-browser:open-ext-dir',
  im3PagesList: 'im3-pages:list',
  im3PagesPresent: 'im3-pages:present',
  workspaceStatusRequest: 'workspace:status-request',
  workspaceStatusResult: 'workspace:status-result',
  /** main → renderer：引擎事件流转发（载荷 = protocol RpcEvent） */
  engineEvent: 'engine:event',
  /** renderer → main：审批裁决专属通道（不经 engine:request 通用代理 —— 审批是
      安全边界，宿主侧裁决走独立通道，与「工具结果不经 renderer 转发」同理；
      载荷 { requestId, approved }，直达引擎 approval.respond） */
  approvalRespond: 'approval:respond',
  /** renderer → main：回答挂起中的 ask_user（交互座 4c-2；approvalRespond 同款
      宿主侧人机裁决通道；载荷 { requestId, answers }，直达引擎 question.respond） */
  questionRespond: 'question:respond',
  /** renderer → main：裁决方案审批（交互座 4c-3；同款专属通道；载荷
      { requestId, approved, message? }，直达引擎 plan.respond） */
  planRespond: 'plan:respond',
  /** renderer → main：保存/拒绝挂起中的私密凭据卡（通用凭据请求；专属通道，直达引擎 secret.respond；
      值仅在本次 IPC 与私有 stdio 中传输，不进通用代理、事件或聊天记录） */
  secretRespond: 'secret:respond',
  /** renderer → main：写入 API key（safeStorage 落盘 + 推给引擎） */
  credentialsSet: 'credentials:set',
  /** 仅授权当前版本的凭据使用已适配的托管搜索。 */
  credentialsHostedSearch: 'credentials:hosted-search',
  /** renderer → main：删除单条 API key（壳侧落盘移除 + 引擎内存表移除） */
  credentialsRemove: 'credentials:remove',
  /** renderer → main：读单个 provider 的 key 明文（设置页全量回显用） */
  credentialsGet: 'credentials:get',
  /** renderer → main：查询 key 配置状态与版本 */
  credentialsList: 'credentials:list',
  /** renderer → main：凭据链路健康状态（损坏降级/safeStorage 不可用的 UI 呈现源） */
  credentialsStatus: 'credentials:status',
  /** renderer → main：读自定义 provider 定义（name/baseUrl/模型列表 + 内置覆盖） */
  customProvidersGet: 'custom-providers:get',
  /** renderer → main：全量写自定义 provider 定义（落盘 + 推引擎 sync） */
  customProvidersSet: 'custom-providers:set',
  /** renderer → main：读会话级偏好（选中模型/思考力度） */
  settingsGet: 'settings:get',
  /** renderer → main：写会话级偏好（字段合并语义，落 ~/.cogent/settings.json） */
  settingsSave: 'settings:save',
  /** renderer → main：扫描存储根统计磁盘占用（设置页·存储分区；只读，无载荷） */
  storageUsage: 'storage:usage',
  /** renderer → main：弹系统目录选择框（创建项目/工作区绑定用）；返回所选绝对路径或 null */
  workspacePickDirectory: 'workspace:pick-directory',
  /** renderer → main：按存储根/项目身份打开目录（项目「在资源管理器中打开」等）；
      成功返回 null，失败返回错误串（shell.openPath 的口径，供调用方呈现） */
  shellOpenPath: 'shell:open-path',
  /** renderer → main：打开（或聚焦已开的）运行时控制台窗口 */
  consoleOpen: 'console:open',
  /** renderer → main：打开（或聚焦已开的）内嵌页面 demo 窗口（阶段 3a 验收载体） */
  embeddedOpen: 'embedded:open',
  /** webview guest preload → main：取页面级凭证（一次性票据 + HTTP 门端口）；
      仅 webview 型 guest 可调（ipc/guest.ts 校验 sender） */
  guestCredentials: 'cogent:guest:credentials',
  /** renderer → main：窗口控制（最小化 / 切换最大化 / 关闭）——自绘 header 专用；作用于发起窗口 */
  windowMinimize: 'window:minimize',
  windowMaximizeToggle: 'window:maximize-toggle',
  windowClose: 'window:close',
  /** main → renderer：closeBehavior=ask 时要求弹「关闭窗口时」自绘询问弹窗（无载荷） */
  windowAskClose: 'window:ask-close',
  /** renderer → main：询问弹窗的裁决（payload: WindowCloseAnswer；remember 落盘由
      renderer 经 settings:save 完成，main 只执行动作；cancel = 弹窗关闭/取消） */
  windowConfirmClose: 'window:confirm-close',
  /** renderer → main：弹系统 toast（payload: NotifyToastPayload；条件判定在
      renderer 单一源，main 只展示 —— silent，点击聚焦主窗口） */
  notifyToast: 'notify:toast',
  /** renderer → main：选自定义声音文件（payload: 三类之一；拷进 ~/.cogent/sounds/
      后返回纯文件名，用户取消返回 null） */
  soundPickFile: 'sound:pick-file',
  /** renderer → main：清除自定义声音文件（payload: 三类之一；删 sounds/ 文件） */
  soundClearFile: 'sound:clear-file',
  /** renderer → main：打开系统通知设置页（Win/macOS URI；Linux 无统一入口不注册） */
  openNotificationSettings: 'shell:open-notification-settings',
  /** renderer → main：查系统通知开关快照（Windows 注册表 ToastEnabled；无变更
      事件只能快照，OS 限制）。enabled: false = 系统层已关；null = 查不到
      （非 Windows / 键缺失按默认开 / 查询失败） */
  notifySystemStatus: 'notify:system-status',
  /** main → renderer：最大化状态变化（payload: boolean isMaximized） */
  windowState: 'window:state-changed'
} as const

/** shell:open-path 的领域身份：存储根 / 观测落盘目录 / 已登记项目根（路径只由 main 求值） */
export type DirectoryOpenTarget =
  | { kind: 'storage' }
  | { kind: 'inspect' }
  | { kind: 'project'; projectId: string; rootIndex: number }

/** MCP Apps 面板实例（renderer 侧只拿这些；token/generation 留在 Main） */
export interface McpAppsOpenPanel {
  officeReferences?: true
  initialToolInput?: Record<string, unknown>
  initialToolResult?: { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }
  instanceId: string
  generation: number
  sandboxId: string
  /** cogent-sandbox://shell-<sandboxId>/index.html（外层代理壳） */
  sandboxUrl: string
  resourceUri: string
  serverName: string
  protocolVersion: string
  hostCapabilities: { experimental: Record<string, object> }
}

export type { McpAppsPageTool } from '../protocol'

/** 可视化展示授权（renderer 侧只拿这些；grant 留在 Main，URL 是临时能力，不进转录） */
export interface HtmlRenderView {
  leaseId: string
  /** cogent-html://<grant>/page.html */
  url: string
  title: string
  sha256: string
  height: number
  heights?: Array<[number, number]>
  /** Host 登记的内嵌图片数；放大查看用 `${imageUrlBase}${index}` */
  imageUrlBase: string
}

/** frame 丢失通知：该租约的页面文档已不在 frame 里（页面把自己导到了父文档策略拒绝的地址，那里落了一页错误页）。
 * 授权本身没有失效，渲染端据此重挂或提示重新装载。 */
export interface HtmlRenderLost { leaseId: string }

export type { HtmlRenderThemeWire } from '../protocol'

/** 存储根顶层条目（storage:usage 响荷）：目录条目的 bytes = 递归累计 */
export interface StorageUsageEntry {
  /** 顶层文件名 / 目录名（如 sessions、settings.json） */
  name: string
  dir: boolean
  bytes: number
}

/** storage:usage 响荷：存储根绝对路径 + 顶层条目占用（totalBytes = 条目之和）。
 * 归类成展示分类是渲染层的纯函数（features/settings/storage-view.ts），壳契约只报事实 */
export interface StorageUsageResult {
  root: string
  totalBytes: number
  entries: StorageUsageEntry[]
}

/** toast 载荷：文案由 renderer 生成（main 无语言上下文，学 zcode 拒绝兜底文案） */
export interface NotifyToastPayload {
  title: string
  body: string
}

/** 提醒的三类事件（声音文件选择/清除与设置字段共用的键） */
export type NotifyKind = 'turn-done' | 'approval' | 'question'
export const NOTIFY_SOUND_FILE_FIELDS = {
  'turn-done': 'turnDoneSoundFile',
  approval: 'approvalSoundFile',
  question: 'questionSoundFile'
} as const satisfies Record<NotifyKind, keyof SettingsFile>
export type SoundFileField = (typeof NOTIFY_SOUND_FILE_FIELDS)[NotifyKind]

/** 「关闭窗口时」询问弹窗的裁决：action = 用户所选动作（cancel 仅复位询问态）；
    remember = 勾了「不再询问」（cancel 时忽略） */
export interface WindowCloseAnswer {
  action: 'minimize' | 'quit' | 'cancel'
  remember: boolean
}

/** 引擎服务连接状态（诊断用；UI 可据此提示"引擎未就绪"） */
export interface AppStatus {
  browserControlVersion?: 1
  browserActions?: import('../protocol').BrowserAction[]
  browserFeatures?: import('../protocol').BrowserFeature[]
  workspaceContextVersion?: 1
  workspaceReferenceSources?: import('../protocol').WorkspaceReferenceKind[]
  state: 'starting' | 'running' | 'stopped' | 'failed'
  /** 引擎实际运行的 Node 版本（握手时上报） */
  nodeVersion: string | null
  /** state=failed 时的原因，供日志/UI 呈现 */
  error: string | null
}

/** guest:credentials 响应：一次性票据（30s，兑换即焚）+ HTTP 门端口 */
export interface GuestCredentialsResult {
  ticket: string
  expiresAt: number
  httpPort: number
  /** 本次签发的档位（demo 页 = write：列会话/发起对话/收事件流） */
  scope: 'readonly' | 'write'
}

/** key 配置状态（credentials:list 响应）：含不透明版本与授权；明文只走 credentials:get 单取 */
export interface ApiKeyStatus {
  revision?: string
  hostedSearch?: import('../protocol').ModelCredential['hostedSearch']
  providerId: string
  keyConfigured: boolean
}

/**
 * 凭据链路健康状态（credentials:status 响应）。error 非 null = 启动期降级
 * （文件损坏/跨机器 DPAPI 不匹配/safeStorage 不可用）：凭据不注入引擎，
 * 设置页呈现引导用户重输 key（成功写入即自愈）。
 */
export interface CredentialsStatus {
  error: string | null
}

/**
 * 会话级偏好文件形状（settings:get / settings:save 的载荷；盘上 settings.json）。
 * 此前 preload 用 Record<string, unknown> 宽类型，renderer 只能自造镜像且已漂移
 * （漏 activeProviderId）—— 形状在此单点定义，三端同源。
 */
export interface SettingsFile {
  fileEditor?: string
  version: 1
  activeModelId?: string
  /** 新会话默认的 provider；与 activeModelId / thinkingLevel 整组保存，已有会话另存摘要。 */
  activeProviderId?: string
  thinkingLevel?: string
  /** 新会话默认权限（开关两态 —— 开 = auto、关/缺省 = ask；
      plan 不进默认，plan 是临时切入的工作方式而非开局常态，2026-11-11 拍板） */
  defaultPermissionMode?: 'ask' | 'auto'
  /** 聊天输入框的发送组合键（其余 Enter 组合换行）；缺省 = 'enter'（首发行为） */
  sendShortcut?: 'enter' | 'shift+enter' | 'ctrl+enter'
  /** 键盘快捷键覆盖（动作 id → 组合 token，缺省走共享登记表默认键位） */
  shortcuts?: ShortcutOverrides
  /** 关闭最后一个窗口的行为（main 侧 close 拦截消费）：minimize = 隐藏到
      系统托盘（托盘点击恢复/右键退出）、quit = 直接退出、ask = 每次询问；
      缺省 = 'ask'（用户拍板：首启即问一次，「不再询问」把选择固化下来） */
  closeBehavior?: 'minimize' | 'quit' | 'ask'
  /** Chromium 硬件加速开关：false = main 在 app ready 前调
      disableHardwareAcceleration（规避部分显卡/驱动导致的白屏、闪退、渲染
      异常）；缺省 = true（Electron 默认开）。只在启动期消费，改后重启生效 */
  hardwareAcceleration?: boolean
  /** —— 通知与提示音（触发条件 × 呈现方式正交，见 docs/模块/通知与提醒.md）—— */
  /** 轮次完成的提醒条件：always / never / unfocused（缺省，聚焦时不打扰） */
  turnDoneNotify?: 'always' | 'never' | 'unfocused'
  /** 权限请求时提醒（approval.request）；缺省开 */
  approvalNotify?: boolean
  /** 等待回答时提醒（question.asked）；缺省开 */
  questionNotify?: boolean
  /** 呈现方式 · 系统 toast（main 侧 Electron Notification，点击聚焦窗口）；
      缺省关（用户定调声音为主） */
  toastEnabled?: boolean
  /** 呈现方式 · 提示音（renderer 内置音频/自定义文件）；缺省开 */
  soundEnabled?: boolean
  /** 提示音音量 0–1（内置音频与自定义文件共用 GainNode）；缺省 0.5 */
  soundVolume?: number
  /** 内置提示音的音调参数（400–1200，保留既有存储值域）；缺省 660 对应原音。
      通过 AudioBufferSourceNode.playbackRate = soundPitch / 660 调整；自定义文件不变调 */
  soundPitch?: number
  /** 自定义声音文件（~/.cogent/sounds/ 下纯文件名，三类独立；缺省 = 内置提示音） */
  turnDoneSoundFile?: string
  approvalSoundFile?: string
  questionSoundFile?: string
  /** 对外 MCP Server（阶段 5a）：enabled = main 在 Host 启动后铸凭据写
      mcp-access.json；allowWrites 决定凭据档位（write = 写组工具注册）。
      文件级配置（手编 settings.json），首发不做设置页 UI */
  externalMcp?: { enabled: boolean; allowWrites: boolean }
}

/** 壳内普通设置可写字段，文件授权和出口配置有各自的所有者。 */
export type RendererSettingsPatch = Partial<Omit<SettingsFile, 'version' | 'fileEditor' | 'externalMcp' | SoundFileField>>

/** 浏览器控制设置快照（browser-settings:get / browser-settings:set 返回） */
export interface BrowserSettingsSnapshot {
  aiControlEnabled: boolean
  im3BrowserEnabled: boolean
  im3PreviewButtonEnabled: boolean
  isIm3Plugin: boolean
  defaultOpenBrowser: 'builtin' | 'chrome' | 'edge'
}

export interface BrowserSettingsPatch {
  aiControlEnabled?: boolean
  im3BrowserEnabled?: boolean
  im3PreviewButtonEnabled?: boolean
  defaultOpenBrowser?: 'builtin' | 'chrome' | 'edge'
}

export interface ExternalBrowserStatusWire {
  extensionId: string
  extensionDir: string | null
  listeningPort: number | null
  profiles: Array<{
    installId: string
    id: string
    alias: string
    browser: 'chrome' | 'edge'
    connected: boolean
    selected: boolean
    attachedCount: number
  }>
  directEndpoints: Array<{
    id: string
    label: string
    url: string
    connected: boolean
    targetCount: number
    browserLabel?: string
  }>
  isolatedProfiles: Array<{
    id: string
    label: string
    browser: 'chrome' | 'edge'
    running: boolean
    executableFound: boolean
  }>
  customPaths: { chrome?: string; edge?: string }
}

export type Im3PreviewContainer = 'main' | 'dialog' | 'popup' | 'tabs-window'

export interface Im3PagePreviewItem {
  page: string
  title: string
  url: string
  container: Im3PreviewContainer
  state: 'visible' | 'background'
  busy: boolean
  capturedAt?: number
  stale?: boolean
  jpeg?: Uint8Array
}

export interface Im3PagesListParams {
  /** 指定单页刷新（例如悬停或点击刷新按钮）；省略时只刷当前可见与 AI 操作中的页 */
  refresh?: string
  /** 是否同时刷新全部页面（点击顶部全部刷新按钮时使用） */
  refreshAll?: boolean
}

export interface Im3PagesListResult {
  allowed: boolean
  reason?: string
  items: Im3PagePreviewItem[]
}

export interface Im3PagesPresentResult {
  displayed: boolean
  reason?: string
}
