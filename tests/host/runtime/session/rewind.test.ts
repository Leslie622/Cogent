/**
 * 对话回退的会话域编排：忙账本、pi 释放、转录提交顺序、派生状态收尾。
 * 文件手术单独在 tests/host/kernel/transcript-rewind.test.ts 覆盖；本件用真实
 * pi 转录文件驱动 coordinator，只对 pi 实例与子会话端口做最小替身。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { SessionEntry, SessionHeader } from '@earendil-works/pi-coding-agent'
import { ProtocolError } from '../../../../src/protocol'
import { piSessionDir, readPiTranscript } from '../../../../src/host/kernel/transcript'
import type { RewindPlan } from '../../../../src/host/kernel/transcript-rewind'
import { RewindCoordinator } from '../../../../src/host/runtime/session/rewind-coordinator'
import type { Session } from '../../../../src/host/runtime/session/state'

const ID = 'rewind-session'
const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const header = (cwd: string): SessionHeader => ({ type: 'session', version: 3, id: ID, timestamp: at(0), cwd })
const user = (id: string, parentId: string | null, text: string, seconds: number): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(seconds),
  message: { role: 'user', content: text, timestamp: T0 + seconds * 1000 }
})
const assistant = (id: string, parentId: string, callId: string | null, seconds: number): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(seconds),
  message: {
    role: 'assistant', stopReason: 'stop', api: 'openai-completions', provider: 'test', model: 'test',
    timestamp: T0 + seconds * 1000,
    content: callId === null ? [{ type: 'text', text: `answer ${id}` }] : [{ type: 'toolCall', id: callId, name: 'read', arguments: {} }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  }
})
const todoResult = (id: string, parentId: string, seconds: number): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(seconds),
  message: {
    role: 'toolResult', toolCallId: 't1', toolName: 'todo_write', content: [{ type: 'text', text: 'ok' }],
    details: { todos: [{ content: '收尾', status: 'in_progress' }] }, isError: false, timestamp: T0 + seconds * 1000
  }
})
const attachmentRef = { id: '00000000-0000-4000-8000-000000000001', name: '提示词.txt', mime: 'text/plain', size: 12, sha256: 'a'.repeat(64) }
const attachmentInput = (parentId: string, seconds: number): SessionEntry => ({
  type: 'custom', id: 'c2', parentId, timestamp: at(seconds), customType: 'cogent.attachment-input.v1',
  data: { version: 1, userEntryId: 'u2', inputId: 'input-2', text: '改一下', attachments: [attachmentRef] }
})

let root: string
let cwd: string
let hostRoot: string
let file: string
let session: Session

function seed(): void {
  hostRoot = join(root, 'host')
  cwd = join(root, 'workspace')
  mkdirSync(cwd, { recursive: true })
  const dir = piSessionDir(cwd, join(hostRoot, 'pi'))
  mkdirSync(dir, { recursive: true })
  file = join(dir, `2026-01-01T00-00-00-000Z_${ID}.jsonl`)
  const entries: SessionEntry[] = [
    { type: 'model_change', id: 'm1', parentId: null, timestamp: at(0), provider: 'test', modelId: 'test' },
    user('u1', 'm1', 'first', 1),
    assistant('a1', 'u1', 't1', 2),
    todoResult('r1', 'a1', 3),
    user('u2', 'r1', 'second', 4),
    attachmentInput('u2', 4),
    assistant('a2', 'c2', 't2', 5)
  ]
  writeFileSync(file, [header(cwd), ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
}

function fakePi() {
  return {
    abort: vi.fn(() => Promise.resolve()),
    extensionRunner: { emit: vi.fn(() => Promise.resolve()) },
    dispose: vi.fn()
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    summary: { id: ID, title: '测试会话', createdAt: T0, updatedAt: T0 },
    todos: [{ content: '新清单', status: 'pending' }],
    ...overrides
  }
}

function makeCoordinator(options: {
  session?: Session
  streaming?: Map<string, never>
  compacting?: Map<string, { operationId: string; stopRequested: boolean }>
  rewinding?: Set<string>
  projectBusy?: boolean
  shuttingDown?: boolean
  commitTranscript?: (plan: RewindPlan, options: { backupDir: string }) => { backupPath?: string }
  planTranscript?: (file: string, entryId: string) => RewindPlan
  subagents?: {
    discardedChildren: (sessionId: string, removedCallIds: ReadonlySet<string>) => Array<{ id: string; name: string; active: boolean }>
    onParentRewound: (sessionId: string, retainedCallIds: ReadonlySet<string>) => string[]
    onRewindEnded?: (sessionId: string) => void
  }
} = {}) {
  const target = options.session ?? session
  const sessions = new Map([[ID, target]])
  const rewinding = options.rewinding ?? new Set<string>()
  const notify = vi.fn()
  const writeSession = vi.fn()
  const releaseExtensionApi = vi.fn()
  const coordinator = new RewindCoordinator({
    sessions,
    requireSession: () => target,
    streaming: (options.streaming ?? new Map()) as never,
    compacting: options.compacting ?? new Map<string, { operationId: string; stopRequested: boolean }>(),
    rewinding,
    projectBusy: () => options.projectBusy === true,
    shuttingDown: () => options.shuttingDown === true,
    transcriptCwd: () => cwd,
    hostRoot,
    releaseExtensionApi,
    writeSession,
    notify,
    ...(options.subagents !== undefined && { subagents: options.subagents }),
    ...(options.planTranscript !== undefined && { planTranscript: options.planTranscript }),
    ...(options.commitTranscript !== undefined && { commitTranscript: options.commitTranscript }),
    now: () => 999
  })
  return { coordinator, notify, writeSession, releaseExtensionApi, sessions, rewinding }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cogent-rewind-runtime-'))
  seed()
  session = makeSession()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('忙账本', () => {
  it.each([
    ['streaming', () => ({ streaming: new Map([[ID, {}]]) as never })],
    ['compacting', () => ({ compacting: new Map([[ID, { operationId: 'op-1', stopRequested: false }]]) })],
    ['rewinding', () => ({ rewinding: new Set([ID]) })],
    ['piBuilding', () => ({ session: makeSession({ piBuilding: Promise.resolve(fakePi() as unknown as AgentSession) }) })]
  ] as const)('%s 在途时同步拒绝，且不进入转录手术', async (_why, make) => {
    const { coordinator } = makeCoordinator(make())
    await expect(coordinator.rewind(ID, 'u2')).rejects.toThrow(ProtocolError)
    await expect(coordinator.rewind(ID, 'u2')).rejects.toThrow()
  })

  it('项目目录正在切换时拒绝', async () => {
    const { coordinator } = makeCoordinator({ projectBusy: true })
    await expect(coordinator.rewind(ID, 'u2')).rejects.toThrow('项目目录正在切换')
  })
})

describe('回退执行', () => {
  it('释放 pi、保留父链、回填附件正文、重建 todos、清未来 plan', async () => {
    const pi = fakePi()
    session.pi = pi as unknown as AgentSession
    session.systemPrompt = 'cached'
    session.workspace = { cwd, roots: [cwd] }
    session.plan = { plan: '被丢弃的计划', approvedAt: T0 + 4_000 }
    const discardedChildren = vi.fn(() => [])
    const onParentRewound = vi.fn(() => ['agent-1'])
    const { coordinator, notify, writeSession, releaseExtensionApi } = makeCoordinator({
      subagents: { discardedChildren, onParentRewound }
    })
    const result = await coordinator.rewind(ID, 'u2')
    expect(pi.abort.mock.calls).toHaveLength(1)
    expect(pi.dispose.mock.calls).toHaveLength(1)
    expect(session.pi).toBeUndefined()
    expect(session.systemPrompt).toBeUndefined()
    expect(session.workspace).toBeUndefined()
    expect(releaseExtensionApi).toHaveBeenCalledWith(ID)
    expect(result.restore).toEqual({ text: '改一下', attachments: [attachmentRef] })
    expect(session.todos).toEqual([{ content: '收尾', status: 'in_progress' }])
    expect(session.plan).toBeUndefined()
    expect(session.summary.updatedAt).toBe(999)
    expect(writeSession).toHaveBeenCalledWith(session)
    expect(discardedChildren).toHaveBeenCalledTimes(1)
    expect(onParentRewound).toHaveBeenCalledWith(ID, new Set(['t2']))
    expect(notify).toHaveBeenCalledWith('session.rewound', { sessionId: ID })
    expect(readPiTranscript(cwd, hostRoot, ID)?.map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult'])
    // 诊断备份留在目标会话目录
    expect(readFileSync(file, 'utf8')).toContain('"id":"a1"')
  })

  it('批准时刻早于目标消息的计划保留', async () => {
    session.plan = { plan: '旧计划', approvedAt: T0 + 1_000 }
    const { coordinator } = makeCoordinator()
    await coordinator.rewind(ID, 'u2')
    expect(session.plan).toEqual({ plan: '旧计划', approvedAt: T0 + 1_000 })
  })

  it('目标不存在 / 非用户消息 / 带结构化来源的宿主内部消息都拒绝；用户手输同前缀正文允许回退', async () => {
    const { coordinator } = makeCoordinator()
    await expect(coordinator.rewind(ID, 'missing')).rejects.toThrow('目标消息已不在当前对话')
    await expect(coordinator.rewind(ID, 'a1')).rejects.toThrow('目标消息已不在当前对话')
    const internalEntry = {
      ...user('u1', null, '[cogent:continue] 续写', 1),
      message: { role: 'user', content: '[cogent:continue] 续写', timestamp: 1, cogentHostOrigin: { version: 1, kind: 'continue' } }
    }
    const withInternal = [header(cwd), internalEntry]
    writeFileSync(file, withInternal.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    await expect(coordinator.rewind(ID, 'u1')).rejects.toThrow('宿主内部消息不能作为回退点')

    const plainUserPrefixed = [header(cwd), user('u-plain', null, '[cogent:continue] 用户示例', 2)]
    writeFileSync(file, plainUserPrefixed.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    const outcome = await coordinator.rewind(ID, 'u-plain')
    expect(outcome.restore.text).toBe('[cogent:continue] 用户示例')
  })

  it('有运行/排队中的被丢弃子会话时拒绝，且不动转录', async () => {
    const before = readFileSync(file, 'utf8')
    const discardedChildren = vi.fn(() => [{ id: 'child', name: 'agent-1', active: true }])
    const { coordinator } = makeCoordinator({ subagents: { discardedChildren, onParentRewound: vi.fn() } })
    await expect(coordinator.rewind(ID, 'u2')).rejects.toThrow('仍在运行或排队')
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('提交失败：pi 已释放但转录、todos、plan 原样，且不广播', async () => {
    const pi = fakePi()
    session.pi = pi as unknown as AgentSession
    session.plan = { plan: '计划', approvedAt: T0 - 1_000 }
    const before = readFileSync(file, 'utf8')
    const { coordinator, notify, writeSession } = makeCoordinator({
      commitTranscript: () => { throw new Error('disk full') }
    })
    await expect(coordinator.rewind(ID, 'u2')).rejects.toThrow('对话回退失败：disk full')
    expect(session.todos).toEqual([{ content: '新清单', status: 'pending' }])
    expect(session.plan).toEqual({ plan: '计划', approvedAt: T0 - 1_000 })
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(writeSession).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('引擎退出中不提交转录', async () => {
    const before = readFileSync(file, 'utf8')
    const { coordinator } = makeCoordinator({ shuttingDown: true })
    await expect(coordinator.rewind(ID, 'u2')).rejects.toThrow('引擎正在退出')
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('旧 v1 转录先拒绝，不猜合成锚点', async () => {
    session.legacyTranscript = []
    const { coordinator } = makeCoordinator()
    await expect(coordinator.rewind(ID, 'u2')).rejects.toThrow('旧会话尚未迁移')
  })

  it('完成后预约释放，可以再回退一次', async () => {
    const { coordinator, rewinding } = makeCoordinator()
    await coordinator.rewind(ID, 'u2')
    await coordinator.rewind(ID, 'u1')
    expect(readPiTranscript(cwd, hostRoot, ID)).toEqual([])
    expect(rewinding.has(ID)).toBe(false)
  })

  it('引用恢复失败抛 ProtocolError(InvalidParams)，且退出回退时调用 onRewindEnded', async () => {
    const onRewindEnded = vi.fn()
    const { coordinator, rewinding } = makeCoordinator({
      subagents: { discardedChildren: () => [], onParentRewound: () => [], onRewindEnded }
    })
    // 成功路径：释放 rewinding 后调用 onRewindEnded
    await coordinator.rewind(ID, 'u2')
    expect(onRewindEnded).toHaveBeenCalledTimes(1)
    expect(onRewindEnded).toHaveBeenCalledWith(ID)

    // 引用损坏路径：抛 ProtocolError（InvalidParams）且同样释放并通知 onRewindEnded
    const broken = [
      header(cwd),
      user('u1', null, '[cogent-reference-input:turn-1]\n正文', 1)
    ]
    writeFileSync(file, broken.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    await expect(coordinator.rewind(ID, 'u1')).rejects.toMatchObject({ code: -32602 })
    expect(rewinding.has(ID)).toBe(false)
    expect(onRewindEnded).toHaveBeenCalledTimes(2)
  })
})
