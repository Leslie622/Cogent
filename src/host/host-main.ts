import { createCredentialsRpc } from './rpc/credentials'
import { createMcpAppsRpc } from './rpc/mcp-apps'
import { createModelsRpc } from './rpc/models'
import { createPluginsRpc } from './rpc/plugins'
import { createProjectRpc } from './rpc/project'
import { createSessionRpc } from './rpc/session'
import { disposeAttachmentParsers } from './runtime/attachments/read-tool'
import { parseRpcParams } from './rpc/validation'
import { createSkillsRpc } from './rpc/skills'
import { createAgentsRpc } from './rpc/agents'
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
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { appendRotatingLog } from '../node/rotating-log'
import { applyRemoteInternalEndpointDelta, hasRemoteInternalEndpointSnapshot, syncRemoteInternalEndpoints } from '../node/endpoint-policy'
import { isHeadlessNativeWebEnabled, type WebCallerKind } from './runtime/web/types'
import { RuntimeToolchainManager, verifyRuntimeCore, verifyRuntimeIntegrityAsync } from '../node/runtime-toolchain'
import { runShutdownSteps } from '../node/shutdown'
import { acquireStorageLease, closeStorageLease } from '../node/storage-lease'

import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  PROTOCOL_VERSION,
  ProtocolError,
  RpcErrorCode,
  isRpcEvent,
  isRpcRequest,
  toRpcError,
  type CapabilityIssueParams,
  type InitializeParams,
  type InitializeResult,
  type ProtocolEvents,
  type RpcEvent,
  type RpcResponse
} from '../protocol'
import { getStorageDirName } from '../shared/brand'
import { createCapabilityStore, createRootSecret } from './http/auth'
import { GuestSessionAccess } from './http/guest-access'
import { startHttpRpc } from './http/server'
import { ApprovalRegistry } from './runtime/approvals'
import { BrowserBridge } from './runtime/browser-control/bridge'
import { BROWSER_ACTIONS, BROWSER_FEATURES } from '../protocol'
import { WorkspaceStatusBridge } from './runtime/workspace-context/status'
import { WORKSPACE_REFERENCE_SOURCES } from '../protocol'
import { createArchiveExtractor } from './runtime/archive/client'
import { AttachmentConfig, attachmentHandlers } from './runtime/attachments/config'
import { ImChatClient } from './runtime/im/chat-client'
import { changeHandlers } from './runtime/changes/handlers'
import { CredentialRegistry } from './runtime/credentials'
import { fileViewHandlers } from './runtime/file-views/handlers'
import { FileLeaseBridge } from './runtime/file-views/lease-bridge'
import { FileViewsService } from './runtime/file-views/service'
import { fileHandlers } from './runtime/files/handlers'
import { FileService } from './runtime/files/reader'
import type { HtmlRenderTheme } from '../shared/html-render/theme'
import { McpAppsOwner } from './runtime/mcp/apps-owner'
import { McpConfigStore } from './runtime/mcp/config'
import { McpElicitationService } from './runtime/mcp/elicitation'
import { mcpHandlers, parseMcpSecretSnapshot } from './runtime/mcp/handlers'
import { McpOAuthController } from './runtime/mcp/oauth'
import { McpRuntimeManager } from './runtime/mcp/runtime'
import { McpSecretBridge } from './runtime/mcp/secrets'
import { McpTrustStore } from './runtime/mcp/trust'
import { OfficeRuntimeOwner } from './runtime/office/runtime-owner'
import { OfficeHtmlPrintBridge } from './runtime/office/print/host-bridge'
import { createProviderPrewarmer } from './runtime/models/provider-prewarm'
import { HtmlRenderBridge } from './runtime/html-render/host-bridge'
import { htmlRenderHandlers } from './runtime/html-render/handlers'
import { loadHtmlRenderLibraryCatalog } from './runtime/html-render/libraries'
import { HtmlRenderService } from './runtime/html-render/service'
import { outputHandlers } from './runtime/outputs/handlers'
import { pluginHandlers } from './runtime/plugins/handlers'
import { PluginStore } from './runtime/plugins/store'
import { ProjectRegistry } from './runtime/project'
import { SessionManager } from './runtime/session/manager'
import { SkillStore } from './runtime/skills/store'
import { readPluginAgent } from './runtime/subagents/definitions'
import { AgentRegistry } from './runtime/subagents/registry'
import { resolveProjectAncestors } from './runtime/skills/discovery'
import { applyToolchainEnvironment, describeToolchain, resolveToolchainLayout } from './runtime/toolchain-env'
import { InspectStore, JsonStorageDriver } from './storage'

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
/** 随包图表库目录（对话内 HTML 可视化；镜像 COGENT_BUNDLED_PLUGINS_DIR，未设则没有可用图表库） */
const HTML_RENDER_DIR = process.env.COGENT_HTML_RENDER_DIR?.trim() || undefined

// 方言模块预热：pi-ai 的 API 方言是**首次请求时**才动态 import（lazyApi），
// 冷启动会拉起整个厂商 SDK，首次文件访问可占数秒；文件打开慢已由探针确认，
// 但不能仅凭等待就断言是 Defender 扫描。预热复用同一模块缓存，降低首句延迟。
// 首次握手后仍预加载全部三个方言，命中真实请求的同一模块缓存；
// 由下方实例 owner 逐个调度，避免并发模块求值集中占用首屏请求的事件循环。

export async function startHost(): Promise<ImChatClient> {
  // 只记录阶段与进程启动后的累计耗时，凭据、请求参数和会话内容不进启动日志。
  const startup = (stage: string): void => {
    process.stderr.write(`[startup] +${Math.round(process.uptime() * 1000)}ms ${stage}\n`)
  }
  const storageLease = await acquireStorageLease(STORAGE_ROOT, 'host')
  // 托管工具链投影（托管依赖体系）：随包 Node + Node 工具箱 + 完整 Python + 原生办公 CLI + 随包字体 → Host 子进程环境
  //（Agent Shell / 插件 stdio MCP / 办公 worker 共用）；不劫持系统 python3/node，overlay 定址在用户可写目录 STORAGE_ROOT
  const toolchain = resolveToolchainLayout(process.env.COGENT_RUNTIME_RESOURCES_DIR?.trim() || undefined, STORAGE_ROOT)
  // 冷启动只 stat 核心入口；450 MB 全量哈希挪到握手后后台（见 handleInitialize），否则每次启动都要先读完整个工具链。
  let runtimeManager: RuntimeToolchainManager | undefined
  if (toolchain.toolchainDir !== undefined) {
    startup('校验随包工具链核心入口')
    const core = verifyRuntimeCore(toolchain.toolchainDir)
    if (!core.ok) throw new Error(`随包工具链核心入口不可用，请修复安装：${core.errors.slice(0, 5).join('；')}`)
    runtimeManager = new RuntimeToolchainManager(STORAGE_ROOT, process.env.COGENT_RUNTIME_RESOURCES_DIR ?? null)
    startup('随包工具链核心入口通过')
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
  // 插件座（docs/模块/插件座.md）：发现/安装/启停/信任单写者；技能、MCP 与子智能体只产出投影给既有三座。
  // 升级/卸载提交索引后立即排空旧版本连接，再把技能根与 MCP 定义交给 SkillStore / McpConfigStore。
  // 子智能体定义的解析由子会话座提供（两座互不依赖，在这里对接）：插件管理页列出的是同一套解析的结论。
  const archiveExtractor = createArchiveExtractor()
  const pluginStore = new PluginStore(join(STORAGE_ROOT, 'plugins'), mcpTrust, {
    extract: archiveExtractor.extract,
    ...(BUNDLED_PLUGINS_DIR !== undefined && { bundledDir: BUNDLED_PLUGINS_DIR }),
    onDrain: (request) => mcpRuntime.drainPlugin(request.pluginId, request.oldStorageKey),
    parseAgent: readPluginAgent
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
  // 子智能体注册表（docs/模块/子会话座.md）：内置垫底 + 插件 agents 根 + 用户与项目逐级祖先的
  // .claude/agents、.cogent/agents；启停与运行上限在 <hostRoot>/agents.json。项目祖先在这里
  // 注入、本座不重写（与技能根同一模式：次根先入、主根最后入，各自远祖先在前）
  const agentRegistry = new AgentRegistry(STORAGE_ROOT, {
    claudeRoot: CLAUDE_ROOT,
    pluginRoots: (cwds) => pluginStore.agentRoots(cwds),
    projectDirs: (cwds) => [...cwds].reverse().flatMap((cwd) => resolveProjectAncestors(cwd))
  })
  const officeRuntime = new OfficeRuntimeOwner({
    hostRoot: STORAGE_ROOT,
    workerPath: process.env.COGENT_OFFICE_WORKER?.trim() || join(import.meta.dirname, 'office-worker.js')
  })
  // 默认仅做核心入口 stat 校验（毫秒级）；设置 COGENT_STRICT_TOOLCHAIN_VERIFY=1 时启用后台全量哈希并在失败时降级办公工具链。
  let scheduleIntegrityCheck: () => void = () => {}
  if (toolchain.toolchainDir !== undefined && runtimeManager !== undefined) {
    const checkedDir = toolchain.toolchainDir, manager = runtimeManager
    let started = false
    scheduleIntegrityCheck = () => {
      if (started) return
      started = true
      if (process.env.COGENT_STRICT_TOOLCHAIN_VERIFY !== '1') {
        setImmediate(() => {
          try { manager.pruneInactive() } catch (error) { process.stderr.write(`[toolchain] 旧运行时回收失败（不影响本次完整性结论）：${error instanceof Error ? error.message : String(error)}\n`) }
        })
        return
      }
      // 全量哈希未完成前办公作业必须等待；旧 overlay 也只在核验通过后回收，避免把唯一可用副本删掉。
      // 先登记完整性 Promise，再开始异步读取；握手帧和普通 RPC 不等待工具链后台核验。
      // 保留 setImmediate 交接，让 initialize 的响应先进入传输层。
      const check = new Promise<void>(resolve => {
        setImmediate(() => {
          void verifyRuntimeIntegrityAsync(checkedDir).then(result => {
            if (result.ok) {
              process.stderr.write('[toolchain] 全量完整性校验通过\n')
              try { manager.pruneInactive() } catch (error) { process.stderr.write(`[toolchain] 旧运行时回收失败（不影响本次完整性结论）：${error instanceof Error ? error.message : String(error)}\n`) }
              return
            }
            officeRuntime.markIntegrityDegraded(`随包工具链完整性校验失败：${result.errors.slice(0, 5).join('；')}`)
            process.stderr.write(`[toolchain] 全量完整性校验失败，托管办公工具链已降级（普通对话与文件操作不受影响）：${result.errors.slice(0, 5).join('；')}\n`)
          }).catch(error => {
            officeRuntime.markIntegrityDegraded('随包工具链完整性校验异常')
            process.stderr.write(`[toolchain] 全量完整性校验异常，托管办公工具链已降级：${error instanceof Error ? error.message : String(error)}\n`)
          }).finally(resolve)
        })
      })
      officeRuntime.trackIntegrityCheck(check)
    }
  }
  for (const removed of officeRuntime.cleanup()) process.stderr.write(`[office] 清理过期输出目录：${removed}\n`)
  const htmlPrinter = new OfficeHtmlPrintBridge(officeRuntime, (method, value) => {
    if (method === 'office.print.request') notify(method, value as import('../protocol').OfficePrintRequest)
    else notify(method, value)
  }, process.env.COGENT_DESKTOP_USER_DATA !== undefined)
  // 对话内 HTML 可视化：随包图表库清单装载一次（按摘要核验，进程内不变）；预览与测量经私有 stdio 交 Main 的隐藏执行器
  startup('装载随包图表库')
  const htmlLibraries = await loadHtmlRenderLibraryCatalog(HTML_RENDER_DIR)
  for (const problem of htmlLibraries.problems) process.stderr.write(`[html-render] ${problem}\n`)
  const htmlBridge = new HtmlRenderBridge((method, value) => notify(method, value as ProtocolEvents[typeof method]), process.env.COGENT_DESKTOP_USER_DATA !== undefined)
  const browserBridge = new BrowserBridge((method, value) => notify(method, value as ProtocolEvents[typeof method]))
  const workspaceBridge = new WorkspaceStatusBridge((method, value) => notify(method, value as ProtocolEvents[typeof method]), browserBridge)
  const desktopHostEnv = process.env.COGENT_DESKTOP_USER_DATA !== undefined
  let desktopHandshakeVerified = false
  const resolveWebCallerKind = (transport: 'stdio' | 'network'): WebCallerKind => {
    if (transport !== 'stdio') return 'restricted'
    if (desktopHostEnv && desktopHandshakeVerified && hasRemoteInternalEndpointSnapshot()) return 'desktop'
    if (!desktopHostEnv && isHeadlessNativeWebEnabled()) return 'headless-stdio'
    return 'restricted'
  }
  const sessions = new SessionManager(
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
    // MCP Apps 三件随后经 attachAppServices 装配；子智能体注册表在这里给，子会话座才装配
    undefined,
    agentRegistry,
    undefined,
    desktopHostEnv
  )
  sessions.isIm3GuideEnabled = () => workspaceBridge.isIm3GuideEnabled()
  browserBridge.setSecretConsumer((refs, sessionId, validate) => sessions.consumeSecrets(refs, sessionId, validate))
  const files = new FileService((sessionId, turnId) => sessions.fileContext(sessionId, turnId), undefined,
    [STORAGE_ROOT, ...(process.env.COGENT_DESKTOP_USER_DATA === undefined ? [] : [process.env.COGENT_DESKTOP_USER_DATA])])
  // 对话内 HTML 可视化 owner：Host 是快照、授权、提交与保留的唯一 owner，经端口回借会话运行时的能力
  const viewerTheme: { current?: HtmlRenderTheme } = {}
  const htmlRenders = new HtmlRenderService({
    hostRoot: STORAGE_ROOT,
    files,
    libraries: htmlLibraries,
    bridge: htmlBridge,
    requireSession: (sessionId) => sessions.htmlRenderRequireSession(sessionId),
    hasReference: (sessionId, render) => sessions.htmlRenderHasReference(sessionId, render),
    idle: () => sessions.htmlRenderIdle(),
    viewerTheme: () => viewerTheme.current
  })
  const fileViews = new FileViewsService(files, sessions.outputs, undefined, (value) => notify('fileViews.directoryChanged', value), path => sessions.fileRoots.target(path), (scopeId, path) => sessions.resolveManagedWorkspaceRoot(scopeId, path), scopeId => sessions.preparedDraftWorkspaceRoot(scopeId), async (input, signal) => {
    try {
      const converted = await officeRuntime.convert({ path: input.path }, 'pdf', signal, 'foreground', input.sessionId)
      const pdfFile = converted.files.find(file => file.mime === 'application/pdf')
      if (pdfFile === undefined || pdfFile.bytes > 32 * 1024 * 1024) return { ok: false, reason: 'PDF 产物缺失或超过 32 MiB 预览上限' }
      const bytes = await readFile(pdfFile.path)
      return { ok: true, base64: bytes.toString('base64'), bytes: bytes.length, backend: converted.backend }
    } catch (error) {
      signal.throwIfAborted()
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'OFFICE_BACKEND_REQUIRED' || code === 'OFFICE_UNAVAILABLE' || code === 'OFFICE_UNSUPPORTED') {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
      throw error
    }
  })
  const leaseBridge = new FileLeaseBridge(() => fileViews, () => officeRuntime)
  const mcpApps = new McpAppsOwner({
    runtime: mcpRuntime,
    leaseBridge,
    notify: (method, params) => notify(method, params as ProtocolEvents[typeof method]),
    scopeOfSession: (sessionId) => sessions.mcpScopeOf(sessionId),
    scopeOfDraft: (draftId, projectId) => {
      if (projectId === undefined) return { cwd: sessions.preparedDraftWorkspaceRoot('draft:' + draftId)?.path ?? homedir() }
      const project = projects.get(projectId)
      if (project === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '项目不存在')
      return { projectId, cwd: project.cwds[0] }
    },
    ownsDraft: (sessionId, draftId) => sessions.sessionOfAttachmentDraft('new-' + draftId) === sessionId,
    authorizeServerTool: (sessionId, serverName, toolName, args, signal) => sessions.authorizeMcpAppServerTool(sessionId, serverName, toolName, args, signal),
    importCopy: (sessionId, input, signal) => sessions.importMcpAppCopy(sessionId, input, signal),
    audit: (kind, sessionId, metadata) => {
      try {
        const root = join(STORAGE_ROOT, 'plugins')
        mkdirSync(root, { recursive: true })
        appendRotatingLog(join(root, 'audit.jsonl'), { at: new Date().toISOString(), kind, sessionId, ...metadata })
        sessions.recordMcpAppEvent(sessionId, kind, metadata)
      } catch (error) { process.stderr.write(`[mcpApps] 审计写入失败：${error instanceof Error ? error.message : String(error)}\n`) }
    },
    onPageToolsChanged: (sessionId) => sessions.syncPageTools(sessionId)
  })
  sessions.attachAppServices({ mcpApps, office: officeRuntime, leaseBridge, htmlPrinter, htmlRenders })
  sessions.runtimeSection = describeToolchain(toolchain)
  // 子会话座启动对账：上次异常退出时残留的 running 子会话标为失联，在各自父会话的下一回合前说明一次
  sessions.reconcileSubagents()
  mcpRuntime.subscribe(() => mcpApps.invalidateUnavailable())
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
    if (method !== 'mcp.oauth.persistState' && method !== 'mcp.oauth.openUrl' && !method.startsWith('mcpApps.') && !method.startsWith('office.print.') && !method.startsWith('html.preview.') && !method.startsWith('html.measure.') && !method.startsWith('browser.control.') && !method.startsWith('workspace.status.')) broadcastEvent?.(frame)
  }

  /** 响应发送 */
  function reply(response: RpcResponse): void {
    writeStdout(JSON.stringify(response) + '\n')
  }
  const im = new ImChatClient(params => {
    writeStdout(JSON.stringify({ jsonrpc: '2.0', method: 'im.session.request', params }) + '\n')
  })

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
  const warmProviderApis = createProviderPrewarmer([
    () => import('@earendil-works/pi-ai/api/anthropic-messages'),
    () => import('@earendil-works/pi-ai/api/openai-completions'),
    () => import('@earendil-works/pi-ai/api/openai-responses')
  ], () => !stopping)
  function prewarmProviderApis(): void { void warmProviderApis() }
  const requests = new Set<Promise<unknown>>()
  function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise
    stopping = true
    shutdownPromise = (async () => {
      await runShutdownSteps([
        { name: 'IM 后台请求', close: () => im.dispose() },
        { name: '归档 Worker', close: () => archiveExtractor.dispose() },
        { name: '插件在途写入', close: () => pluginStore.drain() },
        { name: '会话与工具', close: () => sessions.shutdown() },
        { name: '桌面工作区观察', close: () => workspaceBridge.dispose() },
        { name: '附件解析', close: () => disposeAttachmentParsers() },
        { name: 'MCP Apps', close: () => mcpApps.dispose('host-shutdown') },
        { name: 'MCP 交互', close: () => mcpElicitation.dispose() },
        { name: 'OAuth', close: () => mcpOAuth.dispose() },
        { name: 'MCP 连接', close: () => mcpRuntime.disposeAll() },
        { name: 'MCP 凭据桥', close: () => mcpSecrets.dispose() },
        { name: '文件视图', close: () => fileViews.dispose() },
        { name: '文件租约桥', close: () => leaseBridge.dispose() },
        { name: 'HTML 可视化', close: () => htmlRenders.drain() },
        { name: 'HTML 执行器桥', close: () => { htmlBridge.dispose() } },
        { name: '静态打印桥', close: () => htmlPrinter.dispose() },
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
    if (p.imSession !== undefined && transport !== 'stdio') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'IM 会话只接受宿主管道')
    }
    if (p.im3BrowserAvailable !== undefined && transport !== 'stdio') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'IM3 页面能力声明只接受宿主管道')
    }
    if (p.im3BrowserEnabled !== undefined && transport !== 'stdio') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'IM3 页面开关状态只接受宿主管道')
    }
    if (p.internalEndpoints !== undefined && transport !== 'stdio') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '内部端口快照只接受宿主管道')
    }
    if (p.internalEndpoints !== undefined) {
      const snap: unknown = p.internalEndpoints
      if (
        typeof snap !== 'object' ||
        snap === null ||
        Array.isArray(snap) ||
        typeof (snap as { generationId?: unknown }).generationId !== 'string' ||
        ((snap as { generationId: string }).generationId.length === 0) ||
        typeof (snap as { seq?: unknown }).seq !== 'number' ||
        !Number.isSafeInteger((snap as { seq: number }).seq) ||
        (snap as { seq: number }).seq < 0 ||
        !Array.isArray((snap as { ports?: unknown }).ports) ||
        !(snap as { ports: unknown[] }).ports.every((port) => typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535)
      ) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'internalEndpoints 快照格式非法')
      }
      const verified = snap as { generationId: string; seq: number; ports: number[] }
      syncRemoteInternalEndpoints(verified)
      if (desktopHostEnv && p.client === 'cogent-main') desktopHandshakeVerified = true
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
      if (p.imSession !== undefined) im.update(p.imSession)
      workspaceBridge.setIm3BrowserAvailable(p.im3BrowserAvailable === true)
      workspaceBridge.setIm3BrowserEnabled(p.im3BrowserAvailable === true && p.im3BrowserEnabled === true)
      startup('initialize 完成')
      // 等握手帧发出再预热 SDK；全量校验对 stdio 与 HTTP 都要跑，且办公作业会等待它。
      setImmediate(prewarmProviderApis)
    }
    scheduleIntegrityCheck()
    return {
      service: 'cogent-agent',
      protocolVersion: PROTOCOL_VERSION,
      node: process.version,
      ...(transport === 'stdio' && { browserControlVersion: 1 as const, browserActions: [...BROWSER_ACTIONS], browserFeatures: [...BROWSER_FEATURES], workspaceContextVersion: 1 as const, workspaceReferenceSources: [...WORKSPACE_REFERENCE_SOURCES] }),
      // HTTP 门开着才带（装配序保证：HTTP 启动 await 完成先于主循环收帧）
      ...(httpPort !== undefined ? { httpPort } : {})
    }
  }
  const sessionRpc = createSessionRpc({ sessions, fileViews, files, notify, getEventWatermark: () => eventWatermark }, workspaceBridge, () => resolveWebCallerKind('stdio'))
  const projectRpc = createProjectRpc({ sessions, projects, notify })
  const credentialsRpc = createCredentialsRpc({ credentials, applyRuntimeKey, onConfigured: providerId => sessions.retryPendingSelections(providerId) })
  const modelsRpc = createModelsRpc({ sessions, notify })
  const skillsRpc = createSkillsRpc({ skillStore, isIm3GuideEnabled: () => workspaceBridge.isIm3GuideEnabled() })
  const agentsRpc = createAgentsRpc({ agentRegistry, sessions })
  const mcpAppsRpc = createMcpAppsRpc({ mcpApps })
  const pluginsRpc = createPluginsRpc({ mcpRuntime, pluginStore })


  /**
   * 方法注册表：method 名 → handler。
   * handler 内部信任协议类型（边界校验已在入口完成），业务异常直接 throw，
   * 由 dispatch 统一转成错误帧 —— 不要在 handler 里自行 try/catch。
   */
  const handlers = new Map<string, (params: unknown) => unknown>([
    ['office.print.result', (params) => htmlPrinter.accept(params)],
    ['im.session.state', (params) => im.update(params)],
    ['im.session.result', (params) => im.accept(params)],
    ...htmlRenderHandlers(htmlRenders, viewerTheme),
    ...sessionRpc.handlers,
    ['browser.control.result', params => browserBridge.accept(params)],
    ['browser.control.interrupt', params => workspaceBridge.interruptBrowser(params)],
    ['workspace.status.result', (params) => workspaceBridge.accept(params)],
    ['workspace.status.revoke', (params) => workspaceBridge.revoke(params)],
    ['im3.browser.state', (params) => {
      const enabled = (params as { enabled?: unknown }).enabled === true
      workspaceBridge.setIm3BrowserEnabled(enabled)
      return { ok: true as const }
    }],
    ['internal.endpoints.update', (params) => {
      const delta = params as { generationId?: unknown; seq?: unknown; op?: unknown; port?: unknown }
      if (
        typeof delta.generationId !== 'string' ||
        delta.generationId.length === 0 ||
        typeof delta.seq !== 'number' ||
        !Number.isSafeInteger(delta.seq) ||
        delta.seq < 0 ||
        (delta.op !== 'add' && delta.op !== 'remove') ||
        typeof delta.port !== 'number' ||
        !Number.isInteger(delta.port) ||
        delta.port < 1 ||
        delta.port > 65535
      ) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'internal.endpoints.update 参数非法')
      }
      return {
        ok: true as const,
        applied: applyRemoteInternalEndpointDelta({
          generationId: delta.generationId,
          seq: delta.seq,
          op: delta.op,
          port: delta.port
        })
      }
    }],
    ...projectRpc.handlers,
    ...credentialsRpc.handlers,
    ...modelsRpc.handlers,
    ...skillsRpc.handlers,
    ...agentsRpc.handlers,
    ...mcpAppsRpc.handlers,
    ...pluginsRpc.handlers,

    ...mcpHandlers({ config: mcpConfig, runtime: mcpRuntime, trust: mcpTrust, projects, oauth: mcpOAuth, secrets: mcpSecrets, elicitation: mcpElicitation }),
    ...fileHandlers(files),
    ...fileViewHandlers(fileViews),
    ...outputHandlers(sessions.outputs, files, (sessionId) => { sessions.fileContext(sessionId) }),
    ...changeHandlers(sessions.changes, (sessionId) => { sessions.fileContext(sessionId) }),
    ...attachmentHandlers(sessions.attachments, new AttachmentConfig(STORAGE_ROOT, sessions.directoryGrants), draftId => sessions.sessionOfAttachmentDraft(draftId)),
    // 插件座：list/read/setEnabled/uninstall/refreshDevDir/trust.decide 经注册表；install 与
    // revealTarget 仅壳内（main/ipc/plugins.ts 经 handleTrusted 原生弹窗后直调）
    ...pluginHandlers({ store: pluginStore, runtime: mcpRuntime, projects }),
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
  async function handleFrame(raw: string, transport: 'stdio' | 'network', allowedSessionIds?: string[], searchSource?: string, allowIm3Browser = transport === 'stdio'): Promise<RpcResponse | null> {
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
      process.stderr.write('[host] dropped malformed frame\n')
      return null
    }

    if (frame.method === 'host.shutdown') {
      if (transport !== 'stdio') return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: '仅宿主管道可关闭 Host' } }
      try { await shutdown(); return { jsonrpc: '2.0', id: frame.id, result: { ok: true } } }
      catch (error) { return { jsonrpc: '2.0', id: frame.id, error: toRpcError(error) } }
    }
    // 退出时旋转 token 仍须完成同代 main 的落盘确认，否则 provider.settled 会与关停互等。
    if (stopping && !(transport === 'stdio' && frame.method === 'mcp.oauth.persistResult')) return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: 'Host 正在退出' } }
    // IM 回执与 HTML 展示租约、执行器回执均通过受信 stdio。
    if (transport !== 'stdio' && [
      'capability.revoke', 'mcp.secrets.sync', 'mcp.oauth.persistResult', 'mcp.elicitation.respond',
      'office.print.result', 'im.session.state', 'im.session.result', 'html.preview.result', 'html.measure.result',
      'htmlRenders.acquire', 'htmlRenders.release', 'htmlRenders.releaseDocument', 'htmlRenders.setTheme',
      'agent.submitDesktop', 'agent.desktopSubmission', 'browser.control.result', 'browser.control.interrupt', 'workspace.status.result', 'workspace.status.revoke', 'im3.browser.state',
      'internal.endpoints.update',
      'shell.list', 'shell.output', 'shell.stop'
    ].includes(frame.method)) {
      return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: '此方法只允许宿主专属通道调用' } }
    }
    if (transport !== 'stdio' && frame.method === 'capability.issue' && (frame.params as Partial<CapabilityIssueParams> | null)?.constraints !== undefined) {
      return { jsonrpc: '2.0', id: frame.id, error: { code: RpcErrorCode.InvalidRequest, message: 'Guest 主体只允许受信宿主管道签发' } }
    }
    const handler = frame.method === 'initialize'
      ? (params: unknown) => handleInitialize(params, transport)
      : frame.method === 'agent.submit' ? (params: unknown) => sessionRpc.submit(params, allowIm3Browser, transport === 'stdio', resolveWebCallerKind(transport))
        : frame.method === 'session.continue' ? (params: unknown) => sessionRpc.continueSession(params, transport === 'stdio', resolveWebCallerKind(transport))
          : frame.method === 'session.setSelection' ? (params: unknown) => sessionRpc.setSelection(params, transport === 'stdio')
            : frame.method === 'session.search' ? (params: unknown) => sessionRpc.search(params, allowedSessionIds, searchSource)
              : frame.method === 'session.messages' && transport === 'stdio' ? (params: unknown) => sessionRpc.messages(params, true)
                : handlers.get(frame.method)
    if (!handler) {
      return {
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: RpcErrorCode.MethodNotFound, message: `unknown method: ${frame.method}` }
      }
    }

    const request = Promise.resolve().then(() => handler(parseRpcParams(frame.method, frame.params ?? {})))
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
    const http = await startHttpRpc((raw, context) => handleFrame(raw, 'network', context?.allowedSessionIds, context?.searchSource, context?.allowIm3Browser === true), {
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
  return im
}
