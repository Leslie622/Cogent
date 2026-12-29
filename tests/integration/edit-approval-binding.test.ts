/**
 * 并行 write + edit 审批目标绑定集成回归（真 Host + 随包 Node 22 + loopback mock SSE）：
 * 1) 已有普通空格 plan notes.txt，同批 write(全角空格) + edit(全角空格)：审批、落盘、fileRefs 与改动列表全部锁定普通空格文件；
 * 2) 已有弯引号 note’s.txt，同批 write(直引号) + edit(直引号)：同上；
 * 3) 超长嵌套路径（>80 字符，文件名含逗号）：approval.request.targetPath 保留完整未截断目标；
 * 4) auto 档同批 write + edit 同样锁定实际目标，改动采集与文件引用一致。
 */
import { createServer, type Server } from 'node:http'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { FileReference } from '../../src/shared/files'
import type { TurnChangesSummary } from '../../src/shared/changes'
import { closeLoopback, listenLoopback, chunk, initEngine, makeTempDir, removeDir, sse, startEngine } from './_support/harness'

const home = makeTempDir('cogent-edit-bind-home-')
const ws = realpathSync.native(makeTempDir('cogent-edit-bind-ws-'))

type ToolSpec = { id: string; name: string; args: Record<string, unknown> }
type Action = { type: 'tools'; calls: ToolSpec[] } | { type: 'text'; text: string }

const LONG_DIR = join(
  ws,
  'very-long-directory-segment-for-approval-truncation-check-0123456789',
  'nested-segment-abcdefghijklmnopqrstuvwxyz'
)
mkdirSync(LONG_DIR, { recursive: true })
const LONG_NAME = 'report, final.txt'
const LONG_REL = join(
  'very-long-directory-segment-for-approval-truncation-check-0123456789',
  'nested-segment-abcdefghijklmnopqrstuvwxyz',
  LONG_NAME
)

const ACTIONS: Action[] = [
  // 场景 1：ask 档全角空格 vs 普通空格
  {
    type: 'tools',
    calls: [
      { id: 'w-fw', name: 'write', args: { path: 'plan\u3000notes.txt', content: 'written-fullwidth\n' } },
      { id: 'e-fw', name: 'edit', args: { path: 'plan\u3000notes.txt', edits: [{ oldText: 'ascii-before', newText: 'ascii-after' }] } }
    ]
  },
  { type: 'text', text: 'S1 done' },
  // 场景 2：ask 档直引号 vs 弯引号
  {
    type: 'tools',
    calls: [
      { id: 'w-sq', name: 'write', args: { path: "note's.txt", content: 'written-straight\n' } },
      { id: 'e-sq', name: 'edit', args: { path: "note's.txt", edits: [{ oldText: 'curly-before', newText: 'curly-after' }] } }
    ]
  },
  { type: 'text', text: 'S2 done' },
  // 场景 3：ask 档长路径（含逗号）保留完整 targetPath
  {
    type: 'tools',
    calls: [
      { id: 'e-long', name: 'edit', args: { path: LONG_REL, edits: [{ oldText: 'long-before', newText: 'long-after' }] } }
    ]
  },
  { type: 'text', text: 'S3 done' },
  // 场景 4：auto 档并行 write + edit 仍绑定目标
  {
    type: 'tools',
    calls: [
      { id: 'w-auto', name: 'write', args: { path: 'auto\u3000doc.txt', content: 'auto-fullwidth\n' } },
      { id: 'e-auto', name: 'edit', args: { path: 'auto\u3000doc.txt', edits: [{ oldText: 'auto-ascii-before', newText: 'auto-ascii-after' }] } }
    ]
  },
  { type: 'text', text: 'S4 done' }
]
let actionIndex = 0

const server: Server = createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    const action = ACTIONS[actionIndex++] ?? { type: 'text', text: 'fallback' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    if (action.type === 'tools') {
      action.calls.forEach((call, index) => {
        res.write(sse(chunk({
          tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }]
        })))
      })
      res.write(sse(chunk({}, 'tool_calls')))
    } else {
      res.write(sse(chunk({ content: action.text })))
      res.write(sse(chunk({}, 'stop', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })))
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

const engine = startEngine(home)
let port = 0

type ApprovalEvent = { requestId: string; callId?: string; toolName: string; summary: string; targetPath?: string }
type ToolCompletedEvent = { callId: string; isError: boolean; summary: string; fileRefs?: FileReference[] }

beforeAll(async () => {
  port = await listenLoopback(server)
  await initEngine(engine, {
    client: 'edit-approval-binding-it',
    providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }]
  })
}, 60_000)

afterAll(async () => {
  await engine.stop()
  await closeLoopback(server)
  removeDir(home)
  removeDir(ws)
})

async function runBatchAndApprove(
  sessionId: string,
  text: string,
  expectedApprovalCount: number
): Promise<{ approvals: ApprovalEvent[]; completed: Map<string, ToolCompletedEvent>; changes: TurnChangesSummary | undefined }> {
  const startIndex = engine.events.length
  const sub = await engine.send('agent.submit', { sessionId, text, model: 'mock', provider: 'custom/mock' })
  expect(sub.error).toBeUndefined()
  const sessionEvents = () => engine.events.slice(startIndex).filter(e => e.params.sessionId === sessionId)
  const approvalEvents = () => sessionEvents().filter(e => e.method === 'approval.request').map(e => e.params as unknown as ApprovalEvent)
  // 串行批准（pi 并行执行先逐个 await prepareToolCall，审批完才启动整批 execute）
  for (let i = 0; i < expectedApprovalCount; i++) {
    await expect.poll(() => approvalEvents().length, { timeout: 15_000 }).toBeGreaterThan(i)
    const req = approvalEvents()[i]
    const res = await engine.send('approval.respond', { requestId: req.requestId, approved: true })
    expect(res.error).toBeUndefined()
  }
  await expect.poll(
    () => sessionEvents().some(e => e.method === 'run.completed' || e.method === 'run.failed'),
    { timeout: 15_000 }
  ).toBe(true)
  const failed = sessionEvents().find(e => e.method === 'run.failed')
  expect(failed, JSON.stringify(failed?.params)).toBeUndefined()
  const completed = new Map<string, ToolCompletedEvent>()
  for (const event of sessionEvents()) {
    if (event.method === 'tool.completed') {
      const p = event.params as unknown as ToolCompletedEvent
      completed.set(p.callId, p)
    }
  }
  const list = await engine.send<TurnChangesSummary[]>('changes.get', { sessionId })
  expect(list.error).toBeUndefined()
  return { approvals: approvalEvents(), completed, changes: list.result?.at(-1) }
}

it('并行 write + edit 绑定审批目标：落盘、fileRefs 与改动采集全部一致，且长路径不截断', { timeout: 60_000 }, async () => {
  // 场景 1：ask 档全角空格 vs 普通空格
  const ascii = join(ws, 'plan notes.txt')
  const fullwidth = join(ws, 'plan\u3000notes.txt')
  writeFileSync(ascii, 'ascii-before\n')
  const s1 = (await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'ask' })).result!.id
  const r1 = await runBatchAndApprove(s1, '场景1', 2)
  const w1 = r1.approvals.find(a => a.callId === 'w-fw')!
  const e1 = r1.approvals.find(a => a.callId === 'e-fw')!
  expect(w1.targetPath).toBe(fullwidth)
  expect(e1.targetPath).toBe(ascii)
  expect(r1.completed.get('w-fw')?.isError).toBe(false)
  expect(r1.completed.get('e-fw')?.isError).toBe(false)
  expect(readFileSync(fullwidth, 'utf8')).toBe('written-fullwidth\n')
  expect(readFileSync(ascii, 'utf8')).toBe('ascii-after\n')
  expect(r1.completed.get('w-fw')?.fileRefs?.map(r => r.path)).toEqual([fullwidth])
  expect(r1.completed.get('e-fw')?.fileRefs?.map(r => r.path)).toEqual([ascii])
  expect(r1.changes?.items.map(i => [i.absolutePath, i.kind]).sort()).toEqual([
    [ascii, 'modified'],
    [fullwidth, 'added']
  ].sort())

  // 场景 2：ask 档直引号 vs 弯引号
  const curly = join(ws, 'note\u2019s.txt')
  const straight = join(ws, "note's.txt")
  writeFileSync(curly, 'curly-before\n')
  const s2 = (await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'ask' })).result!.id
  const r2 = await runBatchAndApprove(s2, '场景2', 2)
  expect(r2.approvals.find(a => a.callId === 'w-sq')?.targetPath).toBe(straight)
  expect(r2.approvals.find(a => a.callId === 'e-sq')?.targetPath).toBe(curly)
  expect(r2.completed.get('w-sq')?.isError).toBe(false)
  expect(r2.completed.get('e-sq')?.isError).toBe(false)
  expect(readFileSync(straight, 'utf8')).toBe('written-straight\n')
  expect(readFileSync(curly, 'utf8')).toBe('curly-after\n')
  expect(r2.completed.get('e-sq')?.fileRefs?.map(r => r.path)).toEqual([curly])
  expect(r2.changes?.items.map(i => [i.absolutePath, i.kind]).sort()).toEqual([
    [curly, 'modified'],
    [straight, 'added']
  ].sort())

  // 场景 3：超长嵌套路径 + 文件名含逗号，targetPath 完整未截断
  const longAbs = join(LONG_DIR, LONG_NAME)
  writeFileSync(longAbs, 'long-before\n')
  const s3 = (await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'ask' })).result!.id
  const r3 = await runBatchAndApprove(s3, '场景3', 1)
  expect(r3.approvals[0].targetPath).toBe(longAbs)
  expect(r3.approvals[0].targetPath!.length).toBeGreaterThan(80)
  expect(r3.approvals[0].targetPath!.endsWith(LONG_NAME)).toBe(true)
  expect(readFileSync(longAbs, 'utf8')).toBe('long-after\n')

  // 场景 4：auto 档并行 write + edit 仍绑定目标
  const autoAscii = join(ws, 'auto doc.txt')
  const autoFullwidth = join(ws, 'auto\u3000doc.txt')
  writeFileSync(autoAscii, 'auto-ascii-before\n')
  const s4 = (await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'auto' })).result!.id
  const r4 = await runBatchAndApprove(s4, '场景4', 0)
  expect(r4.completed.get('w-auto')?.isError).toBe(false)
  expect(r4.completed.get('e-auto')?.isError).toBe(false)
  expect(readFileSync(autoFullwidth, 'utf8')).toBe('auto-fullwidth\n')
  expect(readFileSync(autoAscii, 'utf8')).toBe('auto-ascii-after\n')
  expect(r4.completed.get('e-auto')?.fileRefs?.map(r => r.path)).toEqual([autoAscii])
  expect(r4.changes?.items.map(i => [i.absolutePath, i.kind]).sort()).toEqual([
    [autoAscii, 'modified'],
    [autoFullwidth, 'added']
  ].sort())
})
