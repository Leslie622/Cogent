/** 网络页面的会话能力：归属只由 Host 创建成功后登记；方法、查询与事件共享同一判定。 */
import type { ProtocolEvents, RpcEvent, RpcRequest, RpcResponse, SearchPage, SessionSummary } from '../../protocol'
import type { AuthorizationPrincipal } from './auth'
import { externalMcpAllows } from '../../protocol'

type EventAccess = 'session' | 'summary' | 'global' | 'desktop'
/** 未登记事件默认不出网络；桌面资源和宿主凭据事件不能因 scope 较高而外泄。 */
export const EVENT_ACCESS: Readonly<Partial<Record<string, EventAccess>>> = {
  'browser.control.request': 'desktop',
  'browser.control.cancel': 'desktop',
  'workspace.status.request': 'desktop',
  'workspace.status.cancel': 'desktop',
  'workspace.status.closed': 'desktop',
  'office.print.request': 'desktop',
  'office.print.cancel': 'desktop',
  'html.preview.request': 'desktop',
  'html.preview.cancel': 'desktop',
  'html.measure.request': 'desktop',
  'html.measure.cancel': 'desktop',
  'project.changed': 'global',
  'session.defaultsChanged': 'global',
  'providers.custom.changed': 'global',
  'fileViews.directoryChanged': 'desktop',
  'files.invalidated': 'desktop',
  'message.source': 'session',
  'message.referencePicturesOmitted': 'desktop',
  'outputs.updated': 'desktop',
  'outputs.error': 'desktop',
  'changes.updated': 'desktop',
  'changes.error': 'desktop',
  'shell.updated': 'desktop',
  'run.started': 'session',
  'run.completed': 'session',
  'run.failed': 'session',
  'context.updated': 'session',
  'session.selectionApplied': 'session',
  'session.rewound': 'session',
  'message.delta': 'session',
  'tool.started': 'session',
  'tool.completed': 'session',
  'tool.progress': 'session',
  'approval.request': 'session',
  'todos.updated': 'session',
  // 子会话快照、实时镜像与过程直播：归属随父会话（与 session.subagents 方法的只读档一致）
  'subagents.updated': 'session',
  'subagents.activity': 'session',
  'subagents.stream': 'session',
  'subagents.originUpdated': 'session',
  'question.asked': 'session',
  'plan.requested': 'session',
  // 凭据卡片元数据与值都不出桌面壳；网络连接无法读取、也无法响应
  'secret.requested': 'desktop',
  'secret.resolved': 'desktop',
  'session.summaryChanged': 'summary',
  'inspect.event': 'session',
  'compaction.started': 'session',
  'compaction.completed': 'session',
  'compaction.pruned': 'session',
  'session.retry.changed': 'session',
  'mcp.statusChanged': 'global',
  'mcp.elicitation.request': 'session',
  'mcp.elicitation.resolved': 'session',
  'mcp.oauth.openUrl': 'desktop',
  'mcp.oauth.loginChanged': 'desktop',
  'mcp.oauth.persistState': 'desktop',
  'plugins.changed': 'global',
  'mcpApps.pageTool.cancel': 'desktop',
  'mcpApps.pageTool.call': 'desktop',
  'mcpApps.toolResult': 'desktop',
  'mcpApps.closed': 'desktop'
} satisfies Record<keyof ProtocolEvents, EventAccess>

const SESSION_METHODS = new Set(['session.messages', 'agent.submit', 'agent.abort', 'session.continue'])
const ROOT_METHODS = new Set(['initialize', 'models.list', 'session.list', 'session.listArchived', 'session.search'])
/** Guest 只提交对话本身；资源/技能/命令/目录/附件都是宿主管理能力，不能借 agent.submit 间接读取。 */
const GUEST_SUBMIT_FIELDS = ['sessionId', 'text', 'model', 'provider', 'thinkingLevel'] as const
/** 只读 token 不应收到人工裁决类事件：它们要求调用方作出授权决定。 */
const DECISION_EVENTS = new Set(['approval.request', 'question.asked', 'plan.requested', 'mcp.elicitation.request', 'secret.requested'])

export class GuestSessionAccess {
  private readonly owners = new Map<string, string>()
  constructor(private readonly readSession: (sessionId: string) => SessionSummary | undefined = () => undefined) {}

  owns(principal: AuthorizationPrincipal, sessionId: string): boolean {
    return principal.guest === undefined || this.owners.get(sessionId) === principal.guest.subjectId
  }

  sessionIds(principal: AuthorizationPrincipal): string[] | undefined {
    const guest = principal.guest
    if (guest === undefined) return undefined
    return [...this.owners].filter(([, subjectId]) => subjectId === guest.subjectId).map(([sessionId]) => sessionId)
  }

  /** 返回收窄后的帧；禁止页面把已有会话、默认权限或项目路径当成自己的能力。 */
  prepare(principal: AuthorizationPrincipal, request: RpcRequest): RpcRequest | string {
    if (principal.delegation !== undefined) {
      if (!externalMcpAllows(request.method, principal.delegation.allowWrites)) return '此方法不属于对外MCP工具委托'
      // 审批回复里的 switchMode/mcpAlways 都是宿主人工裁决才有的提权动作，委托工具没有这项授权。
      const approval = request.method === 'approval.respond' ? request.params as { switchMode?: unknown; mcpAlways?: unknown } | undefined : undefined
      if (approval?.switchMode !== undefined) return '对外 MCP 不能通过审批回复切换权限模式'
      if (approval?.mcpAlways !== undefined) return '对外 MCP 不能通过审批回复授予长期 MCP 权限'
      return request
    }
    if (principal.guest === undefined) return request
    const params = request.params
    if (params === null || (params !== undefined && (typeof params !== 'object' || Array.isArray(params)))) return 'Guest 请求参数必须为对象'
    const record = (params ?? {}) as Record<string, unknown>
    if (request.method === 'session.create') {
      // draftId 同样拒绝：它可能指向宿主用户已准备的草稿目录，幂等回执会把别人的会话交到 Guest 手上
      if ((record.permissionMode !== undefined && record.permissionMode !== 'ask') || record.cwd !== undefined || record.projectId !== undefined || record.draftId !== undefined) return 'Guest 只能新建 ask 会话，不能指定项目或提升权限'
      return { ...request, params: { ...record, permissionMode: 'ask' } }
    }
    if (ROOT_METHODS.has(request.method)) {
      if (request.method === 'session.search' && record.sessionId !== undefined && (typeof record.sessionId !== 'string' || !this.owns(principal, record.sessionId))) return '会话不属于此 Guest'
      return request
    }
    if (!SESSION_METHODS.has(request.method)) return '此方法不属于 Guest 许可能力'
    if (typeof record.sessionId !== 'string' || !this.owns(principal, record.sessionId)) return '会话不属于此 Guest'
    if (request.method === 'agent.submit' || request.method === 'session.continue') {
      const session = this.readSession(record.sessionId)
      if (session === undefined || session.permissionMode !== 'ask') return 'Guest 不能驱动已提升权限的会话'
    }
    if (request.method === 'agent.submit') {
      const allowed: Record<string, unknown> = {}
      for (const field of GUEST_SUBMIT_FIELDS) if (record[field] !== undefined) allowed[field] = record[field]
      return { ...request, params: allowed }
    }
    return request
  }

  filterResponse(principal: AuthorizationPrincipal, request: RpcRequest, response: RpcResponse): RpcResponse {
    if (principal.guest === undefined || response.error !== undefined) return response
    if (request.method === 'session.create') {
      const created = response.result as SessionSummary
      this.owners.set(created.id, principal.guest.subjectId)
    } else if (request.method === 'session.list' || request.method === 'session.listArchived') {
      return { ...response, result: (response.result as SessionSummary[]).filter((session) => this.owns(principal, session.id)) }
    } else if (request.method === 'session.search') {
      const page = response.result as SearchPage
      return { ...response, result: { ...page, items: page.items.filter((item) => this.owns(principal, item.session.id)), issues: page.issues.filter((issue) => this.owns(principal, issue.sessionId)) } }
    }
    return response
  }

  allowsEvent(principal: AuthorizationPrincipal, frame: RpcEvent): boolean {
    // 只认自有键，避免 toString/constructor 等原型链方法被当成事件规则。
    if (!Object.hasOwn(EVENT_ACCESS, frame.method)) return false
    const rule = EVENT_ACCESS[frame.method]
    if (rule === 'desktop') return false
    if (principal.delegation !== undefined) return frame.method === 'run.started' || frame.method === 'run.completed' || frame.method === 'run.failed'
    // 只读 token（含 Guest 签发的 readonly）不接收审批/提问/计划/MCP elicitation 裁决事件。
    if (principal.scope === 'readonly' && DECISION_EVENTS.has(frame.method)) return false
    if (principal.guest === undefined) return true
    if (rule === 'global') return false
    const sessionId = rule === 'summary' ? (frame.params as { summary: SessionSummary }).summary.id : (frame.params as { sessionId: string }).sessionId
    return this.owns(principal, sessionId)
  }
}
