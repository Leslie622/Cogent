import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { ModelRuntime, SessionManager as PiSessionManager, type AgentSession } from '@earendil-works/pi-coding-agent'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionSelection } from '../../../../../src/protocol'
import { CredentialRegistry } from '../../../../../src/host/runtime/credentials'
import type { Session } from '../../../../../src/host/runtime/session/state'
import { SessionSelectionService } from '../../../../../src/host/runtime/session/selection/service'
import { asStoredSession } from '../../../../../src/host/runtime/session/storage'

const a: SessionSelection = { model: { provider: 'anthropic', id: 'claude-sonnet-4-6' }, thinkingLevel: 'high' }
const b: SessionSelection = { ...a, thinkingLevel: 'low' }
let root: string
let session: Session
let service: SessionSelectionService
let credentials: CredentialRegistry
const write = vi.fn<(session: Session) => void>()
const notify = vi.fn()
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-selection-')))
  write.mockReset(); notify.mockReset()
  credentials = new CredentialRegistry(); credentials.set('anthropic', 'test-key')
  const runtime = await ModelRuntime.create({ credentials: { read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
    modify: () => Promise.resolve(undefined), delete: () => Promise.resolve() } })
  service = new SessionSelectionService({ models: builtinModels(), modelRuntime: runtime, credentials,
    hostRoot: root, transcriptCwd: () => root, writeSession: write, notify })
  session = { summary: { id: crypto.randomUUID(), title: '会话', createdAt: 0, updatedAt: 0 }, todos: [] }
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('会话选择提交', () => {
  it('只有写盘成功才发布，失败不改内存或广播；下一次操作可重试', () => {
    const original = session.summary
    write.mockImplementationOnce(() => { throw new Error('磁盘满') })
    expect(() => service.set(session, a, 0)).toThrow('磁盘满')
    expect(session.summary).toBe(original)
    expect(notify).not.toHaveBeenCalled()
    expect(service.set(session, a, 0)).toMatchObject({ selection: a, selectionRevision: 1 })
    expect(notify).toHaveBeenCalledOnce()
    expect(write.mock.calls[1][0].summary).toEqual(session.summary)
  })

  it('保存不装配内核，相同值幂等；旧修订号明确拒绝', () => {
    service.set(session, a, 0)
    service.set(session, a, 1)
    expect(write).toHaveBeenCalledOnce()
    expect(session.pi).toBeUndefined()
    service.set(session, b, 1)
    expect(() => service.set(session, a, 1)).toThrow('已更新')
    expect(session.summary.selection).toEqual(b)
  })

  it('缺凭据、模型和非法档位均不发布', () => {
    expect(() => service.set(session, { ...a, model: { ...a.model, id: 'missing' } })).toThrow('不存在')
    expect(() => service.set(session, { model: { provider: 'anthropic', id: 'claude-haiku-4-5' }, thinkingLevel: 'max' })).toThrow('不支持')
    credentials.delete('anthropic')
    expect(() => service.set(session, a)).toThrow('凭据')
    expect(write).not.toHaveBeenCalled()
  })

  it('旧会话从当前分支恢复模型与力度；点选后不被历史覆盖', () => {
    const tree = PiSessionManager.inMemory(root)
    tree.appendModelChange(a.model.provider, a.model.id)
    tree.appendThinkingLevelChange('high')
    session.pi = { sessionManager: tree } as AgentSession
    expect(service.ensure(session).selection).toEqual(a)
    service.set(session, b, 1)
    expect(service.ensure(session).selection).toEqual(b)
    expect(service.applied(session)?.selection).toEqual(a)
  })

  it('失效历史保留身份，执行拒绝且不换供应商', () => {
    const tree = PiSessionManager.inMemory(root)
    tree.appendModelChange('deleted/provider', 'retired')
    tree.appendThinkingLevelChange('high')
    session.pi = { sessionManager: tree } as AgentSession
    expect(service.ensure(session).selection?.model).toEqual({ provider: 'deleted/provider', id: 'retired' })
    expect(() => service.resolve(session)).toThrow('不存在')
    expect(session.summary.selection?.model.provider).toBe('deleted/provider')
  })

  it('运行实际应用不反写后来保存的下一次选择', async () => {
    service.set(session, a)
    const snapshot = service.resolve(session)
    service.set(session, b)
    const model = builtinModels().getModel(a.model.provider, a.model.id)!
    let level = 'off'
    const pi = { model, agent: { state: { model } }, get thinkingLevel() { return level },
      setThinkingLevel: (next: string) => { level = next } } as unknown as AgentSession
    await service.apply(session, pi, snapshot, () => true, 'run-a')
    expect(session.appliedSelection?.selection).toEqual(a)
    expect(session.summary.selection).toEqual(b)
    expect(notify).toHaveBeenLastCalledWith('session.selectionApplied', expect.objectContaining({ runId: 'run-a' }))
  })

  it('坏选择允许历史重建，但合法失效身份保留', () => {
    const doc = { version: 2, summary: { ...session.summary, selection: { bad: true }, selectionRevision: 5 } }
    expect(asStoredSession(doc, session.summary.id).summary.selectionRevision).toBeUndefined()
    const valid = asStoredSession({ ...doc, summary: { ...session.summary, selection: a, selectionRevision: -1 } }, session.summary.id)
    expect(valid.summary.selection).toEqual(a)
    expect(valid.summary.selectionRevision).toBe(1)
  })
})
