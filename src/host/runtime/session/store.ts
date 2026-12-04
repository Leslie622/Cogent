/** SessionStore拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { rmSync } from 'node:fs'
import type {
  PermissionMode,
  ProjectSummary,
  SessionSummary
} from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import type { KernelNotifier } from '../../kernel/contract'
import { shutdownPiSession } from '../../kernel/pi-lifecycle'
import { findPiTranscriptFile, type AttachmentMessage } from '../../kernel/transcript'
import type { InspectStore, StorageDriver } from '../../storage'
import type { ApprovalRegistry } from '../approvals'
import { SessionArtifactRetention } from '../artifact-retention'
import { AttachmentConfig } from '../attachments/config'
import { DirectoryGrants } from '../attachments/directory-grants'
import { AttachmentService } from '../attachments/service'
import { BusinessConfig } from '../business-config'
import { WorkspaceChangesService } from '../changes/service'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import { type FileSource } from '../files/sources'
import type { McpAppsOwner } from '../mcp/apps-owner'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import { OutputsService } from '../outputs/service'
import { Session, StreamingState } from './state'
import { SESSION_COLLECTION, SESSION_FILE_VERSION, type StoredSession } from './storage'
interface SessionStoreContext {
  readonly assertProjectAvailable: (projectId: string) => void
  readonly projectByIdOrCwd: (cwd: string | undefined, projectId: string | undefined) => ProjectSummary | undefined
  readonly businessConfig: BusinessConfig
  readonly transcriptCwd: (session: Session) => string
  readonly cancelTitle: (sessionId: string, reason: string) => void
  readonly notify: KernelNotifier
  readonly artifacts: SessionArtifactRetention
  readonly streaming: Map<string, StreamingState>
  readonly settleApprovals: (sessionId: string, reason: string) => void
  readonly settleInteractions: (sessionId: string) => void
  readonly fileSourceHistories: Map<string, { revision: string; legacy?: AgentMessage[]; messages: AttachmentMessage[]; sources: Map<string, FileSource> }>
  readonly approvals: ApprovalRegistry
  readonly apps: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge } | undefined
  readonly releaseExtensionApi: (sessionId: string) => void
  readonly officeSkillsLoaded: Map<string, Set<string>>
  readonly compacting: Map<string, { stopRequested: boolean }>
  readonly hostRoot: string
  readonly inspectStore: InspectStore
  readonly directoryGrants: DirectoryGrants
  readonly attachments: AttachmentService
  readonly outputs: OutputsService
  readonly changes: WorkspaceChangesService
  readonly storage: StorageDriver
}
export class SessionStore {
  constructor(private readonly context: SessionStoreContext) { }

  sessions = new Map<string, Session>()

  deletionTasks = new Map<string, Promise<void>>()


  // ———— 会话 CRUD ————

  create(
    params: {
      title?: string
      cwd?: string
      projectId?: string
      permissionMode?: PermissionMode
      planEnabled?: boolean
    } = {}
  ): SessionSummary {
    if (params.projectId !== undefined) this.context.assertProjectAvailable(params.projectId)
    const now = Date.now()
    // 模式缺省解析（F6）：直驱协议/其他宿主不带 permissionMode 时按项目默认
    // 兜底（renderer 走自己的同规则链，显式值优先两不冲突）。项目也没设 →
    // 不带字段 = ask（协议缺省语义，旧宿主不破）
    const defaultMode =
      params.permissionMode !== undefined
        ? params.permissionMode
        : this.context.projectByIdOrCwd(params.cwd, params.projectId)?.defaultPermissionMode ?? this.context.businessConfig.defaults.defaultPermissionMode
    // UUID 而非自增序号：自增在持久化后重启必然撞号（旧盘 s-1 vs 新会话 s-1）
    const summary: SessionSummary = {
      id: crypto.randomUUID(),
      title: params.title?.trim() || '新会话',
      ...(params.title?.trim() && { titleManual: true }),
      createdAt: now,
      updatedAt: now,
      ...(params.cwd !== undefined && { cwd: params.cwd }),
      ...(params.projectId !== undefined && { projectId: params.projectId }),
      permissionMode: defaultMode,
      ...(params.planEnabled === true && { planEnabled: true })
    }
    const session: Session = { summary, todos: [], ...(summary.titleManual !== true && { autoTitle: 'ready' }) }
    session.piCwd = this.context.transcriptCwd(session)
    // 显式创建只有摘要保存后才可被其他调用看见，磁盘失败由 RPC 边界返回。
    this.writeSession(session)
    this.sessions.set(summary.id, session)
    return summary
  }


  /**
   * 会话列表（session.list 响应）。默认滤掉已归档（archivedAt 有值）—— 归档是
   * 回收站语义，主列表 = 活跃会话；归档视图走 listArchived（设置页）。
   */
  list(): SessionSummary[] {
    return Array.from(this.sessions.values(), (s) => s.summary).filter((s) => s.archivedAt === undefined)
  }


  /** 网络资源授权读取当前会话状态；不装配 pi，不以调用方给出的档位判权限。 */
  getSummary(sessionId: string): SessionSummary | undefined {
    return this.sessions.get(sessionId)?.summary
  }


  /** 已归档会话（设置页「归档」数据源），按归档时间倒序（新归档在上） */
  listArchived(): SessionSummary[] {
    return Array.from(this.sessions.values(), (s) => s.summary)
      .filter((s) => s.archivedAt !== undefined)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
  }


  /** 重命名不改变最近活动顺序，也不装配 pi；先落盘再发布，保存失败不能假报成功。 */
  rename(sessionId: string, title: string): SessionSummary {
    const session = this.requireSession(sessionId)
    const summary = { ...session.summary, title, titleManual: true }
    this.writeSession({ ...session, summary, autoTitle: 'attempted' })
    this.context.cancelTitle(sessionId, '用户手动重命名')
    session.summary = summary
    session.autoTitle = 'attempted'
    this.context.notify('session.summaryChanged', { summary: { ...summary } })
    return { ...summary }
  }


  setPinned(sessionId: string, pinned: boolean): SessionSummary {
    const session = this.requireSession(sessionId)
    const summary = { ...session.summary }
    // 存时间不存布尔：置顶分区按 pinnedAt 倒序，新置顶在上；取消 = 字段移除
    if (pinned) summary.pinnedAt = Date.now()
    else delete summary.pinnedAt
    this.writeSession({ ...session, summary })
    session.summary = summary
    return { ...summary }
  }


  /** 归档/恢复（回收站语义：archived=false = 恢复回活跃列表）。归档不中止进行中
      回复 —— 转录由 pi 照常落盘，只是会话从主列表消失（agent_settled 不受影响） */
  archive(sessionId: string, archived: boolean): SessionSummary {
    const session = this.requireSession(sessionId)
    const summary = { ...session.summary }
    if (archived) summary.archivedAt = Date.now()
    else delete summary.archivedAt
    this.writeSession({ ...session, summary })
    session.summary = summary
    return { ...summary }
  }


  delete(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    this.context.artifacts.invalidate()
    // 删除标记先提交；后续文件清理失败或进程崩溃，都不会在重启时复活。
    this.writeSession(session, true)
    this.context.cancelTitle(sessionId, '会话已删除')
    this.context.streaming.get(sessionId)?.attachmentPreparation?.abort()
    // pi 内核整拆（abort 全部运行中工作 + 拆钩，agent-session dispose 语义）
    const closing = session.pi ? shutdownPiSession(session.pi) : session.piBuilding?.then(pi => shutdownPiSession(pi)) ?? Promise.resolve()
    // 挂起审批/提问先收尾再拆会话：resolve 让挂起中的 await 落地、
    // run 正常走完收尾路径（事件转译要能找到会话，先 settle 后删）
    this.context.settleApprovals(sessionId, '会话已删除')
    this.context.settleInteractions(sessionId)
    this.sessions.delete(sessionId)
    this.context.fileSourceHistories.delete(sessionId)
    this.context.approvals.clearMcp(sessionId)
    // MCP Apps：撤销该会话全部活实例（页面工具目录随之失效）与延迟注册的工具记忆
    this.context.apps?.mcpApps.closeSession(sessionId, 'host-shutdown')
    this.context.releaseExtensionApi(sessionId)
    this.context.officeSkillsLoaded.delete(sessionId)
    this.context.streaming.delete(sessionId)
    this.context.compacting.delete(sessionId)
    this.trackDeletion(sessionId, closing.then(() => this.cleanupDeleted(sessionId, this.context.transcriptCwd(session))))
    return true
  }


  trackDeletion(id: string, work: Promise<void>): void {
    this.deletionTasks.set(id, work)
    void work.then(() => { if (this.deletionTasks.get(id) === work) this.deletionTasks.delete(id) }, error => process.stderr.write(`[host] 删除已提交，清理待重试（${id}）: ${String(error)}\n`))
  }

  async deletionSettled(id: string): Promise<string | undefined> {
    try { await this.deletionTasks.get(id); this.deletionTasks.delete(id); return undefined }
    catch (error) { return error instanceof Error ? error.message : String(error) }
  }


  async cleanupDeleted(sessionId: string, cwd: string): Promise<void> {
    const piFile = findPiTranscriptFile(cwd, this.context.hostRoot, sessionId)
    if (piFile !== undefined) rmSync(piFile, { force: true })
    this.context.inspectStore.delete(sessionId)
    const attachmentConfig = new AttachmentConfig(this.context.hostRoot, this.context.directoryGrants)
    this.context.attachments.releaseSession(sessionId, id => attachmentConfig.references(id))
    this.context.directoryGrants.releaseSession(sessionId)
    await this.context.outputs.releaseSession(sessionId)
    await this.context.changes.releaseSession(sessionId)
    // 标记最后移除；任一清理失败仍有可恢复入口。
    this.context.storage.delete(SESSION_COLLECTION, sessionId)
    await this.context.artifacts.collect()
  }


  // ———— 内部 ————

  requireSession(sessionId: string): Session {
    const session = this.sessions.get(sessionId)
    if (!session) throw new ProtocolError(RpcErrorCode.InternalError, `会话不存在: ${sessionId}`)
    return session
  }


  /**
   * 会话域落盘（summary 变更点调用）：v2 文档只含 summary —— 转录真源在 pi
   * JSONL（pi 自己逐条追加），本层不碰。尽力语义：失败只记诊断不抛 ——
   * 调用点多在受理/收尾路径上，抛出去等于让存储故障炸掉一次成功回合；
   * summary 仍在内存，下次变更点重写补上。准备期中止输入另经pi公开转录API保存，
   * 不混入此会话域文档。
   */
  persist(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    try {
      this.writeSession(session)
    } catch (error) {
      process.stderr.write(`[host] 会话落盘失败（${sessionId}，下次变更重试）: ${(error as Error).message}\n`)
    }
  }


  /** 共用文档形状；显式保存操作直接调用，回合内的尽力落盘由 persist 翻译失败。 */
  writeSession(session: Session, deleted = false): void {
    const doc: StoredSession = {
      ...(deleted && { deleted: true }),
      // 惰性导入前元数据操作不能擦掉 v1 唯一转录；真正导入 pi 后才写 v2。
      version: session.legacyTranscript === undefined ? SESSION_FILE_VERSION : 1,
      ...(session.legacyTranscript !== undefined && { transcript: session.legacyTranscript }),
      summary: session.summary,
      ...(session.autoTitle !== undefined && { autoTitle: session.autoTitle }),
      ...(session.piCwd !== undefined && { piCwd: session.piCwd }),
      // 空清单不落字段（旧文档形状不变；清单事件本身就是"清空"的真相源）
      ...(session.todos.length > 0 && { todos: session.todos }),
      ...(session.plan !== undefined && { plan: session.plan })
    }
    this.context.storage.put(SESSION_COLLECTION, session.summary.id, doc as unknown as Record<string, unknown>)
  }
}
