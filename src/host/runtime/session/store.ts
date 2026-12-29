/** SessionStore拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectSummary, SessionCreateParams, SessionSummary } from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import type { KernelNotifier } from '../../kernel/contract'
import { shutdownPiSession } from '../../kernel/pi-lifecycle'
import { findPiTranscriptFile, PI_AGENT_DIR_NAME, piSessionDir } from '../../kernel/transcript'
import type { InspectStore, StorageDriver } from '../../storage'
import type { ApprovalRegistry } from '../approvals'
import { SessionArtifactRetention } from '../artifact-retention'
import { AttachmentConfig } from '../attachments/config'
import { DirectoryGrants } from '../attachments/directory-grants'
import { AttachmentService } from '../attachments/service'
import { BusinessConfig } from '../business-config'
import { WorkspaceChangesService } from '../changes/service'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import type { HtmlRenderService } from '../html-render/service'
import type { McpAppsOwner } from '../mcp/apps-owner'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import { OutputsService } from '../outputs/service'
import type { OfficeCandidates } from '../office/candidates/service'
import type { DraftWorkspaceService } from '../workspace/draft-workspace'
import { assertDraftId } from '../workspace/draft-workspace'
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
  /** 会话删除时清理该会话的凭据句柄与已交付临时文件 */
  readonly releaseSecrets: (sessionId: string) => void
  /** 会话删除后清掉它的文件来源缓存（父会话自己那条，连同它名下子会话改动回合的那几条） */
  /** 会话删除后通知子会话座封闭并等待运行中子会话释放后再做磁盘清理 */
  readonly onParentDeleted?: (sessionId: string) => Promise<void>
  readonly forgetFileSources: (sessionId: string) => void
  readonly approvals: ApprovalRegistry
  readonly apps: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge } | undefined
  readonly releaseExtensionApi: (sessionId: string) => void
  readonly officeSkillsLoaded: Map<string, Set<string>>
  readonly compacting: Map<string, { operationId: string; stopRequested: boolean }>
  readonly hostRoot: string
  readonly inspectStore: InspectStore
  readonly directoryGrants: DirectoryGrants
  readonly attachments: AttachmentService
  readonly outputs: OutputsService
  readonly officeCandidates?: OfficeCandidates
  /** 对话内 HTML 可视化 owner：删会话先封闭这棵树的新工作，再清理受管字节 */
  readonly htmlRenders?: HtmlRenderService
  readonly changes: WorkspaceChangesService
  readonly storage: StorageDriver
  /** 受管默认会话工作目录（无项目、无显式 cwd 的新会话的 cwd 与唯一根） */
  readonly drafts: DraftWorkspaceService
  readonly rememberFileRoots: (roots: string[]) => void
  readonly validateSelection: (selection: NonNullable<SessionCreateParams['selection']>) => void
}
export class SessionStore {
  constructor(private readonly context: SessionStoreContext) { }

  sessions = new Map<string, Session>()

  deletionTasks = new Map<string, Promise<void>>()


  // ———— 会话 CRUD ————

  create(params: SessionCreateParams = {}): SessionSummary {
    if (params.draftId !== undefined) {
      assertDraftId(params.draftId)
      // 创建回执独立于目录：重复请求先返回原会话，后来的 cwd / 项目变化不重新解释首发事实。
      // cwd 匹配兼容此功能早期只存受管目录标记的文档，接管真源始终是会话文档。
      const cwd = this.context.drafts.pathFor(params.draftId)
      const claimed = [...this.sessions.values()].find((session) => session.creationDraftId === params.draftId ||
        (session.creationDraftId === undefined && session.summary.managedWorkspace === true && session.summary.cwd === cwd))
      if (claimed !== undefined) return { ...claimed.summary }
    }
    if (params.projectId !== undefined) this.context.assertProjectAvailable(params.projectId)
    if (params.selection !== undefined) this.context.validateSelection(params.selection)
    if (params.cwd !== undefined) this.context.rememberFileRoots([params.cwd])
    // 仅首次创建解释工作目录优先级：显式 cwd / 项目多根 ＞ 受管默认目录。
    const managed = params.cwd === undefined && params.projectId === undefined
    const workspace = managed ? this.context.drafts.prepare(params.draftId ?? crypto.randomUUID()) : undefined
    const now = Date.now()
    // 模式缺省解析（F6）：直驱协议/其他宿主不带 permissionMode 时按项目默认
    // 兜底（renderer 走自己的同规则链，显式值优先两不冲突）。项目也没设 →
    // 不带字段 = ask（协议缺省语义，旧宿主不破）。受管目录不按路径落进某个项目
    // （数据根被用户加成项目根时不让草稿继承它的默认档位）。
    const defaultMode =
      params.permissionMode !== undefined
        ? params.permissionMode
        : (managed ? undefined : this.context.projectByIdOrCwd(params.cwd, params.projectId)?.defaultPermissionMode) ?? this.context.businessConfig.defaults.defaultPermissionMode
    // UUID 而非自增序号：自增在持久化后重启必然撞号（旧盘 s-1 vs 新会话 s-1）
    const summary: SessionSummary = {
      id: crypto.randomUUID(),
      title: params.title?.trim() || '新会话',
      ...(params.title?.trim() && { titleManual: true }),
      createdAt: now,
      updatedAt: now,
      ...(workspace !== undefined
        ? { cwd: workspace.cwd, managedWorkspace: true }
        : params.cwd !== undefined && { cwd: params.cwd }),
      ...(params.projectId !== undefined && { projectId: params.projectId }),
      permissionMode: defaultMode,
      ...(params.selection !== undefined && { selection: { model: { ...params.selection.model }, thinkingLevel: params.selection.thinkingLevel }, selectionRevision: 1 }),
      ...(params.planEnabled === true && { planEnabled: true })
    }
    const session: Session = { summary, todos: [], ...(params.draftId !== undefined && { creationDraftId: params.draftId }), ...(summary.titleManual !== true && { autoTitle: 'ready' }) }
    session.piCwd = this.context.transcriptCwd(session)
    // 显式创建只有摘要保存后才可被其他调用看见，磁盘失败由 RPC 边界返回。
    try {
      this.writeSession(session)
    } catch (error) {
      // 本次新建的受管目录没能落成会话：撤回空目录与记录，重试重新准备，不留无主目录
      if (workspace !== undefined) this.context.drafts.releaseUnclaimed(workspace)
      throw error
    }
    this.sessions.set(summary.id, session)
    if (workspace !== undefined) this.context.drafts.claim(workspace.draftId, summary.id)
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
    if (archived) void this.context.officeCandidates?.releaseWaiting(sessionId).catch(error => process.stderr.write(`[office] 归档待认领候选回收失败: ${String(error)}\n`))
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
    this.context.releaseSecrets(sessionId)
    this.sessions.delete(sessionId)
    this.context.forgetFileSources(sessionId)
    this.context.approvals.clearMcp(sessionId)
    // MCP Apps：撤销该会话全部活实例（页面工具目录随之失效）与延迟注册的工具记忆
    this.context.releaseExtensionApi(sessionId)
    this.context.apps?.mcpApps.closeSession(sessionId, 'host-shutdown')
    this.context.officeSkillsLoaded.delete(sessionId)
    this.context.streaming.delete(sessionId)
    this.context.compacting.delete(sessionId)
    const subagentsClosing = this.context.onParentDeleted?.(sessionId) ?? Promise.resolve()
    this.trackDeletion(sessionId, Promise.all([closing, subagentsClosing]).then(() => this.cleanupDeleted(sessionId, this.context.transcriptCwd(session))))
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
    if (piFile !== undefined) {
      rmSync(piFile + '.incomplete', { force: true })
      rmSync(piFile, { force: true })
    }
    // 回退诊断备份随会话删除：.rewinds/<sessionId> 只属于该会话，不留在共享的会话目录里。
    rmSync(join(piSessionDir(cwd, join(this.context.hostRoot, PI_AGENT_DIR_NAME)), '.rewinds', sessionId), { recursive: true, force: true })
    this.context.inspectStore.delete(sessionId)
    const attachmentConfig = new AttachmentConfig(this.context.hostRoot, this.context.directoryGrants)
    this.context.attachments.releaseSession(sessionId, id => attachmentConfig.references(id))
    this.context.directoryGrants.releaseSession(sessionId)
    await this.context.officeCandidates?.releaseSession(sessionId)
    await this.context.outputs.releaseSession(sessionId)
    // 在源转录（含子会话转录）移除之后：仍被其他存活会话引用的快照据此保留
    await this.context.htmlRenders?.releaseSession(sessionId)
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
      ...(session.creationDraftId !== undefined && { creationDraftId: session.creationDraftId }),
      // 空清单不落字段（旧文档形状不变；清单事件本身就是"清空"的真相源）
      ...(session.todos.length > 0 && { todos: session.todos }),
      ...(session.plan !== undefined && { plan: session.plan })
    }
    this.context.storage.put(SESSION_COLLECTION, session.summary.id, doc as unknown as Record<string, unknown>)
  }
}
