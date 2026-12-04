/** 长运行无需重启即可裁剪；轮转审计与不可序列化SSE均有明确预算。 */
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InspectStore } from '../../../src/host/storage/inspect-store'
import { SessionInspector } from '../../../src/host/runtime/inspector'
import { appendRotatingLog } from '../../../src/node/rotating-log'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function root() { const path = mkdtempSync(join(tmpdir(), 'cogent-inspect-retention-')); roots.push(path); return path }
it('持续追加期间有界裁剪并保留最新记录，重启接续同一尾部', () => {
  const directory = root(), store = new InspectStore(directory)
  for (let seq = 1; seq <= 2600; seq++) store.append('session', { e: { seq, run: 1, ts: seq, kind: 'run.started', title: '回合', hasDetail: false } })
  const lines = readFileSync(join(directory, 'inspect/session.jsonl'), 'utf8').trim().split('\n')
  expect(lines.length).toBeLessThanOrEqual(1200)
  expect(new InspectStore(directory).load('session').at(-1)?.e.seq).toBe(2600)
  expect(readdirSync(join(directory, 'inspect')).filter(name => name.endsWith('.tmp'))).toEqual([])
})
it('审计按字节保留固定备份数量，不无限保留旧日志', () => {
  const directory = root(), path = join(directory, 'audit.jsonl')
  for (let index = 0; index < 30; index++) appendRotatingLog(path, { index, detail: 'x'.repeat(100) }, 256, 2)
  expect(readdirSync(directory).sort()).toEqual(['audit.jsonl', 'audit.jsonl.1', 'audit.jsonl.2'])
  for (const name of readdirSync(directory)) expect(statSync(join(directory, name)).size).toBeLessThanOrEqual(256)
  expect(readFileSync(path, 'utf8')).toContain('29')
})
it('循环对象与大量SSE分片只截观测，不阻止回合终态', () => {
  const inspector = new SessionInspector(() => {})
  inspector.runStarted('输入', '', 'off'); inspector.apiRequest({}, { provider: 'test', id: 'model', api: 'openai-completions' })
  const cycle: { self?: unknown } = {}; cycle.self = cycle
  inspector.apiStreamChunk(cycle)
  for (let index = 0; index < 800; index++) inspector.apiStreamChunk({ value: 'x'.repeat(1024) })
  expect(() => inspector.runCompleted({ text: '正常回答', thinking: '' })).not.toThrow()
  const stream = inspector.entries().find(entry => entry.kind === 'api.stream')!
  const content = inspector.detail(stream.seq)!.blocks[0].content
  expect(content).toContain('不可序列化'); expect(content).toContain('截断')
  expect(content.length).toBeLessThan(301_000)
})

it('读取失败后计数仍被初始化，后续 append 不会因缺失计数反复 TypeError', () => {
  const directory = root(), store = new InspectStore(directory)
  mkdirSync(join(directory, 'inspect', 'session.jsonl'), { recursive: true })
  expect(store.load('session')).toEqual([])
  rmSync(join(directory, 'inspect', 'session.jsonl'), { recursive: true })
  store.append('session', { e: { seq: 1, run: 1, ts: 1, kind: 'run.started', title: '回合', hasDetail: false } })
  expect(readFileSync(join(directory, 'inspect/session.jsonl'), 'utf8')).toContain('"seq":1')
})
