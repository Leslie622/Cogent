/** Guest 的会话归属只由创建响应登记，方法、列表、搜索与事件采用同一边界。 */
import { expect, it } from 'vitest'
import type { RpcEvent, RpcRequest, SessionSummary } from '../../../src/protocol'
import type { AuthorizationPrincipal } from '../../../src/host/http/auth'
import { GuestSessionAccess } from '../../../src/host/http/guest-access'

const guest = (subjectId: string): AuthorizationPrincipal => ({ scope: 'write', guest: { kind: 'guest', subjectId, generation: 1 } })
const request = (method: string, params: unknown = {}): RpcRequest => ({ jsonrpc: '2.0', id: 1, method, params })
const summary = (id: string, permissionMode: SessionSummary['permissionMode'] = 'ask'): SessionSummary => ({ id, title: id, createdAt: 1, updatedAt: 1, permissionMode })
function register(access: GuestSessionAccess, principal: AuthorizationPrincipal, id: string): void {
  access.filterResponse(principal, request('session.create'), { jsonrpc: '2.0', id: 1, result: summary(id) })
}

it('创建强制 ask，不允许继承全局完全访问、指定项目目录或用已有 ID 认领会话', () => {
  const access = new GuestSessionAccess(), a = guest('a')
  expect(access.prepare(a, request('session.create', { title: 'new' }))).toMatchObject({ params: { title: 'new', permissionMode: 'ask' } })
  for (const params of [{ permissionMode: 'auto' }, { permissionMode: 'autonomous' }, { cwd: '/secret' }, { projectId: 'native' }, null, []]) {
    expect(access.prepare(a, request('session.create', params))).toBeTypeOf('string')
  }
  access.prepare(a, request('session.create', { sessionId: 'native', id: 'native' }))
  access.filterResponse(a, request('session.create'), { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'failed' } })
  expect(access.sessionIds(a)).toEqual([])
  register(access, a, 'new')
  expect(access.sessionIds(a)).toEqual(['new'])
  expect(access.owns(a, 'native')).toBe(false)
})

it('两个 Guest 的消息快照、运行、列表、搜索与索引问题均相互隔离', () => {
  const a = guest('a'), b = guest('b')
  const access = new GuestSessionAccess(id => summary(id))
  register(access, a, 'a1'); register(access, b, 'b1')
  for (const method of ['session.messages', 'agent.submit', 'agent.abort', 'session.continue']) {
    expect(access.prepare(a, request(method, { sessionId: 'a1' }))).toEqual(request(method, { sessionId: 'a1' }))
    for (const sessionId of ['b1', 'native']) expect(access.prepare(a, request(method, { sessionId })), method).toBeTypeOf('string')
  }
  for (const method of ['session.list', 'session.listArchived']) {
    expect(access.filterResponse(a, request(method), { jsonrpc: '2.0', id: 1, result: ['a1', 'b1', 'native'].map(id => summary(id)) }).result).toEqual([summary('a1')])
  }
  expect(access.prepare(a, request('session.search', { query: 'x', sessionId: 'b1' }))).toBeTypeOf('string')
  const filtered = access.filterResponse(a, request('session.search'), { jsonrpc: '2.0', id: 1, result: {
    items: ['a1', 'b1', 'native'].map(id => ({ session: summary(id), hits: [], titleRanges: [], moreHits: false })),
    issues: ['a1', 'b1'].map(sessionId => ({ sessionId, message: 'failed' }))
  } }).result
  expect(filtered).toMatchObject({ items: [{ session: { id: 'a1' } }], issues: [{ sessionId: 'a1' }] })
})

it('Guest 无权修改权限、审批、全局设置或自行签发与撤销能力；提升后的会话不能再驱动', () => {
  const a = guest('a'), state = summary('a1'), access = new GuestSessionAccess(() => state)
  register(access, a, 'a1')
  for (const method of ['session.setPermission', 'session.setPlanMode', 'approval.respond', 'project.create', 'session.delete', 'session.defaults.set', 'capability.issue', 'capability.revoke']) {
    expect(access.prepare(a, request(method, { sessionId: 'a1' })), method).toBeTypeOf('string')
  }
  for (const permissionMode of ['auto', 'autonomous', undefined] as const) {
    state.permissionMode = permissionMode
    for (const method of ['agent.submit', 'session.continue']) expect(access.prepare(a, request(method, { sessionId: 'a1' }))).toBeTypeOf('string')
  }
  expect(new GuestSessionAccess().prepare(a, request('agent.submit', { sessionId: 'unknown' }))).toBeTypeOf('string')
})

it('事件只发送本主体会话，未知事件和桌面资源对全部网络客户关闭', () => {
  const a = guest('a'), access = new GuestSessionAccess()
  register(access, a, 'a1')
  const event = (method: string, params: unknown): RpcEvent => ({ jsonrpc: '2.0', method, params })
  expect(access.allowsEvent(a, event('message.delta', { sessionId: 'a1' }))).toBe(true)
  expect(access.allowsEvent(a, event('session.summaryChanged', { summary: summary('a1') }))).toBe(true)
  for (const frame of [event('message.delta', { sessionId: 'b1' }), event('session.summaryChanged', { summary: summary('b1') }), event('project.changed', {}), event('session.defaultsChanged', {})]) {
    expect(access.allowsEvent(a, frame)).toBe(false)
  }
  for (const principal of [a, { scope: 'admin' }] satisfies AuthorizationPrincipal[]) {
    for (const method of ['outputs.updated', 'files.invalidated', 'mcp.oauth.openUrl', 'mcp.oauth.persistState', 'mcpApps.pageTool.call', 'future.event']) expect(access.allowsEvent(principal, event(method, { sessionId: 'a1' })), method).toBe(false)
  }
})

it('无 Guest 约束的既有网络凭证保持原会话范围', () => {
  const access = new GuestSessionAccess(), principal = { scope: 'write' } as const, frame = request('session.messages', { sessionId: 'native' })
  expect(access.prepare(principal, frame)).toBe(frame)
  expect(access.sessionIds(principal)).toBeUndefined()
  expect(access.allowsEvent(principal, { jsonrpc: '2.0', method: 'session.defaultsChanged', params: { permissionMode: 'ask' } })).toBe(true)
  expect(access.filterResponse(principal, request('session.list'), { jsonrpc: '2.0', id: 1, result: [summary('native')] }).result).toEqual([summary('native')])
})

it('Guest 的 agent.submit 只能提交对话文本与模型选择，资源/技能/命令/目录/附件字段被剥离', () => {
  const access = new GuestSessionAccess(id => summary(id)), a = guest('a')
  register(access, a, 'a1')
  const prepared = access.prepare(a, request('agent.submit', {
    sessionId: 'a1', text: '你好', model: 'm', provider: 'p', thinkingLevel: 'medium',
    mcpResources: [{ server: 's', uri: 'ui://x' }], mcpPrompts: [{ server: 's', name: 'p' }],
    skills: [{ name: 'docx' }], command: { name: 'c' }, attachmentIds: ['att-1'], directories: [{ id: 'd', owner: 'o' }], draftId: 'draft'
  })) as RpcRequest
  expect(prepared.params).toEqual({ sessionId: 'a1', text: '你好', model: 'm', provider: 'p', thinkingLevel: 'medium' })
})

it('对外 MCP 委托：审批回复不得携带 switchMode，普通审批仍放行', () => {
  const access = new GuestSessionAccess()
  const delegation = (allowWrites: boolean): AuthorizationPrincipal => ({ scope: 'write', delegation: { kind: 'external-mcp', subjectId: 'mcp', generation: 1, allowWrites } })
  const principal = delegation(true)
  expect(access.prepare(principal, request('approval.respond', { requestId: 'r', approved: true, switchMode: 'auto' }))).toBeTypeOf('string')
  expect(access.prepare(principal, request('approval.respond', { requestId: 'r', approved: true, mcpAlways: true }))).toBeTypeOf('string')
  expect(access.prepare(principal, request('approval.respond', { requestId: 'r', approved: true }))).toEqual(request('approval.respond', { requestId: 'r', approved: true }))
  expect(access.prepare(delegation(false), request('agent.submit', { sessionId: 's', text: 'x' }))).toBeTypeOf('string')
})

it('普通只读 token 不接收人工裁决事件，写入档才接收；只读仍可看消息增量', () => {
  const access = new GuestSessionAccess()
  const readonly: AuthorizationPrincipal = { scope: 'readonly' }, write: AuthorizationPrincipal = { scope: 'write' }
  const event = (method: string, params: unknown): RpcEvent => ({ jsonrpc: '2.0', method, params })
  for (const method of ['approval.request', 'question.asked', 'plan.requested', 'mcp.elicitation.request']) {
    expect(access.allowsEvent(readonly, event(method, { sessionId: 's' })), method).toBe(false)
    expect(access.allowsEvent(write, event(method, { sessionId: 's' })), method).toBe(true)
  }
  expect(access.allowsEvent(readonly, event('message.delta', { sessionId: 's', delta: 'x' }))).toBe(true)
  expect(access.allowsEvent(readonly, event('mcp.oauth.openUrl', { url: 'https://x' }))).toBe(false)
  // Guest 的 readonly 档同样不能收到裁决事件；write 档且拥有会话才放行。
  const readonlyGuest: AuthorizationPrincipal = { ...guest('g'), scope: 'readonly' }, writeGuest = guest('g')
  register(access, writeGuest, 's')
  for (const method of ['approval.request', 'question.asked', 'plan.requested', 'mcp.elicitation.request']) {
    expect(access.allowsEvent(readonlyGuest, event(method, { sessionId: 's' })), method).toBe(false)
    expect(access.allowsEvent(writeGuest, event(method, { sessionId: 's' })), method).toBe(true)
  }
  // 原型链键不能被当作事件规则。
  expect(access.allowsEvent(writeGuest, event('toString', { sessionId: 's' }))).toBe(false)
})
