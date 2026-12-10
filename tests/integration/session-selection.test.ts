/** 真 Host + pi：选择只保存、双会话隔离、运行快照和重启恢复。 */
import { createServer } from 'node:http'
import { join } from 'node:path'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import type { SessionSelection, SessionSummary, SessionMessagesResult } from '../../src/protocol'
import { chunk, closeLoopback, initEngine, listenLoopback, makeTempDir, removeDir, sse, startEngine } from './_support/harness'

it('各会话独立保存，运行中点选不改本轮，重启与失效保留身份', async () => {
  const home = makeTempDir('cogent-session-selection-')
  const bodies: Array<{ model: string; reasoning_effort?: string }> = []
  let release: (() => void) | undefined
  let captured!: () => void
  const entered = new Promise<void>(resolve => { captured = resolve })
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', value => { data += value })
    req.on('end', () => {
      bodies.push(JSON.parse(data) as typeof bodies[number])
      const answer = () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(sse(chunk({ content: 'ok' })))
        res.write(sse(chunk({}, 'stop', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })))
        res.end('data: [DONE]\n\n')
      }
      if (bodies.length <= 2) { release = answer; captured() } else answer()
    })
  })
  let engine = startEngine(home)
  const port = await listenLoopback(server)
  const providers = [{ id: 'custom/mock', name: '选择测试', baseUrl: `http://127.0.0.1:${port}/v1`, models: [],
    modelDefs: ['alpha', 'beta'].map(id => ({ id, reasoning: true, thinkingLevelMap: { off: 'off', low: 'low', high: 'high' } })) }]
  const alpha: SessionSelection = { model: { provider: 'custom/mock', id: 'alpha' }, thinkingLevel: 'high' }
  const beta: SessionSelection = { model: { provider: 'custom/mock', id: 'beta' }, thinkingLevel: 'low' }
  try {
    await initEngine(engine, { client: 'session-selection-test', providers })
    const a = (await engine.send<SessionSummary>('session.create', { cwd: home, selection: alpha })).result!
    const b = (await engine.send<SessionSummary>('session.create', { cwd: home, selection: beta })).result!
    expect(a.selection).toEqual(alpha); expect(b.selection).toEqual(beta)
    const submit = await engine.send('agent.submit', { sessionId: a.id, text: '第一轮', expectedSelectionRevision: 1 })
    expect(submit.error).toBeUndefined()
    await entered
    expect(bodies[0]).toMatchObject({ model: 'alpha', reasoning_effort: 'high' })
    expect((await engine.send('session.setSelection', { sessionId: a.id, selection: beta, expectedSelectionRevision: 1 })).error).toBeUndefined()
    const running = (await engine.send<SessionMessagesResult>('session.messages', { sessionId: a.id })).result!
    expect(running.summary?.selection).toEqual(beta)
    expect(running.appliedSelection?.selection).toEqual(alpha)
    release!(); release = undefined
    await engine.waitEvent('run.completed', params => params.sessionId === a.id)
    expect((await engine.send<SessionSummary[]>('session.list')).result?.find(item => item.id === a.id)?.selection).toEqual(beta)
    const rejected = await engine.send('agent.submit', { sessionId: a.id, text: '旧版本不能提交', expectedSelectionRevision: 1 })
    expect(rejected.error?.message).toContain('已更新')
    const nextEntered = new Promise<void>(resolve => { captured = resolve })
    const next = await engine.send('agent.submit', { sessionId: a.id, text: '第二轮', expectedSelectionRevision: 2 })
    expect(next.error).toBeUndefined()
    await nextEntered
    const changed = (await engine.send<SessionMessagesResult>('session.messages', { sessionId: a.id })).result!
    expect(changed.appliedSelection?.selection).toEqual(beta)
    expect(changed.runtime?.contextPending).toBe(true)
    release!(); release = undefined
    await engine.waitEvent('run.completed', params => params.sessionId === a.id)
    expect((await engine.send<SessionMessagesResult>('session.messages', { sessionId: a.id })).result?.runtime?.contextPending).toBe(false)
    expect(bodies[1]).toMatchObject({ model: 'beta', reasoning_effort: 'low' })

    // 用真实 rename 失败验证显式保存不发布候选，也不影响后续保存。
    const file = join(home, 'sessions', `${b.id}.json`)
    renameSync(file, `${file}.backup`); mkdirSync(file)
    expect((await engine.send('session.setSelection', { sessionId: b.id, selection: alpha })).error).toBeDefined()
    expect((await engine.send<SessionSummary[]>('session.list')).result?.find(item => item.id === b.id)?.selection).toEqual(beta)
    rmSync(file, { recursive: true }); renameSync(`${file}.backup`, file)
    expect((await engine.send('session.setSelection', { sessionId: b.id, selection: alpha })).error).toBeUndefined()
    expect(bodies).toHaveLength(2)
    await engine.stop()
    engine = startEngine(home)
    await initEngine(engine, { client: 'session-selection-restart', providers })
    const restored = (await engine.send<SessionSummary[]>('session.list')).result!
    expect(restored.find(item => item.id === a.id)?.selection).toEqual(beta)
    expect(restored.find(item => item.id === b.id)?.selection).toEqual(alpha)
    await engine.send('credentials.remove', { providerId: 'custom/mock' })
    expect((await engine.send('agent.submit', { sessionId: b.id, text: '没有凭据' })).error?.message).toContain('凭据')
    expect((await engine.send<SessionMessagesResult>('session.messages', { sessionId: b.id })).result?.summary?.selection).toEqual(alpha)
    expect(bodies).toHaveLength(2)
    await engine.send('credentials.set', { providerId: 'custom/mock', apiKey: 'test-restored' })
    expect((await engine.send('agent.submit', { sessionId: b.id, text: '配置修复' })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === b.id)
    expect(bodies.at(-1)).toMatchObject({ model: 'alpha', reasoning_effort: 'high' })

    // 旧摘要没有选择时，首次打开恢复原分支，不能借其他会话当前选择。
    await engine.stop()
    const oldFile = join(home, 'sessions', `${a.id}.json`)
    const stored = JSON.parse(readFileSync(oldFile, 'utf8')) as { summary: SessionSummary }
    delete stored.summary.selection; delete stored.summary.selectionRevision
    writeFileSync(oldFile, JSON.stringify(stored))
    engine = startEngine(home)
    await initEngine(engine, { client: 'session-selection-migration', providers })
    expect((await engine.send<SessionMessagesResult>('session.messages', { sessionId: a.id })).result?.summary?.selection).toEqual(beta)
  } finally {
    release?.()
    await engine.stop(); await closeLoopback(server); removeDir(home)
  }
}, 60000)
