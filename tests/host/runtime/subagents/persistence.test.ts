/**
 * 子会话目录的持久化（docs/计划/子会话座实现.md §3.9）：索引往返、坏文件的旁置与诊断、
 * 条目级形状校验、级联删除与父目录扫描。纪律：读不懂的索引不静默重建（旁置 + stderr）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SubagentPersistence, type StoredSubagent, type SubagentIndex } from '../../../../src/host/runtime/subagents/persistence'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-subagent-index-'))
  roots.push(dir)
  return dir
}

const PARENT = 'parent-1'
const record = (overrides: Partial<StoredSubagent> = {}): StoredSubagent => ({
  id: 'child-1',
  name: 'reviewer',
  type: 'general',
  description: '审查改动',
  depth: 1,
  fork: false,
  background: true,
  launchedBy: 'main',
  parentCallId: 'call-1',
  createdAt: 1_000,
  activations: 2,
  lastSeq: 2,
  transcriptCwd: '/work',
  status: 'completed',
  stopReason: 'completed',
  endedAt: 2_000,
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
  ...overrides
})

it('写读往返：索引与条目原样回来（含收件箱与失联标记这类重启后还要用的事实）', () => {
  const persistence = new SubagentPersistence(newRoot())
  const index: SubagentIndex = { version: 1, seq: 4, subagents: [record({ inbox: ['排队时收到的指示'], lostNoticePending: true })] }
  persistence.write(PARENT, index)
  expect(persistence.read(PARENT)).toEqual(index)
  // 没有目录的父会话返回 undefined，不是空目录
  expect(persistence.read('other')).toBeUndefined()
})

it('索引 JSON 损坏：旁置为 .corrupt 并给出诊断，按「没有目录」处理；子转录文件原样留在盘上', () => {
  const root = newRoot()
  const persistence = new SubagentPersistence(root)
  mkdirSync(persistence.dir(PARENT), { recursive: true })
  writeFileSync(join(persistence.dir(PARENT), 'index.json'), '{"version":1,')
  writeFileSync(join(persistence.dir(PARENT), '2026-01-01_child-1.jsonl'), '{"type":"session"}\n')
  expect(persistence.read(PARENT)).toBeUndefined()
  expect(existsSync(join(persistence.dir(PARENT), 'index.json.corrupt'))).toBe(true)
  expect(readFileSync(join(persistence.dir(PARENT), 'index.json.corrupt'), 'utf8')).toBe('{"version":1,')
  expect(existsSync(join(persistence.dir(PARENT), '2026-01-01_child-1.jsonl'))).toBe(true)
  expect(persistence.diagnostics.get(PARENT)).toMatch(/JSON 解析失败/)
})

it('版本或头形状不符同样是损坏：旁置后按空目录', () => {
  const persistence = new SubagentPersistence(newRoot())
  mkdirSync(persistence.dir(PARENT), { recursive: true })
  writeFileSync(join(persistence.dir(PARENT), 'index.json'), JSON.stringify({ version: 2, seq: 0, subagents: [] }))
  expect(persistence.read(PARENT)).toBeUndefined()
  expect(existsSync(join(persistence.dir(PARENT), 'index.json.corrupt'))).toBe(true)
})

it('坏条目逐条剔除、好条目保留；诊断点名原因，下一次成功写入前先为本件留证', () => {
  const persistence = new SubagentPersistence(newRoot())
  mkdirSync(persistence.dir(PARENT), { recursive: true })
  const file = join(persistence.dir(PARENT), 'index.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    seq: 3,
    subagents: [
      record(),
      record({ id: 'child-2', name: 'Bad Name' }),
      record({ id: 'child-3', name: 'other', status: 'nonsense' as never }),
      record({ id: 'child-4', name: 'third', usage: { input: 'x' } as never }),
      record({ id: 'child-5', name: 'fourth', webSearchQueriesUsed: -1 })
    ]
  }))
  const index = persistence.read(PARENT)
  expect(index?.subagents.map((entry) => entry.name)).toEqual(['reviewer'])
  expect(persistence.diagnostics.get(PARENT)).toMatch(/名字不合法/)
  expect(persistence.diagnostics.get(PARENT)).toMatch(/状态无法识别/)
  expect(persistence.diagnostics.get(PARENT)).toMatch(/用量不是数字/)
  expect(persistence.diagnostics.get(PARENT)).toMatch(/联网搜索查询计数无效/)
  // 修好的索引写入前，原文件另存一份现场（不让修好的索引直接盖掉坏件）
  persistence.write(PARENT, { version: 1, seq: 4, subagents: [] })
  expect(existsSync(`${file}.corrupt`)).toBe(true)
  expect(persistence.diagnostics.has(PARENT)).toBe(false)
})

it('会话 id 只接受 uuid 形状：带分隔符或非法字符的目录名既不扫也不建', () => {
  const root = newRoot()
  const persistence = new SubagentPersistence(root)
  expect(persistence.parents()).toEqual([])
  for (const name of ['..bad', 'a.b', 'has space']) mkdirSync(join(root, name), { recursive: true })
  mkdirSync(join(root, 'parent-1'), { recursive: true })
  mkdirSync(join(root, 'parent-2'), { recursive: true })
  writeFileSync(join(root, 'parent-2', 'index.json'), JSON.stringify({ version: 1, seq: 0, subagents: [] }))
  expect(persistence.parents().sort()).toEqual(['parent-1', 'parent-2'])
})

it('删除父会话：整个子目录连同转录一并清掉', () => {
  const persistence = new SubagentPersistence(newRoot())
  persistence.write(PARENT, { version: 1, seq: 0, subagents: [] })
  writeFileSync(join(persistence.dir(PARENT), 'x_child-1.jsonl'), '')
  persistence.remove(PARENT)
  expect(existsSync(persistence.dir(PARENT))).toBe(false)
})
