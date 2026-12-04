/**
 * Host —— 独立 Node 进程入口，Cogent 的"引擎"。
 *
 * 为什么是独立进程（决定 21，见 docs/架构.md）：
 * - pi 要求 Node >= 22.19，Host 优先使用自带官方 Node 22（resources/runtime），
 *   引擎运行时与 Electron 发版周期分离；
 * - 工具执行（shell / 文件写入）需要崩溃隔离：Host 挂了不拖垮壳；
 * - abort 可以硬杀到进程级；Electron 不在也能跑（headless，远程模式的地基）。
 *
 * 纪律（目录即边界）：
 * - 只允许依赖 pi-* 与 ../protocol，禁止 import Electron / renderer 代码；
 * - 无头运行：stdin 进请求，stdout 出响应/事件，stderr 只出诊断日志；
 * - 它不知道"窗口"的存在，任何 Node 宿主都能拉起它。
 *
 * 防御边界（本项目防御政策的示范位）：不可信输入 = stdin 帧 + HTTP 门
 * 请求体（阶段 2a 起），校验只发生在 handleFrame 入口（JSON 解析 +
 * isRpcRequest + 参数显式收窄），两个传输门共用同一守卫与注册表（决定 22：
 * 注册表单一，门只管帧进帧出）；handler 内部信任协议类型，不做二次防御。
 *
 * 启动期（async main）：ModelRuntime.create 是异步（目录装载），pi AgentSession
 * 的请求路由/鉴权都挂在它上 —— 必须先建再装配会话运行时，main() 收拢全部
 * 启动序列，拒绝顶层零散 await。
 */
import { providersSchema, defaultsSchema } from './runtime/business-config'
import { acquireStorageLease, closeStorageLease } from '../node/storage-lease'
import { runShutdownSteps } from '../node/shutdown'
import { RuntimeToolchainManager, verifyRuntimeIntegrityAsync } from '../node/runtime-toolchain'
import { appendFileSync, mkdirSync } from 'node:fs'
import { validateSearchQuery } from './runtime/search/validation'

import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { validateTitleSettings } from './runtime/session-title-config'
import { isAbsolute, join } from 'node:path'
import { getStorageDirName } from '../shared/brand'
import {
  PROTOCOL_VERSION,
  ProtocolError,
  RpcErrorCode,
  isRpcEvent,
  isRpcRequest,
  toRpcError,
  type ApprovalRespondParams,
  type CapabilityIssueParams,
  type PlanRespondParams,
  type QuestionRespondParams,
  type CredentialsListResult,
  type SessionArchiveParams,
  type CredentialsSetParams,
  type InitializeParams,
  type InitializeResult,
  type SkillExportParams,
  type SkillImportParams,
  type SkillImportResult,
  type SkillListResult,
  type SkillReadResult,
  type SkillRevealResult,
  type SkillSaveParams,
  type SkillScope,
  type SkillSetEnabledParams,
  type SkillWriteResult,
  type PluginInstallParams,
  type PluginInstallResult,
  type PluginRevealResult,
  type SubmittedSkillRef,
  type PermissionMode,
  type ProtocolEvents,
  type ProvidersCustomSyncResult,
  type RpcEvent,
  type RpcResponse,
  type SessionCompactParams,
  SessionContinueParams,
  type SessionMessagesParams,
  type SessionSetPermissionParams,
  type SessionSetPlanModeParams,
  type SessionSetPinnedParams,
  type SessionRenameParams,
  type ThinkingLevelWithOff
} from '../protocol'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { CredentialRegistry } from './runtime/credentials'
import { createArchiveExtractor } from './runtime/archive/client'
import { GuestSessionAccess } from './http/guest-access'
import { SessionManager } from './runtime/session'
import { ProjectRegistry } from './runtime/project'
import { ApprovalRegistry } from './runtime/approvals'
import { McpConfigStore } from './runtime/mcp-config'
import { McpTrustStore } from './runtime/mcp-trust'
import { McpRuntimeManager } from './runtime/mcp-runtime'
import { McpSecretBridge } from './runtime/mcp-secrets'
import { McpOAuthController } from './runtime/mcp-oauth'
import { McpElicitationService } from './runtime/mcp-elicitation'
import { mcpHandlers, parseMcpSecretSnapshot, parseMcpReferences } from './runtime/mcp-handlers'
import { SkillStore } from './runtime/skill-store'
import { PluginStore } from './runtime/plugin-store'
import { pluginHandlers } from './runtime/plugin-handlers'
import { FileLeaseBridge } from './runtime/file-views/lease-bridge'
import { McpAppsOwner } from './runtime/mcp-apps-owner'
import { OfficeRuntimeOwner } from './runtime/office-runtime-owner'
import { applyToolchainEnvironment, describeToolchain, resolveToolchainLayout } from './runtime/toolchain-env'
import type { McpAppsCloseParams, McpAppsPrepareParams, McpAppsPrepareResult, McpAppsPageToolRespondParams, McpAppsPageToolsSyncParams, McpAppsBindDraftParams, McpAppsCallToolParams, McpAppsReadResourceParams } from '../protocol'
import { InspectStore, JsonStorageDriver } from './storage'
import { startHttpRpc } from './http/server'
import { createCapabilityStore, createRootSecret } from './http/auth'
import { AttachmentConfig, attachmentHandlers } from './runtime/attachment-config'
import { FileService } from './runtime/files/reader'
import { FileViewsService } from './runtime/file-views/service'
import { fileViewHandlers } from './runtime/file-views/handlers'
import { outputHandlers } from './runtime/outputs/handlers'
import { changeHandlers } from './runtime/changes/handlers'
import { fileHandlers } from './runtime/files/handlers'
import { isDirectoryRef } from '../shared/attachments'

/**
 * 存储根：第一方数据唯一根（见 docs/模块/工作区与项目.md）。
 * COGENT_HOME 覆盖口供冒烟测试指临时目录（同 COGENT_NODE_BIN 手法）；
 * 第 2 步把 main 侧凭据 store 也迁到同根（引擎是纯 Node，自算 home 零 Electron）。
 * PI_CODING_AGENT_DIR 的归位不在这 —— 那行赋值在 pi 加载之后才执行、对
 * tools-manager 的 TOOLS_DIR 冻结无效，已上移到入口 index.ts（wrapper）。
 */
const STORAGE_ROOT = process.env.COGENT_HOME || join(homedir(), getStorageDirName())

/**
 * 生态兼容根（~/.agents）：zcode 等工具装技能的中立目录，技能座只读发现
 * （写路径仍走 .cogent，见 skill-store 头注释）。集成测试经 HOME 覆写
 * （harness 把 USERPROFILE/HOME 指进临时根）自动隔离，无需独立覆盖口。
 */
const AGENTS_ROOT = join(homedir(), '.agents')
/** Claude 生态兼容根（~/.claude）：只读发现（与 .agents 同款隔离语义） */
const CLAUDE_ROOT = join(homedir(), '.claude')
/** 随包内置技能目录（由主进程经环境变量显式注入，未设则不挂内置层以保持测试隔离） */
const BUNDLED_SKILLS_DIR = process.env.COGENT_BUNDLED_SKILLS_DIR?.trim() || undefined
/** 随包内置插件目录（镜像 COGENT_BUNDLED_SKILLS_DIR；只读不可删，仅支持禁用） */
const BUNDLED_PLUGINS_DIR = process.env.COGENT_BUNDLED_PLUGINS_DIR?.trim() || undefined

// 方言模块预热：pi-ai 的 API 方言是**首次请求时**才动态 import（lazyApi），
// 冷启动会拉起整个厂商 SDK，首次文件访问可占数秒；文件打开慢已由探针确认，
// 但不能仅凭等待就断言是 Defender 扫描。预热复用同一模块缓存，降低首句延迟。
// 首次握手响应后后台预加载 Cogent 支持的全部三个方言 ——
// 与懒加载命中同一模块缓存（exports 子路径与 lazy 相对 import 解析到同一
// 文件 URL），首请求直接热。预热失败不炸启动（allSettled + 不 await）：
// 退回懒加载语义，不比没预热差。
function prewarmProviderApis(): void {
  void Promise.allSettled([
    import('@earendil-works/pi-ai/api/anthropic-messages'),
    import('@earendil-works/pi-ai/api/openai-completions'),
    import('@earendil-works/pi-ai/api/openai-responses')
  ])
}

async function main(): Promise<void> {
  // 只记录阶段与进程启动后的累计耗时，凭据、请求参数和会话内容不进启动日志。
  const startup = (stage: string): void => {
    process.stderr.write(`[startup] +${Math.round(process.uptime() * 1000)}ms ${stage}\n`)
  }
  const storageLease = await acquireStorageLease(STORAGE_ROOT, 'host')
  // 托管工具链投影（托管依赖体系）：随包 Node + Node 工具箱 + 完整 Python + 原生办公 CLI + 随包字体 → Host 子进程环境
  //（Agent Shell / 插件 stdio MCP / 办公 worker 共用）；不劫持系统 python3/node，overlay 定址在用户可写目录 STORAGE_ROOT
  const toolchain = resolveToolchainLayout(process.env.COGENT_RUNTIME_RESOURCES_DIR?.trim() || undefined, STORAGE_ROOT)
  if (toolchain.toolchainDir !== undefined) {
    startup('校验随包工具链完整性')
    const checked = await verifyRuntimeIntegrityAsync(toolchain.toolchainDir)
    if (!checked.ok) throw new Error(`随包工具链校验失败，请修复安装：${checked.errors.slice(0, 5).join('；')}`)
    new RuntimeToolchainManager(STORAGE_ROOT, process.env.COGENT_RUNTIME_RESOURCES_DIR ?? null).pruneInactive()
    startup('随包工具链完整性通过')
  }
  const toolchainEnv = applyToolchainEnvironment(toolchain, process.env, STORAGE_ROOT)
  if (toolchainEnv.ready) for (const change of toolchainEnv.changes) process.stderr.write(`[toolchain] ${change}\n`)
  else process.stderr.write('[toolchain] 未装配托管运行时（COGENT_RUNTIME_RESOURCES_DIR 缺省或布局缺失），脚本依赖系统环境\n')
  startup('初始化模型运行时')
  // pi 运行时（模型目录 + 鉴权 + 请求路由）：底层配**空 CredentialStore** ——
  // Cogent 的 key 真源是壳侧 safeStorage（经 initialize/credentials.set 进
  // 引擎内存表），绝不让 pi 读写 ~/.pi 的 auth.json（探针实证的内存方案：
  // 空 store + setRuntimeApiKey overlay）
  const emptyCredentialStore = {
    read: () => Promise.resolve(undefined),
    list: () => Promise.resolve([]),
    modify: () => Promise.resolve(undefined),
    delete: () => Promise.resolve(undefined),
    settled: () => Promise.resolve(undefined)
  }
  const modelRuntime = await ModelRuntime.create({ credentials: emptyCredentialStore, modelsPath: null })
  startup('恢复本地存储与会话')

  /** 引擎单例：凭据表 + 本地 JSON 存储 + 项目注册表 + 会话运行时（构造即恢复盘上数据） */
  const credentials = new CredentialRegistry()
  const storage = new JsonStorageDriver(STORAGE_ROOT)
  // 观测记录落盘（~/.cogent/inspect/*.jsonl，重启回看；构造无 I/O，惰性到会话首用）
  const inspectStore = new InspectStore(STORAGE_ROOT)
  // 装配顺序：projects/approvals 先建（无依赖），sessions 后建（构造即拿到引用；
  // SessionManager 对它们的使用只发生在 submit/respond 期，无构造期回查）
  const projects = new ProjectRegistry(storage)
  // 审批规则表（~/.cogent/approvals.json 单文件，构造即恢复；「始终允许此工作区」）
  const approvals = new ApprovalRegistry(STORAGE_ROOT)
  // MCP 客户端配置（~/.cogent/mcp.json 用户级定义 + 项目级 override 合并，阶段 4a）
  const mcpTrust = new McpTrustStore(STORAGE_ROOT)
  const mcpConfig = new McpConfigStore(STORAGE_ROOT, mcpTrust)
  const mcpSecrets = new McpSecretBridge({ persist: (value) => notify('mcp.oauth.persistState', value) })
  const mcpElicitation = new McpElicitationService(
    (value) => notify('mcp.elicitation.request', value),
    (value) => notify('mcp.elicitation.resolved', value)
  )
  const mcpOAuth: McpOAuthController = new McpOAuthController({
    secrets: mcpSecrets,
    notify: (event) => {
      if (event.method === 'mcp.oauth.openUrl') notify(event.method, event.params)
      else notify(event.method, event.params)
    },
    onAuthenticated: (def, scope) => mcpRuntime.reconnect(def.name, scope)
  })
  const mcpRuntime: McpRuntimeManager = new McpRuntimeManager({
    config: mcpConfig,
    hostRoot: STORAGE_ROOT,
    authProvider: (entry, scope) => mcpOAuth.authProvider(entry.config, scope),
    oauthAuthorized: (def, scope) => mcpOAuth.isAuthorized(def, scope),
    onStatus: (servers, scope) => notify('mcp.statusChanged', { servers, ...scope }),
    onElicitation: (params, context) => mcpElicitation.request(params, context)
  })
  // 插件座（docs/模块/插件座.md）：发现/安装/启停/信任单写者；技能与 MCP 只产出投影给既有两座。
  // 升级/卸载提交索引后立即排空旧版本连接，再把技能根与 MCP 定义交给 SkillStore / McpConfigStore。
  const archiveExtractor = createArchiveExtractor()
  const pluginStore = new PluginStore(join(STORAGE_ROOT, 'plugins'), mcpTrust, {
    extract: archiveExtractor.extract,
    ...(BUNDLED_PLUGINS_DIR !== undefined && { bundledDir: BUNDLED_PLUGINS_DIR }),
    onDrain: (request) => mcpRuntime.drainPlugin(request.pluginId, request.oldStorageKey)
  })
  mcpConfig.setPluginProvider((cwd, projectId) => pluginStore.mcpEntries(cwd, projectId))
  pluginStore.subscribe((reason, pluginId) => notify('plugins.changed', { reason, ...(pluginId !== undefined && { pluginId }) }))
  startup('插件座启动对账')
  for (const error of pluginStore.reconcile().errors) process.stderr.write(`[plugins] ${error}\n`)
  // 技能目录（7 级发现链：bundled 垫底 + 插件技能根 + 用户/项目 .cogent/.agents/.claude + 祖先至 .git）
  const skillStore = new SkillStore(STORAGE_ROOT, AGENTS_ROOT, {
    extract: archiveExtractor.extract,
    claudeRoot: CLAUDE_ROOT,
    ...(BUNDLED_SKILLS_DIR !== undefined && { bundledDir: BUNDLED_SKILLS_DIR }),
    pluginRoots: (cwds) => pluginStore.skillRoots(cwds)
  })
  // MCP Apps 宿主 + 文件租约桥 + 办公运行时（插件座 §5/§6/§7.3）：Host 内单写；McpAppsOwner 的回调与
  // FileLeaseBridge 的服务都延迟绑定（构造期无回查），避开 sessions → apps → fileViews → sessions 的构造环
  // eslint-disable-next-line prefer-const -- 构造环：FileViewsService 依赖 sessions.outputs，只能延迟赋值
  let fileViews!: FileViewsService
  const leaseBridge = new FileLeaseBridge(() => fileViews, () => officeRuntime)
  const officeRuntime = new OfficeRuntimeOwner({
    hostRoot: STORAGE_ROOT,
    workerPath: process.env.COGENT_OFFICE_WORKER?.trim() || join(import.meta.dirname, 'office-worker.js'),
    ...(process.env.COGENT_LIBREOFFICE_KIT_ROOT?.trim() ? { kitRoot: process.env.COGENT_LIBREOFFICE_KIT_ROOT.trim() } : {})
  })
  for (const removed of officeRuntime.cleanup()) process.stderr.write(`[office] 清理过期输出目录：${removed}\n`)
  // eslint-disable-next-line prefer-const -- 构造环：McpAppsOwner 回调引用 sessions，sessions 构造又要 apps
  let sessions: SessionManager
  const mcpApps = new McpAppsOwner({
    runtime: mcpRuntime,
    leaseBridge,
    notify: (method, params) => notify(method, params as ProtocolEvents[typeof method]),
    scopeOfSession: (sessionId) => sessions.mcpScopeOf(sessionId),
    scopeOfDraft: (projectId) => {
      if (projectId === undefined) return { cwd: homedir() }
      const project = projects.get(projectId)
      if (project === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '项目不存在')
      return { projectId, cwd: project.cwds[0] }
    },
    authorizeServerTool: (sessionId, serverName, toolName, args, signal) => sessions.authorizeMcpAppServerTool(sessionId, serverName, toolName, args, signal),
    importCopy: (sessionId, input, signal) => sessions.importMcpAppCopy(sessionId, input, signal),
    audit: (kind, sessionId, metadata) => {
      try {
        const root = join(STORAGE_ROOT, 'plugins')
        mkdirSync(root, { recursive: true })
        appendFileSync(join(root, 'audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), kind, sessionId, ...metadata })}\n`)
        sessions.recordMcpAppEvent(sessionId, kind, metadata)
      } catch (error) { process.stderr.write(`[mcpApps] 审计写入失败：${error instanceof Error ? error.message : String(error)}\n`) }
    },
    onPageToolsChanged: (sessionId) => sessions.syncPageTools(sessionId)
  })
  sessions = new SessionManager(
    credentials,
    storage,
    (method, params) => notify(method, params),
    projects,
    approvals,
    mcpConfig,
    skillStore,
    inspectStore,
    modelRuntime,
    STORAGE_ROOT,
    mcpRuntime,
    mcpElicitation,
    { mcpApps, office: officeRuntime, leaseBridge }
  )
  sessions.runtimeSection = describeToolchain(toolchain)
  mcpRuntime.subscribe(() => mcpApps.invalidateUnavailable())
  const files = new FileService((sessionId, turnId) => sessions.fileContext(sessionId, turnId), undefined,
    [STORAGE_ROOT, ...(process.env.COGENT_DESKTOP_USER_DATA === undefined ? [] : [process.env.COGENT_DESKTOP_USER_DATA])])
  fileViews = new FileViewsService(files, sessions.outputs, undefined, (value) => notify('fileViews.directoryChanged', value), path => sessions.fileRoots.target(path))
  await leaseBridge.ensureEndpoint()
  // 插件 stdio MCP 子进程经 COGENT_LEASE_BRIDGE_URL 读取受控 grant（OfficeRuntimeOwner 不需要：worker 按作业显式拿 url）
  process.env.COGENT_LEASE_BRIDGE_URL = leaseBridge.endpointUrl
  startup('装配请求路由')

  /**
   * 凭据 → pi 运行时联动（内存 overlay 单向同步）：凭据表的每次变更同步
   * setRuntimeApiKey/removeRuntimeApiKey —— pi prompt 前的 hasConfiguredAuth
   * 与请求路由的 auth 解析都读 runtime（内置与 custom/* 一视同仁）。
   * await 应用：credentials.set 响应回宿主前 key 已生效，宿主紧接着的
   * submit 不与之竞态
   */
  const applyRuntimeKey = async (providerId: string, apiKey?: string): Promise<void> => {
    if (apiKey !== undefined) await modelRuntime.setRuntimeApiKey(providerId, apiKey)
    else await modelRuntime.removeRuntimeApiKey(providerId)
  }

  let eventWatermark = 0
  let stdoutBackpressured = false
  process.stdout.on('drain', () => { stdoutBackpressured = false })
  function writeStdout(line: string): void {
    const ok = process.stdout.write(line)
    if (!ok && !stdoutBackpressured) {
      stdoutBackpressured = true
      process.stderr.write('[host] stdout backpressure detected (consumer slower than event stream)\n')
    }
  }
  /** 事件发送：service → 宿主（stdio notification 帧）+ WS 消费者（2c 起双写） */
  function notify<E extends keyof ProtocolEvents>(method: E, params: ProtocolEvents[E]): void {
    const frame: RpcEvent = { jsonrpc: '2.0', method, params, sequence: ++eventWatermark }
    writeStdout(JSON.stringify(frame) + '\n')
    // OAuth 凭据和浏览器指令只沿宿主管道传递；MCP Apps 实例事件只发向持有实例的主窗口，都不广播到 HTTP/WS。
    if (method !== 'mcp.oauth.persistState' && method !== 'mcp.oauth.openUrl' && !method.startsWith('mcpApps.')) broadcastEvent?.(frame)
  }

  /** 响应发送 */
  function reply(response: RpcResponse): void {
    writeStdout(JSON.stringify(response) + '\n')
  }

  // HTTP 门票据 store（决定 23）：一次性短 TTL，消费即焚 —— 与 rootSecret 同属
  // Host 进程内存态，重启全失效（token 生命周期 = Host 进程生命周期）
  const capabilityStore = createCapabilityStore()

  // HTTP 启动完成后记录实际端口，供 stdio 与网络握手查询。
  let httpPort: number | undefined
  // WS 事件广播器（2c）：开门后回填。事件帧出口从 stdio 单出口变双出口
  //（stdout → main 不变 + WS → 在线消费者），同一帧同一时刻双写
  let httpServer: Awaited<ReturnType<typeof startHttpRpc>> | undefined
  let stopping = false
  let shutdownPromise: Promise<void> | undefined
  const requests = new Set<Promise<unknown>>()
  function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise
    stopping = true
    shutdownPromise = (async () => {
      await runShutdownSteps([
        { name: '归档 Worker', close: () => archiveExtractor.dispose() },
        { name: '插件在途写入', close: () => pluginStore.drain() },
        { name: '会话与工具', close: () => sessions.shutdown() },
        { name: 'MCP Apps', close: () => mcpApps.dispose('host-shutdown') },
        { name: 'MCP 交互', close: () => mcpElicitation.dispose() },
        { name: 'OAuth', close: () => mcpOAuth.dispose() },
        { name: 'MCP 连接', close: () => mcpRuntime.disposeAll() },
        { name: 'MCP 凭据桥', close: () => mcpSecrets.dispose() },
        { name: '文件视图', close: () => fileViews.dispose() },
        { name: '文件租约桥', close: () => leaseBridge.dispose() },
        { name: '办公运行时', close: () => officeRuntime.dispose() },
        { name: 'HTTP/WS', close: async () => { await httpServer?.close() } },
        { name: '已受理请求', close: async () => { await Promise.allSettled([...requests]) } }
      ])
      // 任何清理失败时继续持锁，交给宿主确认杀进程或信号退出，不能与新写者重叠。
      await closeStorageLease(storageLease)
    })()
    return shutdownPromise
  }
  let broadcastEvent: ((frame: RpcEvent) => void) | null = null

  /**
   * 握手：宿主确认链路可用，服务上报运行时信息（宿主据此做 Node 版本守卫）。
   */
  async function handleInitialize(params: unknown, transport: 'stdio' | 'network'): Promise<InitializeResult> {
    // 信任边界：params 是外部输入，在此做唯一一次显式校验。
    const p = params as Partial<InitializeParams>
    if (transport === 'stdio') startup('收到 initialize，校验并同步凭据')
    if (typeof p.client !== 'string' || typeof p.protocolVersion !== 'number') {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        'initialize 需要 { client: string, protocolVersion: number }'
      )
    }
    // optional 凭据注入：宿主持久化的 key 灌进引擎内存表（老宿主可不带）。
    // 同步 runtime overlay 后再回握手响应 —— 全部 key 已在 pi 运行时生效
    if (p.credentials !== undefined) {
      if (transport !== 'stdio') {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'initialize 的凭据只接受 stdio 宿主提供')
      }
      credentials.loadAll(p.credentials)
      await Promise.all(
        Object.entries(p.credentials).map(([providerId, c]) => applyRuntimeKey(providerId, c.apiKey))
      )
    }
    if (p.mcpOAuthStates !== undefined) {
      if (transport !== 'stdio') throw new ProtocolError(RpcErrorCode.InvalidParams, 'MCP 凭据只接受 stdio 宿主提供')
      mcpSecrets.sync(parseMcpSecretSnapshot({ oauthStates: p.mcpOAuthStates }))
    }
    if (transport === 'stdio') {
      startup('initialize 完成')
      // 等握手帧发出再预热 SDK，后续网络握手只读服务信息。
      setImmediate(prewarmProviderApis)
    }
    return {
      service: 'cogent-agent',
      protocolVersion: PROTOCOL_VERSION,
      node: process.version,
      // HTTP 门开着才带（装配序保证：HTTP 启动 await 完成先于主循环收帧）
      ...(httpPort !== undefined ? { httpPort } : {})
    }
  }

  /** credentials.set 入口校验：providerId/apiKey 均为非空 string */
  async function handleCredentialsSet(params: unknown): Promise<{ ok: true }> {
    const p = params as Partial<CredentialsSetParams>
    if (typeof p.providerId !== 'string' || p.providerId.length === 0 || typeof p.apiKey !== 'string') {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        'credentials.set 需要 { providerId: string, apiKey: string }'
      )
    }
    credentials.set(p.providerId, p.apiKey)
    await applyRuntimeKey(p.providerId, p.apiKey)
    return { ok: true }
  }

  /** credentials.remove 入口校验：providerId 非空 string */
  async function handleCredentialsRemove(params: unknown): Promise<{ ok: true }> {
    const p = params as Partial<{ providerId: unknown }>
    if (typeof p.providerId !== 'string' || p.providerId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'credentials.remove 需要 { providerId: string }')
    }
    credentials.delete(p.providerId)
    await applyRuntimeKey(p.providerId, undefined)
    return { ok: true }
  }

  /** credentials.list：provider 摘要（keyConfigured 布尔位，key 明文不出引擎） */
  function handleCredentialsList(): CredentialsListResult {
    return { providers: credentials.summaries() }
  }

  /** 测试入口只接身份；密钥、地址与方言均由 Host 当前配置解析，不接前端请求覆盖。 */
  function handleModelsTest(params: unknown) {
    const p = params as Partial<{ providerId: unknown; modelId: unknown }> | null | undefined
    if (typeof p?.providerId !== 'string' || p.providerId.trim().length === 0 ||
        typeof p.modelId !== 'string' || p.modelId.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.test 需要 { providerId: 非空 string, modelId: 非空 string }')
    }
    return sessions.testModel(p.providerId, p.modelId)
  }

  /** 端点模型列表自动发现：校验 baseUrl/apiFormat，复用 Host 内存凭据或传入临时明文 Key */
  function handleModelsDiscover(params: unknown) {
    const p = params as Partial<{ providerId: unknown; baseUrl: unknown; apiFormat: unknown; apiKey: unknown }> | null | undefined
    if (typeof p?.baseUrl !== 'string' || p.baseUrl.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.discover 需要 { baseUrl: 非空 string }')
    }
    if (p.providerId !== undefined && typeof p.providerId !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.discover 的 providerId 必须是 string')
    }
    if (p.apiKey !== undefined && typeof p.apiKey !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.discover 的 apiKey 必须是 string')
    }
    const API_FORMATS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const
    if (p.apiFormat !== undefined && (typeof p.apiFormat !== 'string' || !(API_FORMATS as readonly string[]).includes(p.apiFormat))) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `models.discover 的 apiFormat 必须是 ${API_FORMATS.join('|')} 之一`)
    }
    return sessions.discoverModels({
      baseUrl: p.baseUrl,
      ...(p.providerId !== undefined && { providerId: p.providerId }),
      ...(p.apiFormat !== undefined && { apiFormat: p.apiFormat as (typeof API_FORMATS)[number] }),
      ...(p.apiKey !== undefined && { apiKey: p.apiKey })
    })
  }

  /** 会话检索与现有 HostApi 同门校验，不给 renderer 文件系统入口。 */
  function handleSessionSearch(params: unknown, allowedSessionIds?: string[]) {
    validateSearchQuery(params)
    return sessions.search(params, allowedSessionIds)
  }

  /** session.messages 入口校验：sessionId 非空 string */
  function handleSessionMessages(params: unknown) {
    const p = params as Partial<SessionMessagesParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.messages 需要 { sessionId: string }')
    }
    const todos = sessions.todos(p.sessionId)
    return {
      messages: sessions.snapshotMessages(p.sessionId),
      interactions: sessions.interactionSnapshot(p.sessionId),
      runtime: sessions.runtimeSnapshot(p.sessionId),
      eventWatermark,
      // 交互座 4c：TodoStrip 打开会话的种子数据（运行中增量走 todos.updated 事件）
      ...(todos.length > 0 && { todos })
    }
  }

  /** session.setPinned 入口校验：sessionId 非空 string + pinned 布尔 */
  function handleSessionSetPinned(params: unknown) {
    const p = params as Partial<SessionSetPinnedParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.pinned !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.setPinned 需要 { sessionId: string, pinned: boolean }')
    }
    return { summary: sessions.setPinned(p.sessionId, p.pinned) }
  }

  /** 标题来自外部请求，在统一入口校验并归一，运行时只消费合法单行标题。 */
  function handleSessionRename(params: unknown) {
    const p = params as Partial<SessionRenameParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 ||
        typeof p.title !== 'string' || p.title.trim().length === 0 || /[\r\n]/.test(p.title)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.rename 需要 { sessionId: string, title: 非空单行 string }')
    }
    return { summary: sessions.rename(p.sessionId, p.title.trim()) }
  }

  /** session.archive 入口校验 */
  function handleSessionArchive(params: unknown) {
    const p = params as Partial<SessionArchiveParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.archived !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.archive 需要 { sessionId: string, archived: boolean }')
    }
    return { summary: sessions.archive(p.sessionId, p.archived) }
  }

  /** PermissionMode 值域守卫（入口校验共用）：stdio 载荷是任意 JSON，类型声明
      不构成运行时保证，typeof 检查是真实防御（约定.md 1.1 stdio 帧边界） */
  function isPermissionMode(value: unknown): value is PermissionMode {
    return value === 'auto' || value === 'ask' || value === 'autonomous'
  }

  /** session.create 入口校验：optional 字段带了就必须合法（permissionMode 限值域）。
      逐字段独立守卫（不用 || 复合）—— TS 的控制流分析只在独立 if 里窄化类型 */
  function handleSessionCreate(params: unknown) {
    const p = params as Partial<{ title: unknown; cwd: unknown; projectId: unknown; permissionMode: unknown; planEnabled: unknown }>
    if (p.title !== undefined && typeof p.title !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 title 必须是 string')
    }
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 cwd 必须是非空 string')
    }
    if (p.projectId !== undefined && (typeof p.projectId !== 'string' || p.projectId.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 projectId 必须是非空 string')
    }
    if (p.permissionMode !== undefined && !isPermissionMode(p.permissionMode)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 permissionMode 必须是 auto|ask|autonomous 之一')
    }
    if (p.planEnabled !== undefined && typeof p.planEnabled !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 planEnabled 必须是 boolean')
    }
    if (p.cwd !== undefined) sessions.fileRoots.remember([p.cwd])
    return sessions.create({
      title: p.title,
      cwd: p.cwd,
      projectId: p.projectId,
      permissionMode: p.permissionMode,
      planEnabled: p.planEnabled
    })
  }

  /** session.delete 入口校验：sessionId 非空 string */
  async function handleSessionDelete(params: unknown) {
    const p = params as Partial<{ sessionId: unknown }>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.delete 需要 { sessionId: string }')
    }
    const deleted = sessions.delete(p.sessionId)
    fileViews.releaseSession(p.sessionId)
    files.releaseSession(p.sessionId)
    const cleanupError = await sessions.deletionSettled(p.sessionId)
    return { deleted, ...(cleanupError && { cleanupPending: true, cleanupError }) }
  }

  /** project.delete 入口校验：projectId 非空 string */
  async function handleProjectDelete(params: unknown) {
    const p = params as Partial<{ projectId: unknown }>
    if (typeof p.projectId !== 'string' || p.projectId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.delete 需要 { projectId: string }')
    }
    const deleted = await sessions.deleteProject(p.projectId)
    if (deleted) notify('project.changed', { projectId: p.projectId })
    return { deleted }
  }

  /** project.setPinned 入口校验：projectId 非空 string + pinned 布尔。
      pinned 不校验会被 if(pinned) 当 false 静默取消置顶 —— 兜底掩盖非法状态（约定.md 1.2-6） */
  function handleProjectSetPinned(params: unknown) {
    const p = params as Partial<{ projectId: unknown; pinned: unknown }>
    if (typeof p.projectId !== 'string' || p.projectId.length === 0 || typeof p.pinned !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.setPinned 需要 { projectId: string, pinned: boolean }')
    }
    sessions.assertProjectAvailable(p.projectId)
    return { summary: projects.setPinned(p.projectId, p.pinned) }
  }

  /** agent.submit 入口校验：sessionId 必填，正文/附件至少一项；其余字段带了就约束值域。
      optional 字段逐个独立守卫（TS 控制流只在独立 if 中窄化，复合 || 不窄化）。
      thinkingLevel 值域与协议 ThinkingLevelWithOff 对齐（satisfies 钉住，防白名单与
      枚举漂移）——'off' 是 pi 原生档（关闭思考），漏收它会把滑杆默认档拒之门外 */
  function handleAgentSubmit(params: unknown) {
    const p = params as Partial<{
      sessionId: unknown
      text: unknown
      model: unknown
      provider: unknown
      thinkingLevel: unknown
      attachmentIds: unknown
      inputId: unknown
      directories: unknown
      draftId: unknown
      skills: unknown
      command: unknown
    }>
    const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly ThinkingLevelWithOff[]
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.text !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 需要 { sessionId: string, text: string }')
    }
    if (p.model !== undefined && typeof p.model !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 model 必须是 string')
    }
    if (p.provider !== undefined && typeof p.provider !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 provider 必须是 string')
    }
    if (p.thinkingLevel !== undefined && typeof p.thinkingLevel !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 thinkingLevel 必须是 string')
    }
    if (p.thinkingLevel !== undefined && !(THINKING_LEVELS as readonly string[]).includes(p.thinkingLevel)) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        `agent.submit 的 thinkingLevel 必须是 ${THINKING_LEVELS.join('|')} 之一`
      )
    }
    // 受理后 LLM 循环在 submit 内部异步执行，进度走事件流。这里不能拿掉同步调用
    // 改成 fire-and-forget 的 promise：异步拒绝会绕过 dispatch 的 try/catch 崩掉引擎
    if (p.attachmentIds !== undefined && (!Array.isArray(p.attachmentIds) ||
      !p.attachmentIds.every((id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)))) throw new Error('attachmentIds 不合法')
    if (p.inputId !== undefined && (typeof p.inputId !== 'string' || p.inputId.length > 100)) throw new Error('inputId 不合法')
    let skills: SubmittedSkillRef[] = []
    if (p.skills !== undefined) {
      // 短名（旧客户端）与限定引用（插件座 §4.2：pluginId / ref 逐段验证，总长有界）均接受；
      // 按稳定键去重（限定引用优先于 pluginId+name，最后短名）
      if (!Array.isArray(p.skills)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 skills 必须是数组')
      const collected = new Map<string, SubmittedSkillRef>()
      for (const item of p.skills as unknown[]) {
        if (typeof item === 'string') {
          if (item.length === 0 || item.length > 200) throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的技能名必须是非空字符串且不超过 200 字符')
          collected.set(item, { name: item })
          continue
        }
        const ref = item as Partial<SubmittedSkillRef> | null
        if (ref === null || typeof ref !== 'object' || typeof ref.name !== 'string' || ref.name.length === 0 || ref.name.length > 64
          || (ref.pluginId !== undefined && (typeof ref.pluginId !== 'string' || ref.pluginId.length === 0 || ref.pluginId.length > 128))
          || (ref.ref !== undefined && (typeof ref.ref !== 'string' || ref.ref.length === 0 || ref.ref.length > 200))) {
          throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 skills 元素必须是 string 或 { name, pluginId?, ref? }')
        }
        const typed: SubmittedSkillRef = { name: ref.name, ...(ref.pluginId !== undefined && { pluginId: ref.pluginId }), ...(ref.ref !== undefined && { ref: ref.ref }) }
        collected.set(typed.ref ?? `${typed.pluginId ?? ''}:${typed.name}`, typed)
      }
      skills = [...collected.values()]
    }
    let command: { name: 'init' } | undefined
    if (p.command !== undefined) {
      if (typeof p.command !== 'object' || p.command === null || (p.command as { name?: unknown }).name !== 'init') {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 command 仅支持 { name: "init" }')
      }
      command = { name: 'init' }
    }
    if (p.draftId !== undefined && (typeof p.draftId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.draftId))) throw new Error('draftId 不合法')
    if (p.directories !== undefined && (!Array.isArray(p.directories) || !p.directories.every(isDirectoryRef))) throw new Error('文件夹引用不合法')
    const directories = p.directories ?? []
    const mcpRefs = parseMcpReferences(p)
    if (
      p.text.trim().length === 0 &&
      (p.attachmentIds === undefined || p.attachmentIds.length === 0) &&
      directories.length === 0 &&
      skills.length === 0 &&
      command === undefined && (mcpRefs.mcpResources?.length ?? 0) === 0 && (mcpRefs.mcpPrompts?.length ?? 0) === 0
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '正文和附件不能同时为空')
    }
    const run = sessions.submit(p.sessionId, p.text, p.model, p.thinkingLevel, p.provider, p.attachmentIds, p.inputId, directories, skills, command, mcpRefs.mcpResources, mcpRefs.mcpPrompts, p.draftId)
    return { accepted: true as const, ...run }
  }

  /** approval.respond 入口校验：requestId 非空 string + approved 布尔；optional
      的 message/always/switchMode 带了就约束形状，且 always/switchMode（允许+
      升级语义）与 approved=false 同发是矛盾载荷直接拒绝。唔配对 requestId 在
      SessionManager 抛 InvalidParams —— 双击允许钮、裁决与中止竞态都属此类，
      显式报错而非静默成功 */
  function handleApprovalRespond(params: unknown) {
    const p = params as Partial<ApprovalRespondParams>
    if (typeof p.requestId !== 'string' || p.requestId.length === 0 || typeof p.approved !== 'boolean') {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        'approval.respond 需要 { requestId: string, approved: boolean }'
      )
    }
    if (p.message !== undefined && typeof p.message !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'approval.respond 的 message 必须是 string')
    }
    if (p.always !== undefined && !(['workspace'] as readonly string[]).includes(p.always)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, "approval.respond 的 always 只支持 'workspace'")
    }
    if (p.always !== undefined && !p.approved) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'always（始终允许）只能伴随 approved=true')
    }
    if (p.switchMode !== undefined && !(['auto', 'autonomous'] as readonly string[]).includes(p.switchMode)) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        "approval.respond 的 switchMode 只支持 'auto' | 'autonomous'"
      )
    }
    if (p.switchMode !== undefined && !p.approved) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'switchMode（允许并切换为）只能伴随 approved=true')
    }
    const mcpAlways = (params as { mcpAlways?: unknown }).mcpAlways
    if (mcpAlways !== undefined && (mcpAlways !== 'tool' && mcpAlways !== 'server-readonly' || !p.approved || p.always !== undefined)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'MCP 会话授权必须允许本次，且不能同时授予工作区规则')
    }
    return sessions.respondApproval(p.requestId, p.approved, p.message, p.always, p.switchMode, mcpAlways)
  }

  /** question.respond 入口校验（交互座 4c-2）：requestId 非空 + answers 数组
      （元素 string 或 string[]；逐项收窄——外部输入是信任边界，风格同上） */
  function handleQuestionRespond(params: unknown) {
    const p = params as Partial<QuestionRespondParams>
    if (typeof p.requestId !== 'string' || p.requestId.length === 0 || !Array.isArray(p.answers)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'question.respond 需要 { requestId: string, answers: (string|string[])[] }')
    }
    for (const answer of p.answers) {
      const ok = typeof answer === 'string' || (Array.isArray(answer) && answer.every((a) => typeof a === 'string'))
      if (!ok) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'question.respond 的 answers 元素必须是 string 或 string[]')
      }
    }
    return sessions.respondQuestion(p.requestId, p.answers)
  }

  /** plan.respond 入口校验（交互座 4c-3）：requestId 非空 + approved 布尔 +
      optional message string */
  function handlePlanRespond(params: unknown) {
    const p = params as Partial<PlanRespondParams>
    if (typeof p.requestId !== 'string' || p.requestId.length === 0 || typeof p.approved !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'plan.respond 需要 { requestId: string, approved: boolean }')
    }
    if (p.message !== undefined && typeof p.message !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'plan.respond 的 message 必须是 string')
    }
    return sessions.respondPlan(p.requestId, p.approved, p.message)
  }

  /** session.setPermission 入口校验：sessionId 非空 string + mode 限值域。
      mode 不校验会被静默存脏值（约定.md 1.2-6：兜底掩盖非法状态） */
  function handleSessionSetPermission(params: unknown) {
    const p = params as Partial<SessionSetPermissionParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || !isPermissionMode(p.mode)) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        'session.setPermission 需要 { sessionId: string, mode: auto|ask|autonomous }'
      )
    }
    return { summary: sessions.setPermission(p.sessionId, p.mode) }
  }

  /** session.setPlanMode 入口校验（计划开关，正交于权限档）：sessionId 非空
      string + enabled 布尔 */
  function handleSessionSetPlanMode(params: unknown) {
    const p = params as Partial<SessionSetPlanModeParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.enabled !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.setPlanMode 需要 { sessionId: string, enabled: boolean }')
    }
    return { summary: sessions.setPlanMode(p.sessionId, p.enabled) }
  }

  /** session.compact 入口校验：sessionId 非空 string，可选 instructions ≤ 2000 字符（手动压缩）。
      异步 handler —— dispatch 对 handler 结果 await，Promise 拒绝转错误帧 */
  function handleSessionCompact(params: unknown) {
    const p = params as Partial<SessionCompactParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.compact 需要 { sessionId: string }')
    }
    if (p.instructions !== undefined) {
      if (typeof p.instructions !== 'string' || p.instructions.trim().length > 2000) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.compact 的 instructions 须为不超过 2000 字符的字符串')
      }
    }
    const instructions = p.instructions?.trim()
    return sessions.compactSession(p.sessionId, instructions !== undefined && instructions.length > 0 ? instructions : undefined)
  }

  /** session.continue 入口校验：sessionId 非空 string（手动续写）。
      异步 handler —— 与 compact 同形，dispatch 对结果 await，拒绝转错误帧 */
  function handleSessionContinue(params: unknown) {
    const p = params as Partial<SessionContinueParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.continue 需要 { sessionId: string }')
    }
    return sessions.continueSession(p.sessionId)
  }

  /** inspect.entries 入口校验：sessionId 非空 string */
  function handleInspectEntries(params: unknown) {
    const p = params as Partial<{ sessionId: unknown }>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'inspect.entries 需要 { sessionId: string }')
    }
    return { entries: sessions.inspectEntries(p.sessionId) }
  }

  /** inspect.entry 入口校验：sessionId 非空 string + seq 整数 */
  function handleInspectEntry(params: unknown) {
    const p = params as Partial<{ sessionId: unknown; seq: unknown }>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.seq !== 'number' || !Number.isInteger(p.seq)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'inspect.entry 需要 { sessionId: string, seq: number }')
    }
    return sessions.inspectDetail(p.sessionId, p.seq)
  }

  /** project.create 校验非空 name/cwds；实际存在的根立即固定真实位置，离线声明待首次使用复核。 */
  function handleProjectCreate(params: unknown) {
    const p = params as Partial<{ name: unknown; cwds: unknown }>
    if (typeof p.name !== 'string' || p.name.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.create 需要 { name: string, cwds: string[] }')
    }
    if (
      !Array.isArray(p.cwds) ||
      p.cwds.length === 0 ||
      !p.cwds.every((c) => typeof c === 'string' && c.length > 0)
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.create 需要至少一个工作区目录（cwds: string[]）')
    }
    const cwds = p.cwds as string[]
    sessions.fileRoots.remember(cwds)
    return { summary: projects.create(p.name, cwds) }
  }

  /** project.rename 入口校验 */
  function handleProjectRename(params: unknown) {
    const p = params as Partial<{ projectId: unknown; name: unknown }>
    if (typeof p.projectId !== 'string' || p.projectId.length === 0 || typeof p.name !== 'string' || p.name.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.rename 需要 { projectId: string, name: string }')
    }
    sessions.assertProjectAvailable(p.projectId)
    return { summary: projects.rename(p.projectId, p.name) }
  }

  /** project.update 入口校验（编辑弹窗：改名 + 目录增删一次提交）：name/cwds
      口径与 create 完全一致（name 非空 + cwds ≥1 个非空 string，全量替换语义） */
  async function handleProjectUpdate(params: unknown) {
    const p = params as Partial<{ projectId: unknown; name: unknown; cwds: unknown }>
    if (
      typeof p.projectId !== 'string' ||
      p.projectId.length === 0 ||
      typeof p.name !== 'string' ||
      p.name.trim().length === 0
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.update 需要 { projectId: string, name: string, cwds: string[] }')
    }
    if (
      !Array.isArray(p.cwds) ||
      p.cwds.length === 0 ||
      !p.cwds.every((c) => typeof c === 'string' && c.length > 0)
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.update 需要至少一个工作区目录（cwds: string[]）')
    }
    sessions.fileRoots.remember(p.cwds as string[])
    const summary = await sessions.updateProject(p.projectId, p.name, p.cwds as string[])
    notify('project.changed', { projectId: p.projectId, summary })
    return { summary }
  }

  /** providers.custom.sync 入口校验：两数组存在、每项字段形状收窄（id 带 custom/ 前缀的交由 registry 处理）。
      载荷实为外部任意 JSON，协议类型只是声明 —— 按 unknown 收窄，不依赖标注类型 */
  function handleProvidersCustomSync(params: unknown): ProvidersCustomSyncResult {
    const parsed = providersSchema.safeParse(params)
    if (!parsed.success) throw new ProtocolError(RpcErrorCode.InvalidParams, parsed.error.message)
    const value = parsed.data
    const synced = sessions.syncCustomProviders(value.providers, value.overrides)
    notify('providers.custom.changed', {})
    return { synced }
  }

  /** skills.* 可写作用域校验（save/delete/setEnabled/import：scope=user|project）。 */
  function writableSkillScope(params: unknown): { scope: 'user' | 'project'; cwd: string | undefined } {
    const p = params as Partial<{ scope: unknown; cwd: unknown }>
    if (p.scope !== 'user' && p.scope !== 'project') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 需要 scope: user|project')
    }
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 的 cwd 必须是非空 string')
    }
    return { scope: p.scope, cwd: p.cwd }
  }

  /** skills.* 目标校验（read/export/reveal 允许 bundled；写操作由 allowBundled=false 收紧）。 */
  function skillTarget(params: unknown, allowBundled: boolean): { scope: SkillScope; cwd: string | undefined; name: string } {
    const p = params as Partial<{ scope: unknown; cwd: unknown; name: unknown }>
    const validScope =
      p.scope === 'user' || p.scope === 'project' || (allowBundled && p.scope === 'bundled')
    if (!validScope) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        allowBundled ? 'skills.* 需要 scope: user|project|bundled' : 'skills.* 需要 scope: user|project'
      )
    }
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 的 cwd 必须是非空 string')
    }
    if (typeof p.name !== 'string' || p.name.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 需要 name: string')
    }
    return { scope: p.scope as SkillScope, cwd: p.cwd, name: p.name }
  }

  function handleSkillsSave(params: unknown): SkillWriteResult {
    const p = params as Partial<SkillSaveParams>
    const target = skillTarget(params, false)
    if (typeof p.description !== 'string' || p.description.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 需要 description: string')
    }
    if (typeof p.body !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 需要 body: string（可为空串）')
    }
    if (p.whenToUse !== undefined && typeof p.whenToUse !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 whenToUse 必须是 string')
    }
    if (p.manualOnly !== undefined && typeof p.manualOnly !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 manualOnly 必须是 boolean')
    }
    if (p.userInvocable !== undefined && typeof p.userInvocable !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 userInvocable 必须是 boolean')
    }
    if (p.argumentHint !== undefined && typeof p.argumentHint !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 argumentHint 必须是 string')
    }
    skillStore.save(target.scope as 'user' | 'project', target.cwd, target.name, p.description, p.body, {
      whenToUse: p.whenToUse,
      manualOnly: p.manualOnly,
      userInvocable: p.userInvocable,
      argumentHint: p.argumentHint
    })
    return { ok: true as const }
  }

  function handleSkillsList(params: unknown): SkillListResult {
    const p = params as Partial<{ cwd: unknown }>
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.list 的 cwd 必须是非空 string')
    }
    return skillStore.list(p.cwd)
  }

  function handleSkillsDelete(params: unknown): SkillWriteResult {
    const target = skillTarget(params, false)
    skillStore.delete(target.scope, target.cwd, target.name)
    return { ok: true as const }
  }

  function handleSkillsRead(params: unknown): SkillReadResult {
    const target = skillTarget(params, true)
    return skillStore.read(target.scope, target.cwd, target.name)
  }

  function handleSkillsSetEnabled(params: unknown): SkillWriteResult {
    const p = params as Partial<SkillSetEnabledParams>
    const target = skillTarget(params, false)
    if (p.value !== 'enabled' && p.value !== 'disabled' && p.value !== 'inherit') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.setEnabled 需要 value: enabled|disabled|inherit')
    }
    skillStore.setEnabled(target.scope as 'user' | 'project', target.cwd, target.name, p.value)
    return { ok: true as const }
  }

  function handleSkillsImport(params: unknown): Promise<SkillImportResult> {
    const p = params as Partial<SkillImportParams>
    const { scope, cwd } = writableSkillScope(params)
    if (typeof p.sourcePath !== 'string' || p.sourcePath.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.import 需要 sourcePath: string')
    }
    if (p.overwrite !== undefined && typeof p.overwrite !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.import 的 overwrite 必须是 boolean')
    }
    return skillStore.importFromPath(scope, cwd, p.sourcePath, p.overwrite === true)
  }

  function handleSkillsExport(params: unknown): SkillWriteResult {
    const p = params as Partial<SkillExportParams>
    const target = skillTarget(params, true)
    if (typeof p.destinationPath !== 'string' || p.destinationPath.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.export 需要 destinationPath: string')
    }
    skillStore.exportToZip(target.scope, target.cwd, target.name, p.destinationPath)
    return { ok: true as const }
  }

  function handleSkillsRevealTarget(params: unknown): SkillRevealResult {
    const target = skillTarget(params, true)
    return { dir: skillStore.revealDir(target.scope, target.cwd, target.name) }
  }

  /** mcpApps.*（仅壳内）：参数形状在此唯一一次显式收窄，owner 只消费已收窄的值 */
  const mcpAppsScope = (value: unknown): { instanceId: string; token?: string; generation?: number } => {
    const p = value as Partial<{ instanceId: unknown; token: unknown; generation: unknown }> | null | undefined
    if (typeof p?.instanceId !== 'string' || p.instanceId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.* 需要 { instanceId: string }')
    if (p.token !== undefined && typeof p.token !== 'string') throw new ProtocolError(RpcErrorCode.InvalidParams, 'token 必须是 string')
    if (p.generation !== undefined && (!Number.isInteger(p.generation) || (p.generation as number) < 0)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'generation 必须是非负整数')
    return { instanceId: p.instanceId, ...(p.token !== undefined && { token: p.token }), ...(p.generation !== undefined && { generation: p.generation as number }) }
  }
  const argsRecord = (value: unknown, label: string): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ProtocolError(RpcErrorCode.InvalidParams, `${label} 必须是对象`)
    return value as Record<string, unknown>
  }
  async function handleMcpAppsPrepare(params: unknown): Promise<McpAppsPrepareResult> {
    const p = params as Partial<McpAppsPrepareParams> | null | undefined
    if (typeof p?.windowId !== 'number' || !Number.isInteger(p.windowId) || typeof p.docGen !== 'number' || typeof p.sessionId !== 'string' || p.sessionId.length === 0
      || typeof p.serverName !== 'string' || p.serverName.length === 0 || typeof p.resourceUri !== 'string' || !/^ui:\/\//.test(p.resourceUri)
      || (p.launchMode !== 'tool-result' && p.launchMode !== 'surface' && p.launchMode !== 'file-route')) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.prepare 需要 { windowId, docGen, sessionId, serverName, resourceUri(ui://), launchMode }')
    }
    if (p.toolInput !== undefined) argsRecord(p.toolInput, 'toolInput')
    return mcpApps.prepare({
      ...(p.projectId !== undefined && { projectId: typeof p.projectId === 'string' ? p.projectId : (() => { throw new ProtocolError(RpcErrorCode.InvalidParams, 'projectId 必须为 string') })() }),
      windowId: p.windowId, docGen: p.docGen, sessionId: p.sessionId, serverName: p.serverName, resourceUri: p.resourceUri, launchMode: p.launchMode,
      ...(p.pluginId !== undefined && { pluginId: p.pluginId }), ...(p.surfaceId !== undefined && { surfaceId: p.surfaceId }),
      ...(p.fileLeaseId !== undefined && { fileLeaseId: p.fileLeaseId }), ...(p.toolInput !== undefined && { toolInput: p.toolInput })
    })
  }
  function handleMcpAppsClose(params: unknown): { ok: true } {
    const p = params as Partial<McpAppsCloseParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (p?.reason !== undefined && !(['tab-close', 'reload', 'disable', 'rebind', 'host-shutdown'] as const).includes(p.reason)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'reason 非法')
    mcpApps.close({ instanceId: scope.instanceId, ...(scope.generation !== undefined && { generation: scope.generation }), ...(p?.reason !== undefined && { reason: p.reason }) })
    return { ok: true }
  }
  function handleMcpAppsBindDraft(params: unknown): Promise<{ ok: true; generation: number }> {
    const p = params as Partial<McpAppsBindDraftParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (typeof p?.sessionId !== 'string' || p.sessionId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.bindDraft 需要 { sessionId }')
    return mcpApps.bindDraft({ instanceId: scope.instanceId, sessionId: p.sessionId })
  }
  async function handleMcpAppsCallTool(params: unknown): Promise<unknown> {
    const p = params as Partial<McpAppsCallToolParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.token === undefined || scope.generation === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.callTool 需要 token 与 generation')
    if (typeof p?.toolName !== 'string' || p.toolName.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'toolName 必须是非空 string')
    if (p.requestId !== undefined && (typeof p.requestId !== 'string' || p.requestId.length > 128)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'requestId 非法')
    return mcpApps.callServerTool({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, toolName: p.toolName, args: argsRecord(p.args, 'args'), ...(p.requestId !== undefined && { requestId: p.requestId }) })
  }
  function handleMcpAppsReadResource(params: unknown): Promise<unknown> {
    const p = params as Partial<McpAppsReadResourceParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.token === undefined || scope.generation === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.readResource 需要 token 与 generation')
    if (typeof p?.uri !== 'string' || p.uri.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'uri 必须是非空 string')
    return mcpApps.readResource({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, uri: p.uri })
  }
  function handleMcpAppsPageToolsSync(params: unknown): { ok: true } {
    const p = params as Partial<McpAppsPageToolsSyncParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.token === undefined || scope.generation === undefined || !Array.isArray(p?.tools)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.pageTools.sync 需要 token、generation 与 tools 数组')
    mcpApps.syncPageTools({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, tools: p.tools })
    return { ok: true }
  }
  function handleMcpAppsPageToolRespond(params: unknown): { ok: true } {
    const p = params as Partial<McpAppsPageToolRespondParams> | null | undefined
    const scope = mcpAppsScope(p)
    if (scope.generation === undefined || typeof p?.requestId !== 'string') throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.pageTool.respond 需要 generation 与 requestId')
    if (p.result !== undefined) argsRecord(p.result, 'result')
    mcpApps.respondPageTool({ instanceId: scope.instanceId, generation: scope.generation, requestId: p.requestId, ...(p.result !== undefined && { result: p.result }), ...(p.error !== undefined && { error: p.error }) })
    return { ok: true }
  }

  /** plugins.install（仅壳内）：主进程原生选择器给出的绝对路径直装；提交后刷新 MCP 池 */
  async function handlePluginsInstall(params: unknown): Promise<PluginInstallResult> {
    const p = params as Partial<PluginInstallParams> | null | undefined
    if (typeof p?.sourcePath !== 'string' || !isAbsolute(p.sourcePath)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'plugins.install 需要 { sourcePath: 绝对路径 string }')
    }
    const result = await pluginStore.install(p.sourcePath)
    await mcpRuntime.refresh()
    return result
  }

  /** plugins.revealTarget（仅壳内）：核验插件根真实路径供 shell.openPath */
  function handlePluginsRevealTarget(params: unknown): PluginRevealResult {
    const p = params as Partial<{ pluginId: unknown; cwd: unknown }> | null | undefined
    if (typeof p?.pluginId !== 'string' || p.pluginId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'plugins.revealTarget 需要 { pluginId: string }')
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'plugins.revealTarget 的 cwd 必须是非空 string')
    return { dir: pluginStore.revealTarget(p.pluginId, p.cwd) }
  }

  /**
   * 方法注册表：method 名 → handler。
   * handler 内部信任协议类型（边界校验已在入口完成），业务异常直接 throw，
   * 由 dispatch 统一转成错误帧 —— 不要在 handler 里自行 try/catch。
   */
  const handlers = new Map<string, (params: unknown) => unknown>([
    ...mcpHandlers({ config: mcpConfig, runtime: mcpRuntime, trust: mcpTrust, projects, oauth: mcpOAuth, secrets: mcpSecrets, elicitation: mcpElicitation }),
    ...fileHandlers(files),
    ...fileViewHandlers(fileViews),
    ...outputHandlers(sessions.outputs, files, (sessionId) => { sessions.fileContext(sessionId) }),
    ...changeHandlers(sessions.changes, (sessionId) => { sessions.fileContext(sessionId) }),
    ...attachmentHandlers(sessions.attachments, new AttachmentConfig(STORAGE_ROOT, sessions.directoryGrants)),
    ['session.list', () => sessions.list()],
    ['session.search', handleSessionSearch],
    ['session.search.rebuild', () => sessions.searchService.rebuild()],
    ['session.create', handleSessionCreate],
    ['session.delete', handleSessionDelete],
    ['session.messages', handleSessionMessages],
    ['session.setPinned', handleSessionSetPinned],
    ['session.rename', handleSessionRename],
    ['session.titleSettings.get', () => sessions.titleSettings.get()],
    ['session.titleSettings.set', (params) => {
      try { validateTitleSettings(params) }
      catch (error) { throw new ProtocolError(RpcErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)) }
      return sessions.titleSettings.set(params)
    }],
    ['session.archive', handleSessionArchive],
    ['session.listArchived', () => sessions.listArchived()],
    ['session.setPermission', handleSessionSetPermission],
    ['session.setPlanMode', handleSessionSetPlanMode],
    ['session.compact', handleSessionCompact],
    ['session.continue', handleSessionContinue],
    ['project.list', () => projects.list()],
    ['project.directoryTarget', params => {
      const p = params as { projectId?: unknown; rootIndex?: unknown }
      if (typeof p.projectId !== 'string' || typeof p.rootIndex !== 'number' || !Number.isSafeInteger(p.rootIndex) || p.rootIndex < 0) throw new ProtocolError(RpcErrorCode.InvalidParams, '项目目录身份不合法')
      const root = projects.get(p.projectId)?.cwds[p.rootIndex]
      if (root === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '项目目录不存在或已移除')
      return sessions.fileRoots.target(root)
    }],
    ['project.create', handleProjectCreate],
    ['project.rename', handleProjectRename],
    ['project.update', handleProjectUpdate],
    ['project.delete', handleProjectDelete],
    ['project.setPinned', handleProjectSetPinned],
    ['agent.submit', handleAgentSubmit],
    ['agent.abort', (params) => {
      const p = params as Partial<{ sessionId: unknown }>
      if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.abort 需要 { sessionId: string }')
      }
      return { aborted: sessions.abort(p.sessionId) }
    }],
    // 宿主侧裁决通道：不经 renderer 通用代理，main 的 approval:respond 专属
    // IPC 直抵这里 —— 但协议上是普通 method（任何宿主都能驱动，无传输层特权）
    ['approval.respond', handleApprovalRespond],
    ['question.respond', handleQuestionRespond],
    ['plan.respond', handlePlanRespond],
    ['credentials.set', handleCredentialsSet],
    ['credentials.remove', handleCredentialsRemove],
    ['credentials.list', handleCredentialsList],
    ['models.list', () => sessions.listModels()],
    ['models.test', handleModelsTest],
    ['models.discover', handleModelsDiscover],
    ['providers.custom.sync', handleProvidersCustomSync],
    ['providers.custom.get', () => structuredClone(sessions.businessConfig.providers)],
    ['session.defaults.get', () => ({ ...sessions.businessConfig.defaults })],
    ['session.defaults.set', params => {
      const parsed = defaultsSchema.safeParse(params)
      if (!parsed.success) throw new ProtocolError(RpcErrorCode.InvalidParams, parsed.error.message)
      const result = sessions.businessConfig.setDefaults(parsed.data)
      notify('session.defaultsChanged', result)
      return result
    }],
    // MCP 座（4a + 作用域管理）：摘要/诊断只读（带 cwd = 项目合并视图）；
    // 全量写 user 级定义；项目级 override 全量替换（空 = 清除回落）
    // 技能座（4b）：摘要/诊断/正文只读（带 cwd = 两级合并视图）；写路径三条
    //（save 写 SKILL.md / delete 删目录 / setEnabled 写两级状态文件）
    ['skills.list', handleSkillsList],
    ['skills.read', handleSkillsRead],
    ['skills.save', handleSkillsSave],
    ['skills.delete', handleSkillsDelete],
    ['skills.setEnabled', handleSkillsSetEnabled],
    ['skills.import', handleSkillsImport],
    ['skills.export', handleSkillsExport],
    ['skills.revealTarget', handleSkillsRevealTarget],
    // 插件座：list/read/setEnabled/uninstall/refreshDevDir/trust.decide 经注册表；install 与
    // revealTarget 仅壳内（main/ipc/plugins.ts 经 handleTrusted 原生弹窗后直调）
    ...pluginHandlers({ store: pluginStore, runtime: mcpRuntime, projects }),
    ['plugins.install', handlePluginsInstall],
    ['plugins.revealTarget', handlePluginsRevealTarget],
    // MCP Apps 宿主（仅壳内；main/ipc/mcp-apps.ts 经 handleTrusted 校验窗口角色与文档代次后直调）
    ['mcpApps.prepare', handleMcpAppsPrepare],
    ['mcpApps.close', handleMcpAppsClose],
    ['mcpApps.bindDraft', handleMcpAppsBindDraft],
    ['mcpApps.callTool', handleMcpAppsCallTool],
    ['mcpApps.cancel', (value) => {
      const scope = mcpAppsScope(value)
      const requestId = argsRecord(value, 'params').requestId
      if (scope.token === undefined || scope.generation === undefined || typeof requestId !== 'string' || requestId.length > 128) throw new ProtocolError(RpcErrorCode.InvalidParams, 'mcpApps.cancel 参数非法')
      mcpApps.cancel({ instanceId: scope.instanceId, token: scope.token, generation: scope.generation, requestId })
      return { ok: true }
    }],
    ['mcpApps.readResource', handleMcpAppsReadResource],
    ['mcpApps.pageTools.sync', handleMcpAppsPageToolsSync],
    ['mcpApps.pageTool.respond', handleMcpAppsPageToolRespond],
    ['inspect.entries', handleInspectEntries],
    ['inspect.entry', handleInspectEntry],
    // 票据签发（决定 23）：main 经 stdio 发起（血缘全权）；HTTP 门侧由档位表
    // 限 admin（server.ts METHOD_MIN_SCOPE），防低档 token 自签提权
    [
      'capability.issue',
      (params) => {
        // 信任边界：params 是外部输入，在此做唯一一次显式校验
        const value = params as Partial<CapabilityIssueParams> | null
        const scope = value?.scope
        if (scope !== 'readonly' && scope !== 'write' && scope !== 'admin') {
          throw new ProtocolError(
            RpcErrorCode.InvalidParams,
            'capability.issue 需要 { scope: readonly | write | admin }'
          )
        }
        const constraints = value?.constraints as { kind?: unknown; subjectId?: unknown; allowWrites?: unknown } | null | undefined
        if (constraints === undefined) return capabilityStore.issue(scope)
        if (constraints === null || typeof constraints !== 'object' || !['guest', 'external-mcp'].includes(String(constraints.kind)) || typeof constraints.subjectId !== 'string' || constraints.subjectId.length === 0 || constraints.subjectId.length > 128 || scope === 'admin') {
          throw new ProtocolError(RpcErrorCode.InvalidParams, '受限票据需要有效主体，且不能签发 admin')
        }
        if (constraints.kind === 'external-mcp') {
          if (typeof constraints.allowWrites !== 'boolean' || (constraints.allowWrites && scope !== 'write')) throw new ProtocolError(RpcErrorCode.InvalidParams, '外部MCP委托需要匹配的写权限')
          return capabilityStore.issue(scope, { kind: 'external-mcp', subjectId: constraints.subjectId, allowWrites: constraints.allowWrites })
        }
        return capabilityStore.issue(scope, { kind: 'guest', subjectId: constraints.subjectId })
      }
    ],
    ['capability.revoke', (params) => {
      const subjectId = (params as { subjectId?: unknown } | null)?.subjectId
      if (typeof subjectId !== 'string' || subjectId.length === 0 || subjectId.length > 128) throw new ProtocolError(RpcErrorCode.InvalidParams, '撤销主体需要有效 subjectId')
      return { revoked: capabilityStore.revoke(subjectId) }
    }]
  ])

  /**
   * 单帧处理：请求 → 响应帧；事件/畸形帧返回 null（由调用方决定丢弃方式：
   * stdio 丢弃 + 已记诊断日志，HTTP 门转 400）。两个传输门共用这一入口，
   * 保证守卫与分发路径唯一（决定 22 注册表单一）。
   */
  async function handleFrame(raw: string, transport: 'stdio' | 'network', allowedSessionIds?: string[]): Promise<RpcResponse | null> {
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      // 信任边界：对端发来的不是合法 JSON（旧版本客户端 / 实现错误）
      return { jsonrpc: '2.0', id: null, error: { code: RpcErrorCode.ParseError, message: 'invalid JSON frame' } }
    }

    if (isRpcEvent(frame)) {
      // 当前协议里 宿主→服务 方向只有请求；收到事件帧说明对方实现越界。
      process.stderr.write(`[host] dropped unexpected event frame: ${frame.method}\n`)
      return null
    }
    if (!isRpcRequest(frame)) {
      process.stderr.write(`[host] dropped malformed frame: ${raw.slice(0, 120)}\n`)
      return null
    }

    if (frame.method === 'host.shutdown') {
      if (transport !== 'stdio') return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: '仅宿主管道可关闭 Host' } }
      try { await shutdown(); return { jsonrpc: '2.0', id: frame.id, result: { ok: true } } }
      catch (error) { return { jsonrpc: '2.0', id: frame.id, error: toRpcError(error) } }
    }
    // 退出时旋转 token 仍须完成同代 main 的落盘确认，否则 provider.settled 会与关停互等。
    if (stopping && !(transport === 'stdio' && frame.method === 'mcp.oauth.persistResult')) return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: 'Host 正在退出' } }
    if (transport !== 'stdio' && ['capability.revoke', 'mcp.secrets.sync', 'mcp.oauth.persistResult', 'mcp.elicitation.respond'].includes(frame.method)) {
      return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: '此 MCP 方法只允许宿主专属通道调用' } }
    }
    if (transport !== 'stdio' && frame.method === 'capability.issue' && (frame.params as Partial<CapabilityIssueParams> | null)?.constraints !== undefined) {
      return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: 'Guest 主体只允许受信宿主管道签发' } }
    }
    const handler = frame.method === 'initialize'
      ? (params: unknown) => handleInitialize(params, transport)
      : frame.method === 'session.search' ? (params: unknown) => handleSessionSearch(params, allowedSessionIds) : handlers.get(frame.method)
    if (!handler) {
      return {
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: RpcErrorCode.MethodNotFound, message: `unknown method: ${frame.method}` }
      }
    }

    const request = Promise.resolve().then(() => handler(frame.params ?? {}))
    requests.add(request)
    try {
      return { jsonrpc: '2.0', id: frame.id, result: await request }
    } catch (error) {
      return { jsonrpc: '2.0', id: frame.id, error: toRpcError(error) }
    } finally { requests.delete(request) }
  }

  // ———— HTTP 门（2a 骨架 + 2b 鉴权 + 2c WS/远程模式）：同一注册表 ————
  // 默认不开（决定 22：loopback 且按需），开门即要 token。rootSecret 启动新生成、
  // 不出进程。实际监听地址打到 stderr（冒烟脚本与 main 双通道之一）。
  if (process.env.COGENT_HTTP_RPC === '1') {
    startup('启动 HTTP 监听')
    const portEnv = process.env.COGENT_HTTP_PORT
    const port = portEnv === undefined ? 0 : Number(portEnv)
    // env 是外部输入，入口处显式校验（畸形值拒启好过 serve 内部报晦涩错）
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`COGENT_HTTP_PORT 非法: ${portEnv}`)
    }
    // 远程模式（2c）：COGENT_HTTP_HOST 显式设置才放开监听（默认 loopback
    // fail-closed）。恒鉴权仍在 —— 非 loopback 下每一请求都过 token（zcode
    // 对非 loopback 直接 throw 是因为它有匿名档，本项目无匿名档）
    const hostname = process.env.COGENT_HTTP_HOST ?? '127.0.0.1'
    const http = await startHttpRpc((raw, context) => handleFrame(raw, 'network', context?.allowedSessionIds), {
      port,
      hostname,
      rootSecret: createRootSecret(),
      store: capabilityStore,
      guestAccess: new GuestSessionAccess((sessionId) => sessions.getSummary(sessionId))
    })
    httpServer = http
    httpPort = http.port
    broadcastEvent = http.broadcastEvent
    if (hostname !== '127.0.0.1' && hostname !== '::1' && hostname !== 'localhost') {
      process.stderr.write(
        `[host] http rpc NON-LOOPBACK listening on ${hostname}:${http.port} —— 远程模式，全部请求需有效 token\n`
      )
    } else {
      process.stderr.write(`[host] http rpc listening on ${hostname}:${http.port}\n`)
    }
  }

  // ———— 主循环：一行一帧 ————

  const stdin = createInterface({ input: process.stdin })
  stdin.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed) void handleFrame(trimmed, 'stdio').then((response) => {
      if (response) reply(response)
    })
  })
  const exit = (): void => {
    // process.exit 仅在所有清理完成后调用；有界兜底处理失联扩展或管道。
    const deadline = setTimeout(() => process.exit(1), 7_000)
    void shutdown().then(() => { clearTimeout(deadline); process.exit(0) }, error => {
      clearTimeout(deadline); process.stderr.write(`[host] 退出失败：${String(error)}\n`); process.exit(1)
    })
  }
  stdin.on('close', exit)
  process.on('SIGTERM', exit)
  startup('stdio 就绪，等待 initialize')
}

// 启动失败（ModelRuntime 建不起来等）让进程显式死掉并留诊断 —— 引擎进程
// 拒启好过带病运行（约定.md §1.1：报错而非静默降级）
main().catch((error) => {
  process.stderr.write(`[host] 启动失败: ${error instanceof Error ? error.stack : String(error)}\n`)
  process.exit(1)
})
