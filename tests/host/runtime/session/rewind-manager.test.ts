/** SessionManager 接线：session.rewind 走真实转录文件、返回的会话快照按保留链重投影。 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { SessionEntry, SessionHeader } from '@earendil-works/pi-coding-agent'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { InspectStore, JsonStorageDriver } from '../../../../src/host/storage'
import { piSessionDir } from '../../../../src/host/kernel/transcript'
import { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SessionManager } from '../../../../src/host/runtime/session/manager'
import { SkillStore } from '../../../../src/host/runtime/skills/store'

const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const user = (id: string, parentId: string | null, text: string, seconds: number): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(seconds),
  message: { role: 'user', content: text, timestamp: T0 + seconds * 1000 }
})
const assistant = (id: string, parentId: string, text: string, seconds: number): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(seconds),
  message: {
    role: 'assistant', stopReason: 'stop', api: 'openai-completions', provider: 'test', model: 'test',
    timestamp: T0 + seconds * 1000, content: [{ type: 'text', text }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  }
})
const todoResult = (id: string, parentId: string, seconds: number): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(seconds),
  message: { role: 'toolResult', toolCallId: 't1', toolName: 'todo_write', content: [{ type: 'text', text: 'ok' }],
    details: { todos: [{ content: '收尾', status: 'in_progress' }] }, isError: false, timestamp: T0 + seconds * 1000 }
})

let root: string
let manager: SessionManager
let sessionId: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cogent-rewind-manager-'))
  const storage = new JsonStorageDriver(root)
  const runtime = await ModelRuntime.create({ credentials: {
    read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
    modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined)
  } })
  const credentials = new CredentialRegistry(); credentials.set('anthropic', 'test-key')
  manager = new SessionManager(credentials, storage, () => {}, new ProjectRegistry(storage), new ApprovalRegistry(root),
    new McpConfigStore(root), new SkillStore(root, join(root, 'agents')), new InspectStore(root), runtime, root)
  sessionId = manager.create({ cwd: root }).id
})

afterEach(() => {
  manager.disposeAll()
  rmSync(root, { recursive: true, force: true })
})


function seedTranscript(): string {
  const dir = piSessionDir(root, join(root, 'pi'))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`)
  const header: SessionHeader = { type: 'session', version: 3, id: sessionId, timestamp: at(0), cwd: root }
  const entries: SessionEntry[] = [
    { type: 'model_change', id: 'm1', parentId: null, timestamp: at(0), provider: 'test', modelId: 'test' },
    user('u1', 'm1', '第一问', 1),
    assistant('a1', 'u1', '第一答', 2),
    todoResult('r1', 'a1', 3),
    user('u2', 'r1', '第二问', 4),
    assistant('a2', 'u2', '第二答', 5)
  ]
  writeFileSync(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  return file
}

it('manager.rewind 重写转录后 messages/todos 按保留链重投影，可连续回退', async () => {
  seedTranscript()
  expect(manager.messages(sessionId).map((message) => message.content)).toEqual(['第一问', '第一答', '第二问', '第二答'])
  const before = Date.now()
  const result = await manager.rewind(sessionId, 'u2')
  expect(result.restore.text).toBe('第二问')
  expect(manager.messages(sessionId).map((message) => message.content)).toEqual(['第一问', '第一答'])
  expect(manager.todos(sessionId)).toEqual([{ content: '收尾', status: 'in_progress' }])
  expect(manager.getSummary(sessionId)?.updatedAt).toBeGreaterThanOrEqual(before)
  // 预约已释放：同一会话可再回退到首条；删除也不再被回退挡下。
  await manager.rewind(sessionId, 'u1')
  expect(manager.messages(sessionId)).toEqual([])
  expect(manager.delete(sessionId)).toBe(true)
  expect(await manager.deletionSettled(sessionId)).toBeUndefined()
  expect(existsSync(join(piSessionDir(root, join(root, 'pi')), '.rewinds', sessionId))).toBe(false)
})
