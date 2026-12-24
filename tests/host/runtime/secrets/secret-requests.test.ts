/** 通用凭据请求桥 + request_secret 工具：私密卡片挂起、三路收尾、句柄保存与零明文事件/结果。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProtocolError, RpcErrorCode, type ProtocolEvents, type SecretRespondParams } from '../../../../src/protocol'
import type { KernelNotifier } from '../../../../src/host/kernel/contract'
import type { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import type { McpRuntimeManager } from '../../../../src/host/runtime/mcp/runtime'
import type { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SecretRequests } from '../../../../src/host/runtime/secrets/service'
import { InteractionBroker } from '../../../../src/host/runtime/session/interaction-broker'
import { createRequestSecretTool, normalizeSecretRequest } from '../../../../src/host/runtime/interact-tools'
import type { Session } from '../../../../src/host/runtime/session/state'

let root: string
let secrets: SecretRequests
let broker: InteractionBroker
let session: Session
let events: Array<{ method: keyof ProtocolEvents; params: unknown }>
let tool: ReturnType<typeof createRequestSecretTool>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cogent-secret-broker-'))
  events = []
  session = {
    summary: { id: 's1', title: '凭据测试', projectId: 'p1', createdAt: 0, updatedAt: 0 },
    todos: []
  }
  secrets = new SecretRequests({ hostRoot: root, sweepIntervalMs: 0 })
  const notify: KernelNotifier = (method, params) => {
    events.push({ method, params })
  }
  broker = new InteractionBroker({
    mcpElicitation: undefined,
    requireSession: (id) => {
      if (id !== session.summary.id) throw new ProtocolError(RpcErrorCode.InvalidParams, '会话不存在')
      return session
    },
    approvals: {} as ApprovalRegistry,
    workspaceRoots: () => [root],
    setPermission: () => { throw new Error('unused') },
    notify,
    projectIdOf: (value) => value.summary.projectId,
    projects: {} as ProjectRegistry,
    ensureInspector: () => { throw new Error('unused') },
    mcpRuntime: {} as McpRuntimeManager,
    captureWorkspace: () => ({ cwd: root, roots: [root] }),
    apps: undefined,
    mcpScopeOf: () => undefined,
    prepareToolChanges: () => Promise.resolve({ block: false }),
    sessions: new Map([[session.summary.id, session]]),
    writeSession: () => {},
    secrets
  })
  tool = createRequestSecretTool({
    requestSecret: (params, signal) => broker.requestSecret(session, params, signal, undefined)
  })
})

afterEach(() => {
  secrets.dispose()
  rmSync(root, { recursive: true, force: true })
})

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string => result.content[0]?.text ?? ''
const requested = (): ProtocolEvents['secret.requested'][] =>
  events.filter((event) => event.method === 'secret.requested').map((event) => event.params as ProtocolEvents['secret.requested'])
const resolved = (): ProtocolEvents['secret.resolved'][] =>
  events.filter((event) => event.method === 'secret.resolved').map((event) => event.params as ProtocolEvents['secret.resolved'])
const respond = (params: SecretRespondParams): { ok: true } => broker.respondSecret(params)

describe('request_secret 挂起与收尾', () => {
  it('单值保存返回一次性 secretRef；工具结果、事件与快照不含明文，消费一次后失效', async () => {
    const pending = tool.execute('call-1', { label: 'GitHub 登录', reason: '登录测试账号' }, undefined, undefined, {} as never)
    await vi.waitFor(() => expect(requested()).toHaveLength(1))
    const request = requested()[0]
    expect(request).toMatchObject({ sessionId: 's1', label: 'GitHub 登录', reason: '登录测试账号', delivery: 'ref' })
    expect(broker.interactionSnapshot('s1').secrets).toHaveLength(1)
    expect(JSON.stringify(broker.interactionSnapshot('s1'))).not.toContain('hunter2')
    expect(respond({ requestId: request.requestId, action: 'save', secret: 'hunter2' })).toEqual({ ok: true })
    const result = await pending
    const text = textOf(result)
    expect(text).toContain('secretRef：secret-ref:')
    expect(text).not.toContain('hunter2')
    expect(JSON.stringify(result.details)).not.toContain('hunter2')
    expect(JSON.stringify(events)).not.toContain('hunter2')
    const ref = (result.details as { secretRef: string }).secretRef
    expect(() => secrets.consume({ ref, sessionId: 's2', projectId: 'p1' })).toThrow()
    expect(() => secrets.consume({ ref, sessionId: 's1', projectId: 'p2' })).toThrow()
    expect(secrets.consume({ ref, sessionId: 's1', projectId: 'p1' })).toBe('hunter2')
    expect(() => secrets.consume({ ref, sessionId: 's1', projectId: 'p1' })).toThrow()
    expect(resolved()).toEqual([{ sessionId: 's1', requestId: request.requestId, status: 'saved' }])
    expect(broker.interactionSnapshot('s1').secrets).toEqual([])
  })

  it('多字段 file 交付按字段返回临时文件路径，文件内容正确且事件/结果不回显值', async () => {
    const pending = tool.execute('call-2', {
      label: 'GitHub 登录', reason: '多字段卡片', delivery: 'file',
      fields: [
        { name: 'username', label: '账号', secret: false },
        { name: 'password', label: '密码' }
      ]
    }, undefined, undefined, {} as never)
    await vi.waitFor(() => expect(requested()).toHaveLength(1))
    const request = requested()[0]
    expect(request.fields).toHaveLength(2)
    expect(respond({
      requestId: request.requestId, action: 'save',
      values: { username: 'alice', password: 'pw-123' }
    })).toEqual({ ok: true })
    const result = await pending
    const text = textOf(result)
    expect(text).not.toContain('alice')
    expect(text).not.toContain('pw-123')
    const files = (result.details as { files: Record<string, string> }).files
    expect(readFileSync(files.username, 'utf8')).toBe('alice')
    expect(readFileSync(files.password, 'utf8')).toBe('pw-123')
    expect(JSON.stringify(events)).not.toContain('pw-123')
    expect(JSON.stringify(events)).not.toContain('alice')
  })

  it('缺少必填字段、未知字段或空值被拒绝且保持挂起可重试；拒绝/已处理再答报 InvalidParams', async () => {
    const pending = tool.execute('call-3', {
      label: '登录', reason: '字段校验',
      fields: [{ name: 'username', label: '账号' }, { name: 'password', label: '密码' }]
    }, undefined, undefined, {} as never)
    await vi.waitFor(() => expect(requested()).toHaveLength(1))
    const request = requested()[0]
    expect(() => respond({ requestId: request.requestId, action: 'save', values: { username: 'alice' } })).toThrow(ProtocolError)
    expect(() => respond({ requestId: request.requestId, action: 'save', values: { username: 'alice', password: 'pw', extra: 'x' } })).toThrow(ProtocolError)
    expect(broker.interactionSnapshot('s1').secrets).toHaveLength(1)
    expect(respond({ requestId: request.requestId, action: 'decline' })).toEqual({ ok: true })
    const result = await pending
    expect(textOf(result)).toContain('用户拒绝提供凭据')
    expect(resolved()).toEqual([{ sessionId: 's1', requestId: request.requestId, status: 'declined' }])
    expect(() => respond({ requestId: request.requestId, action: 'decline' })).toThrow(ProtocolError)
  })

  it('abort 与 settleInteractions 都以 cancelled 收尾并回报对应引导文案', async () => {
    const controller = new AbortController()
    const aborted = tool.execute('call-4', { label: '密码', reason: '中止测试' }, controller.signal, undefined, {} as never)
    await vi.waitFor(() => expect(requested()).toHaveLength(1))
    controller.abort()
    expect(textOf(await aborted)).toContain('已取消')
    expect(resolved().at(-1)?.status).toBe('cancelled')

    const pending = tool.execute('call-5', { label: '密码', reason: '会话删除测试' }, undefined, undefined, {} as never)
    await vi.waitFor(() => expect(requested()).toHaveLength(2))
    broker.settleInteractions('s1')
    expect(textOf(await pending)).toContain('已取消')
    expect(resolved().at(-1)?.status).toBe('cancelled')
    expect(broker.interactionSnapshot('s1').secrets).toEqual([])
  })

  it('等待超时以 timed_out 收尾并引导不要改在聊天框索要', async () => {
    vi.useFakeTimers()
    try {
      const pending = tool.execute('call-timeout', { label: '密码', reason: '超时测试' }, undefined, undefined, {} as never)
      expect(requested()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      expect(textOf(await pending)).toContain('等待超时')
      expect(resolved().at(-1)?.status).toBe('timed_out')
      expect(broker.interactionSnapshot('s1').secrets).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('相同 clientRequestId 的挂起重试复用同一张卡与同一个 Promise', async () => {
    const params = { label: 'Token', reason: '去重测试', clientRequestId: 'req-1' }
    const first = tool.execute('call-6', params, undefined, undefined, {} as never)
    const second = tool.execute('call-7', params, undefined, undefined, {} as never)
    await vi.waitFor(() => expect(requested()).toHaveLength(1))
    const request = requested()[0]
    respond({ requestId: request.requestId, action: 'save', secret: 'same-value' })
    const [one, two] = await Promise.all([first, second])
    expect(textOf(one)).toBe(textOf(two))
    expect(resolved()).toHaveLength(1)
  })

  it('Tools schema 校验：重复字段、非法字段名与非法 URL 直接 isError 不挂起', async () => {
    const duplicate = await tool.execute('call-8', {
      label: 'x', reason: 'y', fields: [{ name: 'a', label: 'A' }, { name: 'a', label: 'B' }]
    }, undefined, undefined, {} as never)
    expect(duplicate.isError).toBe(true)
    expect(requested()).toHaveLength(0)
    expect(normalizeSecretRequest({ label: 'x', reason: 'y', url: 'file:///secret' }).ok).toBe(false)
    expect(normalizeSecretRequest({ label: 'x', reason: 'y', url: 'https://user:pw@example.com' }).ok).toBe(false)
    expect(normalizeSecretRequest({ label: 'x', reason: 'y', fields: [{ name: 'bad name', label: 'A' }] }).ok).toBe(false)
    expect(normalizeSecretRequest({ label: 'x', reason: 'y', delivery: 'file', fields: [{ name: 'u', label: '账号', secret: false }] })).toMatchObject({
      ok: true, value: { delivery: 'file', fields: [{ name: 'u', label: '账号', secret: false }] }
    })
  })
})
