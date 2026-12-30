/** InteractionBroker拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import { homedir } from 'node:os'
import type {
  PermissionMode,
  SecretRequestedEvent,
  SecretRespondParams,
  SessionSummary,
  SubagentOrigin,
  ToolKind
} from '../../../protocol'
import { isBrowserTool, ProtocolError, RpcErrorCode } from '../../../protocol'
import type { ApprovalDecision, ApprovedEditTarget } from '../../kernel/approval-bridge'
import type { KernelNotifier } from '../../kernel/contract'
import type { ApprovalRegistry } from '../approvals'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import { isAbsolute, relative } from 'node:path'
import { resolveExistingToolFileEntry, resolveToolFilePathForOperation } from '../files/paths'
import { SessionInspector } from '../inspector'
import {
  secretOutcomeNote,
  type AskAnswers,
  type AskQuestion,
  type NormalizedSecretRequest,
  type SecretRequestOutcome
} from '../interact-tools'
import type { McpAppsOwner } from '../mcp/apps-owner'
import type { McpElicitationService } from '../mcp/elicitation'
import { McpRuntimeManager } from '../mcp/runtime'
import type { OfficeRuntimeOwner } from '../office/runtime-owner'
import { SecretRequestError, type SavedSecret, type SecretRequests } from '../secrets/service'
import { SECRET_VALUE_MAX_CHARS } from '../../../shared/secrets'
import type { ProjectRegistry } from '../project'
import type { ChildApprovalSource, ChildChangeTurn } from '../subagents/types'
import { toolMeta } from '../tool-meta'
import { SHELL_STOP_TOOL } from '../shells/tools'
import { approvalRootIdentity, approvalTargetIdentity, matchingWriteRoots } from '../write-boundary'
import { APPROVAL_MESSAGE_MAX_CHARS, Session, WorkspaceSnapshot } from './state'
interface InteractionBrokerContext {
  readonly mcpElicitation: McpElicitationService | undefined
  readonly requireSession: (sessionId: string) => Session
  readonly approvals: ApprovalRegistry
  readonly workspaceRoots: (session: Session) => string[]
  readonly setPermission: (sessionId: string, mode: PermissionMode) => SessionSummary
  readonly notify: KernelNotifier
  readonly projectIdOf: (session: Session) => string | undefined
  readonly projects: ProjectRegistry
  readonly ensureInspector: (session: Session) => SessionInspector
  readonly mcpRuntime: McpRuntimeManager
  readonly captureWorkspace: (session: Session) => WorkspaceSnapshot
  readonly apps: { mcpApps: McpAppsOwner; office: OfficeRuntimeOwner; leaseBridge: FileLeaseBridge } | undefined
  readonly mcpScopeOf: (sessionId: string) => { cwd?: string; projectId?: string } | undefined
  /** changeTurn 给定时写前快照记入该改动回合（子会话的激活回合），否则记入父会话当前回合 */
  readonly prepareToolChanges: (
    session: Session,
    toolName: string,
    kind: ToolKind,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    changeTurn: ChildChangeTurn | undefined,
    resolvedPath?: string
  ) => Promise<{ block: boolean; reason?: string }>
  readonly sessions: Map<string, Session>
  readonly writeSession: (session: Session, deleted?: boolean) => void
  readonly secrets: SecretRequests
  readonly shellCommandSummary?: (sessionId: string, jobId: string) => string | undefined
}

type SecretRequestView = Omit<SecretRequestedEvent, 'sessionId' | 'requestId' | 'source'>
/** 私密凭据卡等待上限：与 T3 Code 的 request_secret 长等待同量级；超时后明确提示不要改用聊天框索要。 */
const SECRET_PENDING_TIMEOUT_MS = 60 * 60 * 1000
export class InteractionBroker {
  constructor(private readonly context: InteractionBrokerContext) { }

  /**
   * 挂起中的审批：approval.request 发出 → 链式 beforeToolCall 的
   * Promise 悬着等 approval.respond。value 存 sessionId（会话删除/退出时按会话
   * 批量收尾 —— 不 resolve 则 pi 的 await 永悬、该 run 永不结束）+ 工具类别
   * （respond 的 always='workspace' 落规则时要知道落哪类）
   * + 工具名（approval.decided 审计条目的主文案，钩子座 4d）。
   */
  pendingApprovals = new Map<
    string,
    {
      sessionId: string
      kind: ToolKind
      toolName: string
      callId: string
      summary: string
      targetPath?: string
      ruleRoots: string[]
      ruleRootIdentities: Array<string | undefined>
      fileTarget?: {
        toolName: string
        input: string
        cwd: string
        candidate: string
        status: 'present' | 'missing' | 'error'
        identity: string | undefined
      }
      withinRoots: boolean
      mcpMeta?: { serverName: string; originalToolName: string; destructive: boolean; openWorld: boolean }
      /** 子会话发起的调用带来源（快照回查时面板仍能显示「来自子智能体」） */
      source?: SubagentOrigin
      resolve: (result: { block: boolean; reason?: string }) => void
    }
  >()

  /**
   * 挂起中的提问（交互座 4c-2，pendingApprovals 同款骨架）：ask_user 的
   * execute 悬着等 question.respond。三路收尾：respond（作答）/
   * signal abort（取消 —— abort 的兜底 resolve，防 Promise 永悬）/
   * settleInteractions（会话删除/退出批量收口）。
   */
  pendingQuestions = new Map<
    string,
    { sessionId: string; questions: AskQuestion[]; source?: SubagentOrigin; resolve: (result: { answers: AskAnswers; cancelled?: boolean }) => void }
  >()

  /**
   * 挂起中的方案审批（交互座 4c-3，同款骨架）：submit_plan 的 execute 悬着等
   * plan.respond。value 带 plan 全文（批准时落 StoredSession.plan 的数据源 ——
   * 工具参数只在挂起点可见，respond 时已拿不到）。收尾三路同 pendingQuestions。
   */
  pendingPlans = new Map<
    string,
    {
      sessionId: string
      plan: string
      resolve: (verdict: { approved: true; switchMode?: string } | { approved: false; message?: string }) => void
    }
  >()

  /**
   * 挂起中的通用凭据请求（docs/计划/通用凭据请求.md）：request_secret 的 execute 悬着等
   * secret.respond。与提问/审批同款三路收尾：保存/拒绝、signal abort、settleInteractions。
   * 明文只在 respondSecret 进入 SecretRequests 的一刻存在，挂起表与事件只持有展示元数据。
   */
  pendingSecrets = new Map<
    string,
    {
      sessionId: string
      clientRequestId?: string
      view: SecretRequestView
      source?: SubagentOrigin
      promise: Promise<SecretRequestOutcome>
      resolve: (result: SecretRequestOutcome) => void
    }
  >()


  interactionSnapshot(sessionId: string) {
    return {
      approvals: [...this.pendingApprovals].filter(([, p]) => p.sessionId === sessionId).map(([requestId, p]) => ({ sessionId, requestId, callId: p.callId, toolName: p.toolName, kind: p.kind, summary: p.summary, ...(p.targetPath !== undefined && { targetPath: p.targetPath }), outsideRoots: !p.withinRoots, ...(p.mcpMeta !== undefined && { mcpMeta: p.mcpMeta }), ...(p.source !== undefined && { source: p.source }) })),
      questions: [...this.pendingQuestions].filter(([, p]) => p.sessionId === sessionId).map(([requestId, p]) => ({ sessionId, requestId, questions: p.questions, ...(p.source !== undefined && { source: p.source }) })),
      plans: [...this.pendingPlans].filter(([, p]) => p.sessionId === sessionId).map(([requestId, p]) => ({ sessionId, requestId, plan: p.plan })),
      secrets: [...this.pendingSecrets].filter(([, p]) => p.sessionId === sessionId).map(([requestId, p]) => ({
        sessionId, requestId, ...p.view, ...(p.source !== undefined && { source: p.source })
      })),
      elicitations: this.context.mcpElicitation?.list(sessionId) ?? []
    }
  }


  // ———— 审批（docs/模块/审批与权限.mdD5）————

  /**
   * 宿主裁决回流：resolve 挂起中的审批 Promise（扩
   * message/always）。唔配对 requestId（已裁决过 / abort 已收尾 / 不存在）→
   * InvalidParams —— 双击允许钮、裁决与中止竞态都属于此类，显式报错而非静默成功。
   */
  respondApproval(
    requestId: string,
    approved: boolean,
    message?: string,
    always?: 'workspace',
    switchMode?: 'auto' | 'autonomous',
    mcpAlways?: 'tool' | 'server-readonly'
  ): { ok: true; summary?: SessionSummary } {
    const pending = this.pendingApprovals.get(requestId)
    if (pending === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `审批请求不存在或已被裁决: ${requestId}`)
    }
    const session = this.context.requireSession(pending.sessionId)
    if (approved && pending.fileTarget !== undefined) {
      const saved = pending.fileTarget
      const current = saved.toolName === 'edit'
        ? resolveExistingToolFileEntry(saved.input, { cwd: saved.cwd, platform: process.platform })
        : { path: resolveToolFilePathForOperation(saved.toolName, saved.input, { cwd: saved.cwd, platform: process.platform }), status: 'missing' as const, fallback: false }
      const currentIdentity = approvalTargetIdentity(saved.input, saved.cwd, saved.toolName)
      const changed = current.path !== saved.candidate
        || currentIdentity !== saved.identity
        || (saved.toolName === 'edit' && current.status !== saved.status)
      if (changed) {
        // 人批准的是请求时的候选和真实位置；等待期间出现更高优先原拼写、候选消失或换链均不能沿用旧授权。
        throw new ProtocolError(RpcErrorCode.InvalidParams, '审批目标路径已变化，请拒绝本次并重新发起工具调用')
      }
    }
    if (mcpAlways !== undefined) {
      if (!approved || pending.mcpMeta === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '此审批不支持 MCP 会话授权')
      if (mcpAlways === 'server-readonly' && pending.kind !== 'read') throw new ProtocolError(RpcErrorCode.InvalidParams, '仅只读 MCP 工具支持服务器只读授权')
      this.context.approvals.addMcp(session.summary.id, mcpAlways, pending.toolName, pending.mcpMeta.serverName)
    }
    // 持久裁决绑定请求时的边界。拒绝后保留 pending，宿主仍能裁决本次。
    if (always === 'workspace') {
      if (isBrowserTool(pending.toolName)) throw new ProtocolError(RpcErrorCode.InvalidParams, '网页操作不支持工作区长期授权')
      if (pending.mcpMeta !== undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, 'MCP 工具请使用会话级工具授权')
      const roots = this.context.workspaceRoots(session)
      const currentIdentities = roots.map(approvalRootIdentity)
      if (!pending.withinRoots || pending.ruleRoots.length === 0 ||
        roots.length !== pending.ruleRoots.length || pending.ruleRootIdentities.some((root) => root === undefined) ||
        currentIdentities.some((root) => root === undefined || !pending.ruleRootIdentities.includes(root))) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, '当前审批只能裁决本次，无法保存工作区规则')
      }
      // 允许本次 + 落工作区级规则（同 roots 集合幂等，见 ApprovalRegistry.add）
      this.context.approvals.add(pending.ruleRootIdentities.filter((root) => root !== undefined), pending.kind)
    }
    // 「允许，并切换为 X」（F6 定稿，zcode 同款）：本次放行 + 会话切模式 +
    // 记为项目默认（同一项目的新会话沿用）。无项目归属的会话只切当前会话
    let summary: SessionSummary | undefined
    if (switchMode !== undefined) {
      summary = this.context.setPermission(session.summary.id, switchMode)
      // 与 setPermission/setPlanMode 同款北向广播：审批面板切档是引擎侧改档，
      // 不广播则宿主权限钮不联动（session.summaryChanged 的统一语义）
      this.context.notify('session.summaryChanged', { summary })
      const projectId = this.context.projectIdOf(session)
      if (projectId !== undefined) this.context.projects.setDefaultPermissionMode(projectId, switchMode)
    }
    // 拒绝附言（「告诉模型接下来怎么做」）：进 block reason → pi 工具错误结果
    // 给模型。截断上限防打爆工具结果（与截断纪律同源）；加前缀让模型明确
    // 这是拒绝后的用户指示而非工具输出
    const denyReason =
      !approved && message !== undefined && message.trim() !== ''
        ? `用户拒绝了本次操作。用户指示：${message.trim().slice(0, APPROVAL_MESSAGE_MAX_CHARS)}`
        : '用户拒绝了本次操作'
    this.pendingApprovals.delete(requestId)
    pending.resolve(approved ? { block: false } : { block: true, reason: denyReason })
    // 审计对的 decided 半边（钩子座 4d）：与 approval.asked 同 requestId 配对，
    // 三种用户裁决分词（放行也留痕的 zcode 口径）
    this.context.ensureInspector(session).approvalDecided({
      toolName: pending.toolName,
      requestId,
      verdict: approved ? (always === 'workspace' ? 'always-workspace-user' : 'user-allow') : 'user-deny',
      ...(!approved ? { reason: denyReason } : {})
    })
    return { ok: true, ...(summary !== undefined && { summary }) }
  }


  /**
   * 工具调用裁决。child 给定时是子会话的调用上浮（子会话座）：档位与计划开关取子会话自己的生效值
   * ——它是父档位与定义声明里最严的那个，bridge 每次裁决现算（父会话中途收紧即时生效）；
   * approval.request 带 source，写前快照记入该激活的改动回合。onPending 在裁决真正挂到用户面板
   * 时回调一次（只读、auto 与规则命中都自动放行，不调）：bridge 据此起止子会话的等待态。
   */
  decideApproval(
    session: Session,
    toolName: string,
    callId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    child?: ChildApprovalSource,
    onPending?: () => void
  ): Promise<ApprovalDecision> {
    const browser = isBrowserTool(toolName)
    if (toolName.startsWith('browser_') && (!browser || child !== undefined || typeof args.summary !== 'string'))
      return Promise.resolve({ block: true, reason: '网页操作需要当前主会话和有效的桌面许可' })
    const meta = toolMeta(toolName)
    // 未知名字兜底 read：与事件转译同口径（pi 只执行注册过的工具，未知 =
    // 注册表 bug，stderr 已在转译层留诊断，这里按无害的只读放行）
    const mcp = toolName.startsWith('mcp__') ? this.context.mcpRuntime.getToolMeta({ cwd: this.context.captureWorkspace(session).cwd, projectId: this.context.projectIdOf(session) }, toolName) : undefined
    // MCP Apps 页面工具（app__*）：只认活实例登记的元信息，查不到或非运行态直接拒绝（绝不回落只读）；
    // 仅所属服务已受信且显式声明 readOnlyHint && !destructiveHint（如 capture_view）归 read，其余一律 exec
    const page = toolName.startsWith('app__') ? this.context.apps?.mcpApps.getPageToolMeta(session.summary.id, toolName) : undefined
    if (toolName.startsWith('app__') && page === undefined) {
      this.context.ensureInspector(session).approvalDecided({ toolName, verdict: 'denied' })
      return Promise.resolve({ block: true, reason: `页面工具 "${toolName}" 没有运行中的面板实例` })
    }
    const pageTrusted = page !== undefined && this.context.mcpRuntime.getTools(this.context.mcpScopeOf(session.summary.id) ?? {}).some(tool => tool.serverName === page.serverName && tool.effectiveExposure !== 'hidden')
    if (page !== undefined && !pageTrusted) return Promise.resolve({ block: true, reason: '页面所属服务已禁用或信任已撤销' })
    const pageReadOnly = page !== undefined && pageTrusted && page.annotations?.readOnlyHint === true && page.annotations.destructiveHint !== true
    const mcpReadOnly = mcp?.annotations?.readOnlyHint === true && mcp.annotations.destructiveHint !== true
    const kind = toolName.startsWith('mcp__') ? (mcpReadOnly ? 'read' : 'exec') : toolName.startsWith('app__') ? (pageReadOnly ? 'read' : 'exec') : meta?.kind ?? 'read'
    const external = mcp ?? page
    const externalReadOnly = mcp === undefined ? pageReadOnly : mcpReadOnly
    const mcpMeta = external === undefined ? undefined : { serverName: external.serverName, originalToolName: external.originalToolName, destructive: external.annotations?.destructiveHint === true, openWorld: external.annotations?.openWorldHint === true }
    // 审计纪律（钩子座 4d）：read 类不经审批域，零条目；其余每条判定路径
    // 都落 approval.decided（放行也留痕），ask 路径另有 approval.asked 成对
    const audit = this.context.ensureInspector(session)
    if (['read', 'write', 'edit'].includes(toolName) && typeof args.path === 'string') {
      try {
        // 必须先于档位/持久规则放行；不支持的 URI 拼法也不能经单次审批执行。
        resolveToolFilePathForOperation(toolName, args.path, { cwd: this.context.captureWorkspace(session).cwd, platform: process.platform })
      } catch {
        if (kind !== 'read') audit.approvalDecided({ toolName, verdict: 'denied' })
        return Promise.resolve({ block: true, reason: '文件工具路径无法解析，请检查路径或使用小写 file:// URI' })
      }
    }
    const mode = child?.mode ?? session.summary.permissionMode ?? 'ask'
    const planEnabled = child?.planOnly ?? session.summary.planEnabled === true
    const changeTurn = child?.changeTurn
    const isFileWrite = kind === 'write' || kind === 'edit'
    const cwd = this.context.captureWorkspace(session).cwd
    const resolvedEditEntry = toolName === 'edit' && typeof args.path === 'string'
      ? resolveExistingToolFileEntry(args.path, { cwd, platform: process.platform })
      : undefined
    const fileTarget = isFileWrite && typeof args.path === 'string'
      ? {
          toolName,
          input: args.path,
          cwd,
          candidate: resolvedEditEntry?.path ?? resolveToolFilePathForOperation(toolName, args.path, { cwd, platform: process.platform }),
          status: resolvedEditEntry?.status ?? 'missing',
          identity: approvalTargetIdentity(args.path, cwd, toolName)
        }
      : undefined
    const boundEditTarget: ApprovedEditTarget | undefined = toolName === 'edit' && fileTarget !== undefined
      ? { input: fileTarget.input, cwd: fileTarget.cwd, candidate: fileTarget.candidate, status: fileTarget.status, identity: fileTarget.identity }
      : undefined
    const prepare = async (): Promise<ApprovalDecision> => {
      const prepared = await this.context.prepareToolChanges(session, toolName, kind, args, signal, changeTurn, fileTarget?.candidate)
      return prepared.block ? prepared : { ...prepared, ...(boundEditTarget !== undefined && { editTarget: boundEditTarget }) }
    }
    // 页面工具：ask 档下即使只读也询问（支持会话内记忆）；计划模式放行只读、拦截其余
    if (kind === 'read' && (browser || page !== undefined) && (mode !== 'ask' || planEnabled)) {
      audit.approvalDecided({ toolName, verdict: planEnabled ? 'plan' : mode === 'auto' ? 'auto' : 'autonomous' })
      return Promise.resolve({ block: false })
    }
    if (!browser && kind === 'read' && ((mcp === undefined && page === undefined) || mode !== 'ask' || planEnabled)) return Promise.resolve({ block: false })
    // 计划开关短路优先于档位放行（zcode permission/service.ts:148 同序）：
    // 「完全访问 + 计划开着」= 只读 —— 开关语义不受档位影响
    if (planEnabled) {
      audit.approvalDecided({ toolName, verdict: 'plan' })
      return Promise.resolve({ block: true, reason: '计划模式（只读）下写类与执行类工具被禁止' })
    }
    if (external !== undefined && this.context.approvals.allowsMcp(session.summary.id, toolName, external.serverName, externalReadOnly)) {
      if (page !== undefined) audit.approvalDecided({ toolName, verdict: 'always-session' })
      return prepare()
    }
    if (mode === 'auto') {
      audit.approvalDecided({ toolName, verdict: 'auto' })
      return prepare()
    }
    // 写类根内判定（软边界瘦身为"规则适用域"）：越界与否不再决定放拦，
    // 只决定 ask 是否可吃「始终允许」规则 —— 信任记忆的范围 = 根内写
    const roots = this.context.workspaceRoots(session)
    const targetRoots = isFileWrite && typeof args.path === 'string'
      ? matchingWriteRoots(args.path, cwd, roots.length > 0 ? roots : [homedir()], toolName)
      : []
    const withinRoots = !isFileWrite || targetRoots.length > 0
    // 自主模式（已定稿）：文件写信任放行（不限根内 —— 越界也放，F6 定稿），
    // exec 等风险类照旧走询问（落到下方 ask 流程）
    if (mode === 'autonomous' && (kind === 'write' || kind === 'edit')) {
      audit.approvalDecided({ toolName, verdict: 'autonomous' })
      return prepare()
    }
    // 写类只匹配覆盖本次目标的已授权根，新增根不会沿用旧根的规则。
    if (!browser && external === undefined && roots.length > 0 && withinRoots && this.context.approvals.allows(isFileWrite ? targetRoots : roots, kind)) {
      audit.approvalDecided({ toolName, verdict: 'always-workspace' })
      return prepare()
    }
    // 弹审批面板并挂起（无超时 —— 用户不点就一直等，宿主输入框变停止
    // 钮可 abort；signal abort 兜底 resolve）
    // signal 已中止就不再登记：abort 事件不会重放，登记了就只能永远挂着
    if (signal?.aborted) return Promise.resolve({ block: true, reason: '已中止' })
    const requestId = `appr-${crypto.randomUUID()}`
    const sessionId = session.summary.id
    const relTarget = resolvedEditEntry?.fallback === true ? relative(cwd, resolvedEditEntry.path) : ''
    const summaryArgs = resolvedEditEntry?.fallback === true
      ? { ...args, path: relTarget !== '' && !relTarget.startsWith('..') && !isAbsolute(relTarget) ? relTarget : resolvedEditEntry.path }
      : args
    const targetPath = fileTarget?.candidate
    const shellStopSummary = toolName === SHELL_STOP_TOOL && typeof args.job_id === 'string'
      ? (() => {
          const jobId = args.job_id.trim()
          const cmd = this.context.shellCommandSummary?.(sessionId, jobId)
          if (cmd === undefined || cmd === '') return undefined
          const shortCmd = cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd
          return `${SHELL_STOP_TOOL}(${jobId}, ${shortCmd})`
        })()
      : undefined
    const summary = shellStopSummary ?? (browser && typeof args.summary === 'string' ? args.summary : meta !== undefined ? meta.summarize(summaryArgs) : `${toolName}(?)`)
    return new Promise<{ block: boolean; reason?: string }>((resolve) => {
      const finish = (verdict: { block: boolean; reason?: string }): void => { signal?.removeEventListener('abort', onAbort); resolve(verdict) }
      const onAbort = (): void => {
        // 已被 respondApproval 消费则不动（用户裁决与中止竞态，先到先得）
        if (this.pendingApprovals.delete(requestId)) {
          audit.approvalDecided({ toolName, verdict: 'aborted', requestId })
          finish({ block: true, reason: '已中止' })
        }
      }
      // 先登记再发事件：respondApproval 走这张表找 resolver，时序上不存在
      // 「事件未到、respond 先行」的窗口（宿主是收到事件才可能裁决）
      this.pendingApprovals.set(requestId, {
        sessionId, kind, toolName, callId, summary, ...(targetPath !== undefined && { targetPath }), ruleRoots: roots,
        ruleRootIdentities: roots.map(approvalRootIdentity), ...(fileTarget !== undefined && { fileTarget }),
        withinRoots, resolve: finish, ...(mcpMeta !== undefined && { mcpMeta }),
        ...(child !== undefined && { source: child.origin })
      })
      // 真正挂起了才通知（子会话据此起等待态）
      onPending?.()
      audit.approvalAsked({ requestId, toolName, kind, summary, mode, outsideRoots: !withinRoots })
      this.context.notify('approval.request', {
        sessionId,
        requestId,
        callId,
        toolName,
        kind,
        summary,
        ...(targetPath !== undefined && { targetPath }),
        ...(!withinRoots && { outsideRoots: true }),
        ...(mcpMeta !== undefined && { mcpMeta }),
        ...(child !== undefined && { source: child.origin })
      })
      signal?.addEventListener('abort', onAbort)
    }).then((verdict) => verdict.block ? verdict : prepare())
  }


  /** 某会话的全部挂起审批以 block 收尾（删除/退出兜底；abort 走 signal listener） */
  settleApprovals(sessionId: string, reason: string): void {
    this.context.mcpElicitation?.cancelSession(sessionId)
    for (const [requestId, pending] of this.pendingApprovals) {
      if (pending.sessionId !== sessionId) continue
      this.pendingApprovals.delete(requestId)
      // 兜底收尾也落审计（尽力语义：非抛查找 —— 会话已出表时跳过记录，
      // resolve 必须照常发生，审计不许拦兜底收尾）
      const target = this.context.sessions.get(sessionId)
      if (target !== undefined) {
        this.context.ensureInspector(target).approvalDecided({ toolName: pending.toolName, requestId, verdict: 'settled', reason })
      }
      pending.resolve({ block: true, reason })
    }
  }


  // ———— 交互座提问（4c-2，respondApproval 同款骨架） ————

  /**
   * ask_user 的挂起：主会话与子会话走同一道路，execute 悬着等 question.respond。
   * source 给定时是子会话的提问上浮到父会话面板（子会话座），question.asked 与快照都带来源。
   * signal 已中止直接取消——abort 事件不会重放，登记了就只能永远挂着。
   */
  askUser(
    session: Session,
    questions: AskQuestion[],
    signal: AbortSignal | undefined,
    source: SubagentOrigin | undefined
  ): Promise<{ answers: AskAnswers; cancelled?: boolean }> {
    if (signal?.aborted) return Promise.resolve({ answers: [], cancelled: true })
    const sessionId = session.summary.id
    return new Promise<{ answers: AskAnswers; cancelled?: boolean }>((resolve) => {
      const requestId = `ask-${crypto.randomUUID()}`
      const finish = (value: { answers: AskAnswers; cancelled?: boolean }): void => { signal?.removeEventListener('abort', onAbort); resolve(value) }
      const onAbort = (): void => {
        // 已被 respondQuestion 消费则不动（作答与中止竞态，先到先得）
        if (this.pendingQuestions.delete(requestId)) finish({ answers: [], cancelled: true })
      }
      this.pendingQuestions.set(requestId, { sessionId, questions, resolve: finish, ...(source !== undefined && { source }) })
      this.context.notify('question.asked', {
        sessionId,
        requestId,
        questions: questions.map((q) => ({
          question: q.question,
          ...(q.header !== undefined && q.header !== '' && { header: q.header }),
          options: q.options.map((o) => ({ label: o.label, ...(o.description !== undefined && o.description !== '' && { description: o.description }) })),
          ...(q.multiSelect === true && { multiSelect: true })
        })),
        ...(source !== undefined && { source })
      })
      signal?.addEventListener('abort', onAbort)
    })
  }

  /**
   * 宿主作答回流：resolve 挂起中的 ask_user Promise。唔配对 requestId
   *（已答过 / abort 已收尾 / 不存在）→ InvalidParams（双击提交、作答与
   * 中止竞态，显式报错防静默成功）。answers 长度不做强校验：缺项按跳过
   * 处理（formatAskResult 的空串分支），宿主少传不炸。
   */
  respondQuestion(requestId: string, answers: AskAnswers): { ok: true } {
    const pending = this.pendingQuestions.get(requestId)
    if (pending === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `提问请求不存在或已被回答: ${requestId}`)
    }
    this.pendingQuestions.delete(requestId)
    pending.resolve({ answers })
    return { ok: true }
  }


  // ———— 通用凭据请求（docs/计划/通用凭据请求.md）————

  /**
   * request_secret 挂起：emit secret.requested（仅元数据）→ 等用户保存/拒绝/abort/会话收尾。
   * clientRequestId 相同的同会话挂起请求复用同一张卡与同一个 Promise，避免重试弹重复卡。
   */
  requestSecret(
    session: Session,
    params: NormalizedSecretRequest,
    signal: AbortSignal | undefined,
    source: SubagentOrigin | undefined
  ): Promise<SecretRequestOutcome> {
    if (signal?.aborted) return Promise.resolve({ status: 'cancelled', note: secretOutcomeNote('cancelled') })
    const sessionId = session.summary.id
    if (params.clientRequestId !== undefined) {
      for (const pending of this.pendingSecrets.values()) {
        if (pending.sessionId === sessionId && pending.clientRequestId === params.clientRequestId) return pending.promise
      }
    }
    const requestId = `secret-${crypto.randomUUID()}`
    const view: SecretRequestView = {
      label: params.label,
      reason: params.reason,
      delivery: params.delivery,
      ...(params.url !== undefined && { url: params.url }),
      ...(params.placeholder !== undefined && { placeholder: params.placeholder }),
      ...(params.fields !== undefined && { fields: params.fields })
    }
    let resolveOutcome!: (value: SecretRequestOutcome) => void
    const promise = new Promise<SecretRequestOutcome>((resolve) => { resolveOutcome = resolve })
    const finish = (value: SecretRequestOutcome): void => {
      if (!this.pendingSecrets.delete(requestId)) return
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      this.context.notify('secret.resolved', { sessionId, requestId, status: value.status })
      resolveOutcome(value)
    }
    const onAbort = (): void => finish({ status: 'cancelled', note: secretOutcomeNote('cancelled') })
    const timer = setTimeout(() => finish({ status: 'timed_out', note: secretOutcomeNote('timed_out') }), SECRET_PENDING_TIMEOUT_MS)
    timer.unref()
    this.pendingSecrets.set(requestId, {
      sessionId,
      ...(params.clientRequestId !== undefined && { clientRequestId: params.clientRequestId }),
      view,
      ...(source !== undefined && { source }),
      promise,
      resolve: finish
    })
    this.context.notify('secret.requested', {
      sessionId,
      requestId,
      ...view,
      ...(source !== undefined && { source })
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    return promise
  }

  /**
   * 宿主保存/拒绝凭据回流：保存时按字段集合收窄并写入 SecretRequests，再 resolve 工具 Promise。
   * 保存失败保留挂起卡（可重试）且错误文案不含凭据值。
   */
  respondSecret(params: SecretRespondParams): { ok: true } {
    const pending = this.pendingSecrets.get(params.requestId)
    if (pending === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `凭据请求不存在或已处理: ${params.requestId}`)
    }
    const session = this.context.requireSession(pending.sessionId)
    let outcome: SecretRequestOutcome
    if (params.action === 'decline') {
      outcome = { status: 'declined', note: secretOutcomeNote('declined') }
    } else {
      const request = pending.view
      let entries: Array<{ field?: string; value: string }>
      if (request.fields === undefined) {
        if (!('secret' in params)) throw new ProtocolError(RpcErrorCode.InvalidParams, '单值凭据请求需要用 secret 提交')
        if (params.secret.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, '凭据不能为空')
        if (params.secret.length > SECRET_VALUE_MAX_CHARS) throw new ProtocolError(RpcErrorCode.InvalidParams, '凭据长度超出上限')
        entries = [{ value: params.secret }]
      } else {
        if (!('values' in params)) throw new ProtocolError(RpcErrorCode.InvalidParams, '多字段凭据请求需要用 values 提交')
        const values = params.values
        const known = new Set(request.fields.map((field) => field.name))
        if (Object.keys(values).some((name) => !known.has(name))) {
          throw new ProtocolError(RpcErrorCode.InvalidParams, '凭据字段与请求不匹配')
        }
        entries = []
        for (const field of request.fields) {
          const value = values[field.name]
          if (typeof value !== 'string') {
            if (field.optional === true) continue
            throw new ProtocolError(RpcErrorCode.InvalidParams, `缺少必填凭据字段：${field.label}`)
          }
          if (value.length === 0) {
            if (field.optional === true) continue
            throw new ProtocolError(RpcErrorCode.InvalidParams, `缺少必填凭据字段：${field.label}`)
          }
          if (value.length > SECRET_VALUE_MAX_CHARS) throw new ProtocolError(RpcErrorCode.InvalidParams, '凭据长度超出上限')
          entries.push({ field: field.name, value })
        }
        if (entries.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, '请至少填写一项凭据')
      }
      let saved: SavedSecret[]
      try {
        saved = this.context.secrets.save({
          sessionId: pending.sessionId,
          projectId: this.context.projectIdOf(session),
          delivery: request.delivery,
          entries
        })
      } catch (error) {
        if (error instanceof SecretRequestError) {
          throw new ProtocolError(RpcErrorCode.InternalError, '凭据无法安全保存，请重试')
        }
        throw error
      }
      if (request.fields === undefined) {
        const first = saved[0]
        outcome = first.delivery === 'ref'
          ? { status: 'saved', delivery: 'ref', secretRef: first.ref }
          : { status: 'saved', delivery: 'file', file: first.file }
      } else if (request.delivery === 'ref') {
        const refs: Record<string, string> = {}
        for (const item of saved) if (item.delivery === 'ref' && item.field !== undefined) refs[item.field] = item.ref
        outcome = { status: 'saved', delivery: 'ref', refs }
      } else {
        const files: Record<string, string> = {}
        for (const item of saved) if (item.delivery === 'file' && item.field !== undefined) files[item.field] = item.file
        outcome = { status: 'saved', delivery: 'file', files }
      }
    }
    pending.resolve(outcome)
    return { ok: true }
  }

  /** 某会话的全部挂起提问以取消收尾（删除/退出兜底；abort 走桥内 signal listener） */
  settleInteractions(sessionId: string): void {
    for (const [requestId, pending] of this.pendingQuestions) {
      if (pending.sessionId !== sessionId) continue
      this.pendingQuestions.delete(requestId)
      pending.resolve({ answers: [], cancelled: true })
    }
    // 挂起中的方案审批同批收口（拒绝语义：会话都没了，批准无从谈起）
    for (const [requestId, pending] of this.pendingPlans) {
      if (pending.sessionId !== sessionId) continue
      this.pendingPlans.delete(requestId)
      pending.resolve({ approved: false })
    }
    // 挂起中的凭据请求同批收口（取消：回合/会话结束后返回值也无处可用）
    for (const pending of [...this.pendingSecrets.values()]) {
      if (pending.sessionId !== sessionId) continue
      pending.resolve({ status: 'cancelled', note: secretOutcomeNote('cancelled') })
    }
  }


  /**
   * 方案裁决回流（交互座 4c-3）：批准 → 关计划开关（permissionMode 不动，
   * 原档自动恢复）+ StoredSession.plan 落账（cogent_plan 段源，新批准覆盖
   * 旧值）+ 放行工具；拒绝 → 开关保持开（修订重提的语义前提），反馈（可空）
   * 进工具结果。返回批准后的摘要（拒绝时缺省）。
   */
  respondPlan(requestId: string, approved: boolean, message?: string): { ok: true; summary?: SessionSummary } {
    const pending = this.pendingPlans.get(requestId)
    if (pending === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `方案请求不存在或已被裁决: ${requestId}`)
    }
    let summary: SessionSummary | undefined
    if (approved) {
      const session = this.context.requireSession(pending.sessionId)
      const candidate = { ...session.summary }
      delete candidate.planEnabled
      const plan = { plan: pending.plan, approvedAt: Date.now() }
      this.context.writeSession({ ...session, summary: candidate, plan })
      session.summary = candidate
      session.plan = plan
      summary = { ...session.summary }
      this.context.notify('session.summaryChanged', { summary })
    }
    this.pendingPlans.delete(requestId)
    const trimmed = message?.trim()
    pending.resolve(
      approved
        ? { approved: true }
        : { approved: false, ...(trimmed !== undefined && trimmed !== '' && { message: trimmed }) }
    )
    return { ok: true, ...(summary !== undefined && { summary }) }
  }
}
