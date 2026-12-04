/** SessionExtensionBridge拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { JsonValue } from '@earendil-works/pi-ai'
import type {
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
import { SkillStore } from '../skills/store'
import { OFFICE_TOOL_NAMES } from '../tool-meta'
import { Session } from './state'
interface SessionExtensionBridgeContext {
  readonly apps: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge } | undefined
  readonly modelSupportsImage: (sessionId: string) => boolean
  readonly sessions: Map<string, Session>
  readonly workspaceRoots: (session: Session) => string[]
  readonly skillStore: SkillStore
  readonly ensureInspector: (session: Session) => SessionInspector
}
export class SessionExtensionBridge {
  constructor(private readonly context: SessionExtensionBridgeContext) { }

  /** 会话 → pi ExtensionAPI（内联扩展装配时捕获；registerTool 只能在扩展活动期调用） */
  readonly extensionApis = new Map<string, ExtensionAPI>()

  /** 会话 → 本进程内已加载的办公生产技能名（重启恢复的会话未重新加载前保持未注册） */
  readonly officeSkillsLoaded = new Map<string, Set<string>>()

  /** 会话 → 已注册的办公工具（幂等键） */
  readonly officeToolsRegistered = new Set<string>()

  /** 会话 → 已注册的 app__* 页面工具限定名 */
  readonly pageToolsRegistered = new Map<string, Set<string>>()


  // ———— MCP Apps 页面工具 / 办公生产工具（插件座 §5.4 / §6.2）————

  /** 匹配的办公生产技能名（任一来源；viewer 类技能不授予生产工具） */
  static readonly OFFICE_PRODUCTION_SKILLS = new Set(['pdf', 'pptx', 'xlsx', 'docx'])


  attachExtensionApi(sessionId: string, pi: ExtensionAPI): void {
    this.extensionApis.set(sessionId, pi)
    // 会话重建（换根 / 恢复）后把已登记的页面工具与已加载的办公技能重新注册到新 pi 实例
    const tools = this.context.apps?.mcpApps.pageToolsOf(sessionId) ?? []
    if (tools.length > 0) this.syncPageTools(sessionId)
    if ((this.officeSkillsLoaded.get(sessionId)?.size ?? 0) > 0) this.registerOfficeTools(sessionId)
  }


  releaseExtensionApi(sessionId: string): void {
    this.extensionApis.delete(sessionId)
    this.officeToolsRegistered.delete(sessionId)
    this.pageToolsRegistered.delete(sessionId)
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


  /** 办公生产技能加载后幂等注册三工具（pi refreshTools 因 allowlist 已放行立即激活） */
  registerOfficeTools(sessionId: string): void {
    const pi = this.extensionApis.get(sessionId)
    if (pi === undefined || this.context.apps === undefined || this.officeToolsRegistered.has(sessionId)) return
    const session = this.context.sessions.get(sessionId)
    if (session === undefined) return
    for (const tool of createOfficeTools({
      sessionId,
      roots: () => this.context.workspaceRoots(session),
      cwd: () => session.workspace?.cwd ?? session.summary.cwd ?? homedir(),
      owner: this.context.apps.office,
      leaseBridge: this.context.apps.leaseBridge,
      modelSupportsImage: () => this.context.modelSupportsImage(sessionId),
      officeSkillsActive: () => {
        const snapshot = this.context.skillStore.snapshotMany(this.context.workspaceRoots(session))
        return [...(this.officeSkillsLoaded.get(sessionId) ?? [])].some(ref => this.context.skillStore.findSkillByRef(snapshot, ref) !== undefined)
      },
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
  }


  noteSkillLoaded(sessionId: string, skill: { name: string; pluginId?: string }): void {
    if (!SessionExtensionBridge.OFFICE_PRODUCTION_SKILLS.has(skill.name)) return
    const set = this.officeSkillsLoaded.get(sessionId) ?? new Set<string>()
    set.add(skill.pluginId === undefined ? skill.name : `${skill.pluginId}:${skill.name}`)
    this.officeSkillsLoaded.set(sessionId, set)
    this.registerOfficeTools(sessionId)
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
