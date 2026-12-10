/**
 * pi 转录回退的纯文件手术：保留目标用户条目的父链、丢弃其余分支、
 * 原子替换与诊断备份。宿主装配不在本件范围（见 tests/host/runtime/session/rewind.test.ts）。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionEntry, SessionHeader } from '@earendil-works/pi-coding-agent'
import { commitRewind, planRewind, TranscriptRewindError } from '../../../src/host/kernel/transcript-rewind'

const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const header = (id = 'rewind-test'): SessionHeader => ({ type: 'session', version: 3, id, timestamp: at(0), cwd: '/workspace' })
const model = (id: string, parentId: string | null): SessionEntry => ({ type: 'model_change', id, parentId, timestamp: at(0), provider: 'test', modelId: 'test' })
const system = (id: string, parentId: string): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(0),
  message: { role: 'system', content: 'SYS', timestamp: T0 }
})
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
const todoResult = (id: string, parentId: string, todos: unknown, seconds: number): SessionEntry => ({
  type: 'message', id, parentId, timestamp: at(seconds),
  message: { role: 'toolResult', toolCallId: 't1', toolName: 'todo_write', content: [{ type: 'text', text: 'ok' }], details: { todos: todos as never }, isError: false, timestamp: T0 + seconds * 1000 }
})

function writeSession(entries: SessionEntry[], name = 'session.jsonl', head = header()): string {
  const file = join(root, name)
  writeFileSync(file, [head, ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  return file
}

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cogent-rewind-kernel-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('planRewind', () => {
  const entries = [
    model('m1', null),
    system('s1', 'm1'),
    user('u1', 's1', 'first', 1),
    { type: 'custom', id: 'c1', parentId: 'u1', timestamp: at(1), customType: 'cogent.file-context.v1', data: {} } as SessionEntry,
    assistant('a1', 'c1', 't1', 2),
    todoResult('r1', 'a1', [{ content: '做完', status: 'completed' }, { content: '收尾', status: 'in_progress' }], 3),
    user('u2', 'r1', 'second', 4),
    assistant('a2', 'u2', 't2', 5),
    user('u3', 'a2', 'third', 6)
  ]

  it('保留目标用户条目的父链，丢弃目标及其后全部条目', () => {
    const file = writeSession(entries)
    const plan = planRewind(file, 'u2')
    expect(plan.retained.map((entry) => entry.id)).toEqual(['m1', 's1', 'u1', 'c1', 'a1', 'r1'])
    expect(plan.header.id).toBe('rewind-test')
    expect(plan.targetTimestamp).toBe(T0 + 4_000)
    expect([...plan.removedCallIds]).toEqual(['t2'])
    expect([...plan.retainedCallIds]).toEqual(['t1'])
    expect(plan.todos).toEqual([{ content: '做完', status: 'completed' }, { content: '收尾', status: 'in_progress' }])
    // 预检只读：盘上字节不变
    expect(readFileSync(file, 'utf8')).toContain('"id":"u3"')
  })

  it('回退首条用户消息只保留系统前缀；todo 清空', () => {
    const file = writeSession(entries)
    const plan = planRewind(file, 'u1')
    expect(plan.retained.map((entry) => entry.id)).toEqual(['m1', 's1'])
    expect(plan.todos).toEqual([])
    expect([...plan.retainedCallIds]).toEqual([])
    expect([...plan.removedCallIds].sort()).toEqual(['t1', 't2'])
  })

  it('父条目为 null 时只保留 header', () => {
    const file = writeSession([model('m1', null), user('u1', null, 'root', 1), assistant('a1', 'u1', null, 2)])
    const plan = planRewind(file, 'u1')
    expect(plan.retained).toEqual([])
  })

  it('目标之外的兄弟分支一并丢弃（只认父链）', () => {
    const sibling = { ...user('sib', 'a1', 'sibling', 7) }
    const file = writeSession([...entries, sibling])
    const plan = planRewind(file, 'u2')
    expect(plan.retained.some((entry) => entry.id === 'sib')).toBe(false)
    expect([...plan.removedCallIds]).toEqual(['t2'])
  })

  it('坏 todo 条目跳过并继续往前找，不阻塞回退', () => {
    const file = writeSession([
      model('m1', null),
      user('u1', 'm1', 'first', 1),
      assistant('a1', 'u1', 't1', 2),
      todoResult('r1', 'a1', [{ content: '旧', status: 'pending' }], 3),
      assistant('a2', 'r1', 't2', 4),
      todoResult('r2', 'a2', [{ content: '坏', status: 'unknown' }], 5),
      user('u2', 'r2', 'second', 6)
    ])
    expect(planRewind(file, 'u2').todos).toEqual([{ content: '旧', status: 'pending' }])
  })

  it.each([
    ['目标不存在', 'nope', '目标消息已不在当前对话'],
    ['目标不是用户消息', 'a1', '只有用户消息可以作为回退点']
  ])('%s 报可读错误', (_why, target, message) => {
    const file = writeSession(entries)
    expect(() => planRewind(file, target)).toThrow(TranscriptRewindError)
    expect(() => planRewind(file, target)).toThrow(message)
  })

  it('父链断裂、重复 id、缺 id 都拒绝，不猜', () => {
    const broken = writeSession([model('m1', null), user('u1', 'missing', 'x', 1)])
    expect(() => planRewind(broken, 'u1')).toThrow('父链断裂')
    const duplicate = writeSession([user('u1', null, 'a', 1), user('u1', null, 'b', 2)])
    expect(() => planRewind(duplicate, 'u1')).toThrow('id 重复')
    const legacy = join(root, 'legacy.jsonl')
    writeFileSync(legacy, `${JSON.stringify({ type: 'session', id: 'x', timestamp: at(0), cwd: '/' })}\n${JSON.stringify({ type: 'message', parentId: null, timestamp: at(1), message: { role: 'user', content: 'x' } })}\n`)
    expect(() => planRewind(legacy, 'anything')).toThrow('缺少 id')
  })
})

describe('commitRewind', () => {
  it('备份原文件后原子替换；header 原样、只留保留链', () => {
    const entries = [
      model('m1', null),
      user('u1', 'm1', 'first', 1),
      assistant('a1', 'u1', null, 2),
      user('u2', 'a1', 'second', 3),
      assistant('a2', 'u2', null, 4)
    ]
    const file = writeSession(entries)
    const original = readFileSync(file, 'utf8')
    const plan = planRewind(file, 'u2')
    const backupDir = join(root, '.rewinds')
    const { backupPath } = commitRewind(plan, { backupDir })
    expect(backupPath).toBeDefined()
    expect(readFileSync(backupPath!, 'utf8')).toBe(original)
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as SessionEntry | SessionHeader)
    expect(lines[0]).toMatchObject({ type: 'session', id: 'rewind-test', cwd: '/workspace' })
    expect(lines.slice(1).map((entry) => entry.id)).toEqual(['m1', 'u1', 'a1'])
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('备份目录只保留最近 20 份', () => {
    const backupDir = join(root, '.rewinds')
    for (let index = 0; index < 21; index++) {
      const file = writeSession([model('m1', null), user('u1', 'm1', 'x', 1), assistant('a1', 'u1', null, 2), user('u2', 'a1', 'y', 3)], `s${index}.jsonl`)
      commitRewind(planRewind(file, 'u2'), { backupDir })
    }
    expect(readdirSync(backupDir)).toHaveLength(20)
  })

  it('不传备份目录时不留备份；重复回退各自留一份', () => {
    const file = writeSession([model('m1', null), user('u1', 'm1', 'x', 1), assistant('a1', 'u1', null, 2), user('u2', 'a1', 'y', 3)])
    expect(commitRewind(planRewind(file, 'u2'))).toEqual({})
    const backupDir = join(root, '.rewinds')
    commitRewind(planRewind(file, 'u1'), { backupDir })
    const again = writeSession([model('m1', null), user('u1', 'm1', 'x', 1), assistant('a1', 'u1', null, 2), user('u2', 'a1', 'y', 3)], 'again.jsonl')
    commitRewind(planRewind(again, 'u1'), { backupDir })
    expect(readdirSync(backupDir)).toHaveLength(2)
  })
})
