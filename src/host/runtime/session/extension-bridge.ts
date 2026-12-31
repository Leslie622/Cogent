/** SessionExtensionBridge拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { JsonValue } from '@earendil-works/pi-ai'
import type {
  AgentSession,
  ExtensionAPI,
  ToolDefinition
} from '@earendil-works/pi-coding-agent'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { homedir } from 'node:os'
import type { McpAppsPageTool } from '../../../protocol'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import { SessionInspector } from '../inspector'
import type { McpAppsOwner, PageToolMeta } from '../mcp/apps-owner'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import { createOfficeTools } from '../office/tools'
import type { OfficeCandidates } from '../office/candidates/service'
import type { StreamingState } from './state'
import { SkillStore } from '../skills/store'
import { OFFICE_TOOL_NAMES } from '../tool-meta'
import { OfficeSkillGuard, OFFICE_PRODUCTION_SKILLS, officeStaticToolsEnabled } from '../office/skills/guard'
import type { LoadedSkillResult } from '../skills/store'
import type { OfficeHtmlPrintBridge } from '../office/print/host-bridge'
import { DELEGATION_TOOLS, type ChildTool } from '../subagents/types'
import { createCogentBashTool, type BackgroundBashPort } from '../bash-execution'
import { SHELL_TOOLS } from '../shells/tools'
import { WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME, type WebCallerKind } from '../web/types'
import { toPiTool } from './child-bridge'
import { Session } from './state'

const DELEGATION_TOOL_SET = new Set<string>(DELEGATION_TOOLS)
const SHELL_TOOL_SET = new Set<string>(SHELL_TOOLS)
interface SessionExtensionBridgeContext {
  readonly apps: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge; htmlPrinter?: OfficeHtmlPrintBridge } | undefined
  readonly modelSupportsImage: (sessionId: string) => boolean
  readonly sessions: Map<string, Session>
  readonly workspaceRoots: (session: Session) => string[]
  readonly skillStore: SkillStore
  readonly ensureInspector: (session: Session) => SessionInspector
  readonly officeCandidates?: OfficeCandidates
  readonly streaming?: Map<string, StreamingState>
  readonly delegationTools?: (sessionId: string) => ChildTool[]
  readonly shellToolSupport?: {
    bashPort: (sessionId: string) => BackgroundBashPort
    tools: (sessionId: string) => ToolDefinition[]
    cwdOf: (session: Session) => string
  }
  readonly webToolSupport?: {
    canFetch: (callerKind: WebCallerKind) => boolean
    canSearch: (sessionId: string, callerKind: WebCallerKind, pi?: AgentSession) => boolean
    fetchTool: (sessionId: string) => ToolDefinition
    searchTool: (sessionId: string) => ToolDefinition
  }
}
export class SessionExtensionBridge {
  constructor(private readonly context: SessionExtensionBridgeContext) { }

  /** 会话 → pi ExtensionAPI（内联扩展装配时捕获；registerTool 只能在扩展活动期调用） */
  readonly extensionApis = new Map<string, ExtensionAPI>()

  /** 会话 → 本进程内已加载的办公生产技能名（重启恢复的会话未重新加载前保持未注册） */
  readonly officeSkillsLoaded = new Map<string, Set<string>>()

  /** 会话 → 已注册的办公工具（幂等键） */
  readonly officeToolsRegistered = new Set<string>()
  private readonly officeGuards = new Map<string, OfficeSkillGuard>()

  /** 会话 → 已注册的 app__* 页面工具限定名 */
  readonly pageToolsRegistered = new Map<string, Set<string>>()
  /** 会话 → 最近一次同步给模型的 bash/shell 工具是否处于受信桌面模式 */
  private readonly shellDesktopMode = new Map<string, boolean>()
  private readonly shellToolsRegistered = new Set<string>()
  private readonly webToolsRegistered = new Map<string, Set<string>>()


  // ———— MCP Apps 页面工具 / 办公生产工具（插件座 §5.4 / §6.2）————

  /** 匹配的办公生产技能名（任一来源；viewer 类技能不授予生产工具） */
  static readonly OFFICE_PRODUCTION_SKILLS = OFFICE_PRODUCTION_SKILLS


  attachExtensionApi(sessionId: string, pi: ExtensionAPI): void {
    if (this.extensionApis.get(sessionId) !== pi) this.officeGuards.get(sessionId)?.clear()
    this.extensionApis.set(sessionId, pi)
    // 会话重建（换根 / 恢复）后把已登记的页面工具与已加载的办公技能重新注册到新 pi 实例
    const tools = this.context.apps?.mcpApps.pageToolsOf(sessionId) ?? []
    if (tools.length > 0) this.syncPageTools(sessionId)
    if (officeStaticToolsEnabled() || (this.officeSkillsLoaded.get(sessionId)?.size ?? 0) > 0) this.registerOfficeTools(sessionId)
    // 启用后台 Shell 试用开关的主会话中，bash 改为通过扩展 API 注册；初始按当前回合来源（默认非桌面）挂载。
    if (this.context.shellToolSupport !== undefined) {
      this.syncShellTools(sessionId, this.context.streaming?.get(sessionId)?.desktopOrigin === true)
    }
    if (this.context.webToolSupport !== undefined) {
      this.syncWebTools(sessionId, this.context.streaming?.get(sessionId)?.webCallerKind ?? 'restricted')
    }
  }


  releaseExtensionApi(sessionId: string): void {
    this.extensionApis.delete(sessionId)
    this.officeToolsRegistered.delete(sessionId)
    this.officeGuards.delete(sessionId)
    this.pageToolsRegistered.delete(sessionId)
    this.shellDesktopMode.delete(sessionId)
    this.shellToolsRegistered.delete(sessionId)
    this.webToolsRegistered.delete(sessionId)
  }


  /** 页面工具目录变化（握手 / list_changed / 关闭撤销）→ 同步 pi 的 app__* 注册 */
  syncPageTools(sessionId: string): void {
    const pi = this.extensionApis.get(sessionId)
    if (pi === undefined || this.context.apps === undefined) return
    const live = new Map(this.context.apps.mcpApps.pageToolsOf(sessionId).map((meta) => [meta.qualifiedName, meta]))
    const registered = this.pageToolsRegistered.get(sessionId) ?? new Set<string>()
    for (const name of registered) if (!live.has(name)) {
      // pi 不提供 unregister：按官方 MCP 扩展同样重新注册为 hidden
      pi.registerTool({ ...this.pageToolDefinition(sessionId, name, { name: name.split('__').at(-1) ?? name, inputSchema: { type: 'object' } }, { qualifiedName: name, sessionId, instanceId: '', generation: -1, serverName: '', originalToolName: '' }), exposure: 'hidden', defaultActive: false })
      registered.delete(name)
    }
    for (const [name, meta] of live) {
      if (registered.has(name)) continue
      const tool = this.context.apps.mcpApps.live(meta.instanceId)?.pageTools.find(t => t.name === meta.originalToolName)
      pi.registerTool(this.pageToolDefinition(sessionId, name, tool ?? { name: meta.originalToolName, inputSchema: { type: 'object' } }, meta))
      registered.add(name)
    }
    this.pageToolsRegistered.set(sessionId, registered)
    this.syncDelegationTools(sessionId)
    this.syncShellTools(sessionId, this.context.streaming?.get(sessionId)?.desktopOrigin === true)
    this.syncWebTools(sessionId, this.context.streaming?.get(sessionId)?.webCallerKind ?? 'restricted')
  }


  pageToolDefinition(sessionId: string, qualifiedName: string, tool: McpAppsPageTool, meta: PageToolMeta): ToolDefinition {
    const schema = typeof tool.inputSchema === 'object' && 'type' in tool.inputSchema ? tool.inputSchema : { type: 'object', properties: {} }
    return defineTool({
      name: qualifiedName,
      label: `${tool.title ?? tool.name}（${meta.serverName} 面板）`,
      description: tool.description?.trim() || `MCP App 页面工具 ${tool.name}（服务 ${meta.serverName}）`,
      parameters: schema,
      annotations: meta.annotations,
      exposure: 'direct',
      // 执行前代次复核：标签关闭 / 换文档 / 重载 / 禁用后旧代次调用一律拒绝
      execute: async (_callId, params, signal) => {
        const current = this.context.apps?.mcpApps.getPageToolMeta(sessionId, qualifiedName)
        if (current === undefined || current.generation !== meta.generation || current.instanceId !== meta.instanceId) throw new Error('页面工具所属面板已关闭或已换代')
        signal?.throwIfAborted()
        return this.context.apps!.mcpApps.callPageTool(sessionId, qualifiedName, params as Record<string, unknown>, { signal, modelSupportsImage: this.context.modelSupportsImage(sessionId) }).then((result): AgentToolResult => ({
          // pi 工具结果只收文本/图片块；其余块（resource_link / resource / audio）降为 JSON 文本
          content: result.content.flatMap((block): AgentToolResult['content'] => block.type === 'text' || block.type === 'image' ? [block] : [{ type: 'text', text: JSON.stringify(block) }]),
          ...(result.isError === true && { isError: true as const }),
          details: { serverName: meta.serverName, tool: meta.originalToolName, instanceId: meta.instanceId, generation: meta.generation, ...(result.structuredContent !== undefined && { structuredContent: JSON.parse(JSON.stringify(result.structuredContent)) as JsonValue }) }
        }))
      }
    })
  }


  /** 办公生产技能加载后幂等注册执行/候选工具（pi refreshTools 因 allowlist 已放行立即激活） */
  registerOfficeTools(sessionId: string): void {
    const pi = this.extensionApis.get(sessionId)
    if (pi === undefined || this.context.apps === undefined || this.officeToolsRegistered.has(sessionId)) return
    const session = this.context.sessions.get(sessionId)
    if (session === undefined) return
    const guard = this.officeGuards.get(sessionId) ?? new OfficeSkillGuard(this.context.skillStore, () => this.context.workspaceRoots(session), () => this.extensionApis.get(sessionId))
    this.officeGuards.set(sessionId, guard)
    for (const tool of createOfficeTools({
      sessionId,
      roots: () => this.context.workspaceRoots(session),
      cwd: () => session.workspace?.cwd ?? session.summary.cwd ?? homedir(),
      owner: this.context.apps.office,
      htmlPrinter: this.context.apps.htmlPrinter,
      candidates: this.context.officeCandidates,
      ...(this.context.officeCandidates === undefined ? {} : { candidateRun: () => {
        const run = this.context.streaming?.get(sessionId)
        if (run?.turnId === undefined || run.stopRequested) throw new Error('当前没有可用的办公候选回合')
        return { turnId: run.turnId, owner: run }
      }, canPrepareCandidate: () => session.summary.planEnabled !== true }),
      leaseBridge: this.context.apps.leaseBridge,
      modelSupportsImage: () => this.context.modelSupportsImage(sessionId),
      modelImageLimits: () => session.pi?.routedModel?.model.inputLimits?.images ?? session.pi?.model?.inputLimits?.images,
      officeSkillsActive: () => guard.active(),
      resolveGrant: (handle) => {
        for (const instance of this.context.apps!.mcpApps.instancesOf(sessionId)) {
          if (instance.grantHandle === handle) {
            const grant = this.context.apps!.leaseBridge.live(handle, instance.instanceId)
            if (grant !== undefined) return { instanceId: instance.instanceId, handle, size: grant.size, name: grant.name }
          }
        }
        return undefined
      }
    })) pi.registerTool(tool)
    this.officeToolsRegistered.add(sessionId)
    this.context.ensureInspector(session).skillLoaded({ name: OFFICE_TOOL_NAMES.join('/'), trigger: 'tool', origin: 'office-runtime', pluginId: 'bundled:office-runtime' })
    this.syncDelegationTools(sessionId)
    this.syncShellTools(sessionId, this.context.streaming?.get(sessionId)?.desktopOrigin === true)
    this.syncWebTools(sessionId, this.context.streaming?.get(sessionId)?.webCallerKind ?? 'restricted')
  }

  /**
   * 按本轮原生联网调用主体、生效配置与当前模型通道独立启停 web_fetch 与 web_search：
   * 无搜索源不影响抓取；关闭或受限入口立即撤下对应工具，不留活跃声明。
   */
  syncWebTools(sessionId: string, callerKind: WebCallerKind, pi?: AgentSession): void {
    const support = this.context.webToolSupport
    if (support === undefined) return
    const session = this.context.sessions.get(sessionId)
    const ext = this.extensionApis.get(sessionId)
    if (session === undefined || ext === undefined) return
    const target = pi ?? session.pi
    const fetchEnabled = support.canFetch(callerKind)
    const searchEnabled = support.canSearch(sessionId, callerKind, target)
    let registeredSet = this.webToolsRegistered.get(sessionId)
    if (registeredSet === undefined) {
      registeredSet = new Set<string>()
      this.webToolsRegistered.set(sessionId, registeredSet)
    }
    if (fetchEnabled && !registeredSet.has(WEB_FETCH_TOOL_NAME)) {
      ext.registerTool(support.fetchTool(sessionId))
      registeredSet.add(WEB_FETCH_TOOL_NAME)
    }
    if (searchEnabled && !registeredSet.has(WEB_SEARCH_TOOL_NAME)) {
      ext.registerTool(support.searchTool(sessionId))
      registeredSet.add(WEB_SEARCH_TOOL_NAME)
    }
    if (target === undefined || typeof target.getActiveToolNames !== 'function' || typeof target.getAllTools !== 'function' || typeof target.setActiveToolsByName !== 'function') return
    const active = target.getActiveToolNames()
    const registeredNames = new Set(target.getAllTools().map((tool) => tool.name))
    const next = active.filter((name) => (name !== WEB_FETCH_TOOL_NAME || fetchEnabled) && (name !== WEB_SEARCH_TOOL_NAME || searchEnabled))
    if (fetchEnabled && !next.includes(WEB_FETCH_TOOL_NAME) && registeredNames.has(WEB_FETCH_TOOL_NAME)) {
      next.push(WEB_FETCH_TOOL_NAME)
    }
    if (searchEnabled && !next.includes(WEB_SEARCH_TOOL_NAME) && registeredNames.has(WEB_SEARCH_TOOL_NAME)) {
      next.push(WEB_SEARCH_TOOL_NAME)
    }
    if (next.length !== active.length || next.some((name, idx) => name !== active[idx])) {
      target.setActiveToolsByName(next)
    }
  }

  /**
   * 按本轮是否为受信桌面来源动态切换 bash 声明（是否含 run_in_background）和 shell_* 可见性。
   * 仅在启用 M1 受控试用开关时生效；非桌面回合（HTTP/WS/Guest）绝对看不到后台参数和 shell_* 工具声明。
   */
  syncShellTools(sessionId: string, desktopOrigin: boolean, pi?: AgentSession): void {
    const support = this.context.shellToolSupport
    if (support === undefined) return
    const session = this.context.sessions.get(sessionId)
    const ext = this.extensionApis.get(sessionId)
    if (session === undefined || ext === undefined) return
    const cwd = support.cwdOf(session)
    if (this.shellDesktopMode.get(sessionId) !== desktopOrigin) {
      ext.registerTool(createCogentBashTool(cwd, desktopOrigin ? support.bashPort(sessionId) : undefined))
      this.shellDesktopMode.set(sessionId, desktopOrigin)
    }
    if (desktopOrigin && !this.shellToolsRegistered.has(sessionId)) {
      for (const tool of support.tools(sessionId)) ext.registerTool(tool)
      this.shellToolsRegistered.add(sessionId)
    }
    const target = pi ?? session.pi
    if (target === undefined || typeof target.getActiveToolNames !== 'function' || typeof target.getAllTools !== 'function' || typeof target.setActiveToolsByName !== 'function') return
    const active = target.getActiveToolNames()
    if (!desktopOrigin) {
      const next = active.filter((name) => !SHELL_TOOL_SET.has(name))
      if (next.length !== active.length) target.setActiveToolsByName(next)
      return
    }
    const activeSet = new Set(active)
    const registered = new Set(target.getAllTools().map((tool) => tool.name))
    const toEnable = SHELL_TOOLS.filter((name) => registered.has(name) && !activeSet.has(name))
    if (toEnable.length > 0) target.setActiveToolsByName([...active, ...toEnable])
  }

  /**
   * 同步主会话委派工具与当前配置（maxDepth / 可用定义）：
   * 初始关闭时不预注册 schema；运行时开启则补注册并激活；运行时关闭则停用，避免与 <cogent_agents> 脱节。
   * 在 syncPageTools / registerOfficeTools 后也重跑一次，防 pi._refreshToolRegistry 按 allowlist 自动重激活。
   */
  syncDelegationTools(sessionId: string, pi?: AgentSession): void {
    if (this.context.delegationTools === undefined) return
    const session = this.context.sessions.get(sessionId)
    const target = pi ?? session?.pi
    if (target === undefined || typeof target.getActiveToolNames !== 'function' || typeof target.getAllTools !== 'function' || typeof target.setActiveToolsByName !== 'function') return
    const desired = this.context.delegationTools(sessionId)
    if (desired.length === 0) {
      const active = target.getActiveToolNames()
      const next = active.filter((name) => !DELEGATION_TOOL_SET.has(name))
      if (next.length !== active.length) target.setActiveToolsByName(next)
      return
    }
    const known = new Set(target.getAllTools().map((tool) => tool.name))
    const missing = desired.filter((tool) => !known.has(tool.name))
    if (missing.length > 0) {
      const ext = this.extensionApis.get(sessionId)
      if (ext !== undefined) {
        for (const tool of missing) ext.registerTool(toPiTool(tool))
      }
    }
    const active = target.getActiveToolNames()
    const activeSet = new Set(active)
    const registered = new Set(target.getAllTools().map((tool) => tool.name))
    const toEnable = desired.map((tool) => tool.name).filter((name) => registered.has(name) && !activeSet.has(name))
    if (toEnable.length > 0) target.setActiveToolsByName([...active, ...toEnable])
  }


  noteSkillLoaded(sessionId: string, skill: Pick<LoadedSkillResult, 'name' | 'pluginId'> & Partial<LoadedSkillResult>): void {
    if (!SessionExtensionBridge.OFFICE_PRODUCTION_SKILLS.has(skill.name)) return
    const set = this.officeSkillsLoaded.get(sessionId) ?? new Set<string>()
    set.add(skill.pluginId === undefined ? skill.name : `${skill.pluginId}:${skill.name}`)
    this.officeSkillsLoaded.set(sessionId, set)
    this.registerOfficeTools(sessionId)
    this.officeGuards.get(sessionId)?.record(skill)
  }


  /** 用户显式选择的生产技能在首个模型请求前实读并激活；随后 skill 卡沿用现有展示链。 */
  activateExplicitOfficeSkills(session: Session, refs: readonly string[]): void {
    const roots = this.context.workspaceRoots(session)
    const snapshot = this.context.skillStore.snapshotMany(roots)
    for (const ref of refs) {
      const skill = this.context.skillStore.findSkillByRef(snapshot, ref)
      if (skill === undefined || !SessionExtensionBridge.OFFICE_PRODUCTION_SKILLS.has(skill.name)) continue
      const loaded = this.context.skillStore.loadForExecution(ref, { cwdOrRoots: roots, projectDir: roots[0], sessionId: session.summary.id, requireModelInvocable: false })
      this.noteSkillLoaded(session.summary.id, loaded)
      session.inspector?.skillLoaded({ name: loaded.name, trigger: 'explicit', origin: loaded.origin, ...(loaded.pluginId !== undefined && { pluginId: loaded.pluginId }) })
    }
  }
}
