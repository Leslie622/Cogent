/**
 * agents 域 RPC 的入口校验（docs/模块/子会话座.md）：形状或取值不合法的参数在边界整体拒绝并点名字段，
 * 合法参数落到真实注册表。方法的网络与 renderer 可见范围在 tests/shared/method-access.test.ts。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ProtocolError, RpcErrorCode } from '../../../../src/protocol'
import type { SessionManager } from '../../../../src/host/runtime/session/manager'
import { AgentRegistry, DEFAULT_AGENT_LIMITS } from '../../../../src/host/runtime/subagents/registry'
import { createAgentsRpc } from '../../../../src/host/rpc/agents'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const newRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), 'cogent-agents-rpc-')); roots.push(dir); return dir }

const setup = (agentRegistry = new AgentRegistry(newRoot())) => {
  // 会话管理器只借三个子会话方法：RPC 层只做形状校验与转交，归属判定在管理器（另有服务测试覆盖）
  const sessions = {
    subagentStates: vi.fn<SessionManager['subagentStates']>().mockReturnValue([]),
    subagentMessages: vi.fn<SessionManager['subagentMessages']>().mockReturnValue([]),
    subagentInterrupt: vi.fn<SessionManager['subagentInterrupt']>().mockReturnValue(false)
  }
  const { handlers } = createAgentsRpc({ agentRegistry, sessions: sessions as unknown as SessionManager })
  const call = (method: string, params: unknown = {}): unknown => {
    const handler = handlers.get(method)
    if (handler === undefined) throw new Error(`未注册的方法 ${method}`)
    return handler(params)
  }
  /** 入口拒绝必须是 InvalidParams，且消息点名字段（调用方据此定位表单项） */
  const rejected = (params: unknown, pattern: RegExp, method = 'agents.config.set') => {
    let thrown: unknown
    try {
      call(method, params)
    } catch (error) {
      thrown = error
    }
    expect(thrown, '应当被拒绝').toBeInstanceOf(ProtocolError)
    expect((thrown as ProtocolError).code).toBe(RpcErrorCode.InvalidParams)
    expect((thrown as ProtocolError).message).toMatch(pattern)
  }
  return { agentRegistry, handlers, call, rejected, sessions }
}

const DEFAULT_CONFIG = { disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS } }

it('定义、模型覆盖、配置与子会话控制方法全部注册；过程页只读，没有发消息方法', () => {
  const { handlers } = setup()
  expect([...handlers.keys()].sort()).toEqual([
    'agents.config.get', 'agents.config.set', 'agents.delete', 'agents.list', 'agents.read', 'agents.revealTarget', 'agents.save', 'agents.setEnabled', 'agents.setModelOverride',
    'session.subagentInterrupt', 'session.subagentMessages', 'session.subagents'
  ])
  expect(handlers.has('session.subagentSend')).toBe(false)
})

it('agents.list：cwd 必须是非空字符串；合法时返回定义与诊断', () => {
  const { call, rejected } = setup()
  rejected({ cwd: '' }, /cwd 必须是非空 string/, 'agents.list')
  rejected({ cwd: 1 }, /cwd 必须是非空 string/, 'agents.list')
  const listed = call('agents.list') as { agents: Array<{ name: string; enabled: boolean }>; errors: string[] }
  expect(listed.agents.map((agent) => agent.name)).toEqual(['general', 'explore'])
  expect(listed.errors).toEqual([])
})

it('agents.setEnabled：enabled 必须是布尔、name 必须是非空字符串；不存在的名字拒绝，合法时写盘', () => {
  const { call, rejected, agentRegistry } = setup()
  rejected({ name: 'explore', enabled: 'no' }, /enabled: boolean/, 'agents.setEnabled')
  rejected({ name: '', enabled: false }, /name: string/, 'agents.setEnabled')
  rejected({ name: 'nope', enabled: false }, /"nope" 不存在或不可启停/, 'agents.setEnabled')
  expect(call('agents.setEnabled', { name: 'explore', enabled: false })).toEqual({ ok: true })
  // 写盘的是定义身份键（来源 + 名字），不是裸名字
  expect(agentRegistry.getConfig().disabled).toEqual(['["builtin","explore"]'])
})

it('agents.save：逐字段校验形状与 maxTurns 范围；合法时落盘并返回路径', () => {
  const { call, rejected, agentRegistry } = setup()
  const valid = { name: 'reviewer', description: '审查改动', body: '你是审查者。' }
  const save = (overrides: object) => rejected({ ...valid, ...overrides }, /agents\.save/, 'agents.save')
  save({ description: '' })
  save({ body: undefined })
  save({ tools: 'read' })
  save({ disallowedTools: ['read', 1] })
  save({ model: 7 })
  save({ maxTurns: 0 })
  save({ maxTurns: 101 })
  save({ maxTurns: 2.5 })
  save({ background: 'true' })
  // 存放位置：scope 只认 user / project；project 必带 cwd（缺了由注册表点名拒绝）
  save({ scope: 'workspace' })
  save({ cwd: '' })
  rejected({ ...valid, scope: 'project' }, /scope=project 需要 cwd/, 'agents.save')
  rejected({ ...valid, name: 42 }, /name: string/, 'agents.save')
  // 语义校验在注册表，同样以 InvalidParams 出门
  rejected({ ...valid, body: '   ' }, /正文不能为空/, 'agents.save')
  const result = call('agents.save', { ...valid, tools: ['read'], maxTurns: 5 }) as { ok: true; path: string }
  expect(result.ok).toBe(true)
  expect(existsSync(result.path)).toBe(true)
  expect(agentRegistry.list().agents.find((agent) => agent.name === 'reviewer')).toMatchObject({ tools: ['read'], maxTurns: 5 })
})

it('agents.delete：name 必须是非空字符串；只读来源的删除以 InvalidParams 出门', () => {
  const { call, rejected } = setup()
  rejected({}, /name: string/, 'agents.delete')
  rejected({ name: 'general' }, /不可删除/, 'agents.delete')
  expect(call('agents.save', { name: 'mine', description: 'd', body: '正文' })).toMatchObject({ ok: true })
  expect(call('agents.delete', { name: 'mine' })).toEqual({ ok: true })
})

it('agents.read：读用户定义的正文与字段；只有用户目录里的定义可编辑', () => {
  const { call, rejected } = setup()
  rejected({}, /name: string/, 'agents.read')
  rejected({ name: 'general' }, /不可编辑/, 'agents.read')
  expect(call('agents.save', { name: 'mine', description: '我的审查者', body: '你是审查者。', tools: ['read'], maxTurns: 5 })).toMatchObject({ ok: true })
  expect(call('agents.read', { name: 'mine' })).toEqual({
    name: 'mine', description: '我的审查者', body: '你是审查者。', tools: ['read'], maxTurns: 5
  })
})

it('agents.config.get / agents.config.set：只认三个字段，上限逐项按协议范围校验，越界整体拒绝', () => {
  const { call, rejected, agentRegistry } = setup()
  expect(call('agents.config.get')).toEqual(DEFAULT_CONFIG)
  rejected({ disabled: 'explore' }, /disabled 必须是非空字符串数组/)
  rejected({ disabled: ['explore', ''] }, /disabled 必须是非空字符串数组/)
  rejected({ defaultBackground: 1 }, /defaultBackground 必须是 boolean/)
  rejected({ limits: [] }, /limits 必须是对象/)
  rejected({ limits: { maxDepth: 4 } }, /limits\.maxDepth 必须是 0–3 的整数/)
  rejected({ limits: { maxTurns: -1 } }, /limits\.maxTurns 必须是 0–100 的整数/)
  rejected({ limits: { maxDurationMinutes: 481 } }, /limits\.maxDurationMinutes 必须是 0–480 的整数/)
  rejected({ limits: { maxRunningPerSession: 0 } }, /limits\.maxRunningPerSession 必须是 1–16 的整数/)
  rejected({ limits: { speed: 1 } }, /limits\.speed 不是已知上限/)
  // 越界整体拒绝：同一补丁里合法的那一项也不生效
  expect(agentRegistry.getConfig()).toEqual(DEFAULT_CONFIG)
  expect(call('agents.config.set', { limits: { maxDepth: 3, maxTurns: 0, maxDurationMinutes: 45 }, defaultBackground: false })).toEqual({
    ...DEFAULT_CONFIG, defaultBackground: false, limits: { ...DEFAULT_AGENT_LIMITS, maxDepth: 3, maxTurns: 0, maxDurationMinutes: 45 }
  })
  expect(call('agents.config.set', { disabled: ['explore'] })).toEqual({
    ...DEFAULT_CONFIG, defaultBackground: false, limits: { ...DEFAULT_AGENT_LIMITS, maxDepth: 3, maxTurns: 0, maxDurationMinutes: 45 }, disabled: ['explore']
  })
})

it('agents.revealTarget：返回用户定义目录的真实路径', () => {
  const { call, agentRegistry } = setup()
  expect(call('agents.revealTarget')).toEqual({ dir: agentRegistry.revealUserDir() })
})

it('项目作用域：save 带 scope=project 与 cwd 写进 <cwd>/.cogent/agents；read / delete / revealTarget 带 cwd 定位到项目', () => {
  const root = newRoot()
  const ws = join(root, 'ws')
  mkdirSync(join(ws, '.claude', 'agents'), { recursive: true })
  writeFileSync(join(ws, '.claude', 'agents', 'eco.md'), '---\ndescription: 生态\n---\n\n正文\n')
  const { call, rejected, agentRegistry } = setup(new AgentRegistry(root, { projectDirs: (cwds) => cwds }))
  const saved = call('agents.save', { name: 'helper', description: '项目助手', body: '正文', scope: 'project', cwd: ws }) as { ok: true; path: string }
  expect(saved.path).toBe(join(ws, '.cogent', 'agents', 'helper.md'))
  expect(agentRegistry.list(ws).agents.find((agent) => agent.name === 'helper')).toMatchObject({ source: 'project', origin: 'cogent' })
  expect(agentRegistry.list().agents.some((agent) => agent.name === 'helper')).toBe(false)
  // 用户视图里没有它；项目视图里读得到；.claude 里的只读
  rejected({ name: 'helper' }, /不可编辑/, 'agents.read')
  expect(call('agents.read', { name: 'helper', cwd: ws })).toMatchObject({ name: 'helper', body: '正文' })
  rejected({ name: 'eco', cwd: ws }, /不可编辑/, 'agents.read')
  expect(call('agents.revealTarget', { cwd: ws })).toEqual({ dir: agentRegistry.revealDir(ws) })
  rejected({ cwd: join(root, 'missing-ws') }, /项目工作区目录不存在或不是目录/, 'agents.revealTarget')
  expect(existsSync(join(root, 'missing-ws'))).toBe(false)
  expect(call('agents.delete', { name: 'helper', cwd: ws })).toEqual({ ok: true })
  expect(existsSync(saved.path)).toBe(false)
})

it('只读定义模型覆盖：严格校验选择、cwd 与写入来源，清除恢复默认', () => {
  const { call, rejected, agentRegistry } = setup()
  for (const params of [{ model: '' }, { model: 3 }, { thoughtLevel: 'extreme' }, { thoughtLevel: false }, { cwd: '' }]) {
    rejected({ name: 'explore', ...params }, /model|thoughtLevel|cwd/, 'agents.setModelOverride')
  }
  rejected({ name: 'missing', model: 'p/m' }, /不存在/, 'agents.setModelOverride')
  expect(call('agents.setModelOverride', { name: 'explore', model: 'custom/gateway/m', thoughtLevel: 'max' })).toEqual({ ok: true })
  expect(agentRegistry.list().agents.find(agent => agent.name === 'explore')).toMatchObject({ model: 'custom/gateway/m', thoughtLevel: 'max' })
  expect(call('agents.setModelOverride', { name: 'explore' })).toEqual({ ok: true })
  expect(agentRegistry.list().agents.find(agent => agent.name === 'explore')).not.toHaveProperty('model')
})

it('编辑器选择字段：合法值落盘，无效颜色/思考/工具模式整体拒绝，null 清除继承', () => {
  const { call, rejected } = setup()
  const base = { name: 'review', description: '审查', body: '正文' }
  for (const patch of [{ thoughtLevel: 'extreme' }, { color: 'black' }, { injectAgentsMd: 1 }, { toolsMode: 'x' }, { toolsMode: 'custom', tools: [] }]) {
    rejected({ ...base, ...patch }, /thoughtLevel|color|injectAgentsMd|toolsMode|自定义工具/, 'agents.save')
  }
  call('agents.save', { ...base, thoughtLevel: 'high', color: 'cyan', injectAgentsMd: false, toolsMode: 'none', maxTurns: 5, background: true })
  expect(call('agents.read', { name: 'review' })).toMatchObject({ thoughtLevel: 'high', color: 'cyan', injectAgentsMd: false, tools: [] })
  call('agents.save', { ...base, maxTurns: null, background: null })
  expect(call('agents.read', { name: 'review' })).not.toHaveProperty('maxTurns')
})

// ———— 子会话的回看与控制 ————

it('session.subagents：sessionId 必须是非空字符串；合法时转交会话管理器', () => {
  const { call, rejected, sessions } = setup()
  rejected({ sessionId: '' }, /sessionId: string/, 'session.subagents')
  rejected({}, /sessionId: string/, 'session.subagents')
  sessions.subagentStates.mockReturnValueOnce([{ id: 'child-1' } as never])
  expect(call('session.subagents', { sessionId: 'parent-1' })).toEqual({ subagents: [{ id: 'child-1' }] })
  expect(sessions.subagentStates).toHaveBeenCalledWith('parent-1')
})

it('session.subagentMessages：逐字段校验；子会话不属于该父会话时 InvalidParams，否则带回快照行', () => {
  const { call, rejected, sessions } = setup()
  rejected({ subagentId: 'c' }, /sessionId: string/, 'session.subagentMessages')
  rejected({ sessionId: 'p' }, /subagentId: string/, 'session.subagentMessages')
  sessions.subagentStates.mockReturnValue([{ id: 'child-1', name: 'reviewer' } as never])
  // 归属看快照行：不在该父会话目录里的 id 即使管理器桩给了消息也拒绝
  rejected({ sessionId: 'p', subagentId: 'ghost' }, /不属于该父会话/, 'session.subagentMessages')
  expect(call('session.subagentMessages', { sessionId: 'p', subagentId: 'child-1' })).toEqual({ subagent: { id: 'child-1', name: 'reviewer' }, messages: [] })
  expect(sessions.subagentMessages).toHaveBeenCalledWith('p', 'child-1')
})

it('session.subagentInterrupt：没有在跑的激活也是 ok（停止钮对空闲行幂等）', () => {
  const { call, rejected, sessions } = setup()
  rejected({ sessionId: 'p' }, /subagentId: string/, 'session.subagentInterrupt')
  expect(call('session.subagentInterrupt', { sessionId: 'p', subagentId: 'child-1' })).toEqual({ ok: true })
  expect(sessions.subagentInterrupt).toHaveBeenCalledWith('p', 'child-1')
})
