/**
 * 真 Host 上的受管默认会话工作目录（docs/模块/工作区与项目.md）：无 cwd 创建、draftId 幂等回执、
 * 重启接管、入口校验、prepareDraft 语义，以及首次请求的系统提示词 / cwd 指向同一受管目录。
 */
import { createServer, type Server } from 'node:http'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RpcErrorCode, type ProjectCreateResult, type SessionPrepareDraftResult, type SessionSummary } from '../../src/protocol'
import { chunk, closeLoopback, initEngine, listenLoopback, makeTempDir, removeDir, sse, startEngine, type EngineHandle } from './_support/harness'

async function mockModel(body: { request: string }): Promise<Server> {
  const server = createServer((request, response) => {
    request.on('data', (data: Buffer) => { body.request += data.toString() })
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(sse(chunk({ content: '好的' })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
    })
  })
  await listenLoopback(server)
  return server
}

it('无 cwd 的 session.create 落受管目录；draftId 幂等回执跨重启成立；入口校验与 prepareDraft 语义', async () => {
  const home = makeTempDir('cogent-draft-workspace-')
  const observed = { request: '' }
  const server = await mockModel(observed)
  let engine: EngineHandle | undefined
  let created!: SessionSummary
  const draftId = '44444444-4444-4444-8444-444444444444'
  try {
    engine = startEngine(home)
    const port = (server.address() as { port: number }).port
    await initEngine(engine, { client: 'draft-workspace-it', providers: [
      { id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'], modelDefs: [{ id: 'mock', contextWindow: 64000 }] }
    ] })

    // 1. 显式 draftId：受管目录 = <数据根>/workspace/draft-<id>，重复创建返回同一会话
    created = (await engine.send<SessionSummary>('session.create', { draftId, title: '草稿甲' })).result!
    expect(created).toMatchObject({ managedWorkspace: true, title: '草稿甲' })
    expect(created.cwd).toBe(join(home, 'workspace', `draft-${draftId}`))
    expect(existsSync(created.cwd!)).toBe(true)
    expect(readFileSync(join(home, 'drafts', `${draftId}.json`), 'utf8')).toContain(created.id)
    expect((await engine.send('session.create', { draftId })).result).toEqual({ ...created })
    expect((await engine.send('session.create', { draftId, cwd: home })).result).toEqual({ ...created })
    expect((await engine.send<SessionPrepareDraftResult>('session.prepareDraft', { draftId, reuse: true })).result).toEqual({ draftId, cwd: created.cwd, created: false })

    // 2. 无参 / 仅标题（直驱协议、外部 MCP、HTTP 客户端）：同样分配独立受管目录，不再是用户主目录
    const bare = (await engine.send<SessionSummary>('session.create', {})).result!
    const titled = (await engine.send<SessionSummary>('session.create', { title: '只有标题' })).result!
    for (const summary of [bare, titled]) {
      expect(summary.managedWorkspace).toBe(true)
      expect(summary.cwd!.startsWith(join(home, 'workspace', 'draft-'))).toBe(true)
      expect(summary.cwd).not.toBe(homedir())
    }
    expect(new Set([bare.cwd, titled.cwd, created.cwd]).size).toBe(3)

    // 3. prepareDraft：首次准备建目录，之后幂等；reuse 对未准备过的草稿报错且不留目录
    const fresh = (await engine.send<SessionPrepareDraftResult>('session.prepareDraft', { draftId: 'fresh-draft' })).result!
    expect(fresh).toMatchObject({ created: true, cwd: join(home, 'workspace', 'draft-fresh-draft') })
    expect((await engine.send('session.prepareDraft', { draftId: 'fresh-draft' })).result).toMatchObject({ created: false })
    expect((await engine.send('session.prepareDraft', { draftId: 'never', reuse: true })).error?.code).toBe(RpcErrorCode.InvalidParams)
    expect(existsSync(join(home, 'workspace', 'draft-never'))).toBe(false)
    rmSync(fresh.cwd, { recursive: true, force: true })
    expect((await engine.send('session.prepareDraft', { draftId: 'fresh-draft' })).error?.message).toContain('不存在或已被移走')
    expect((await engine.send('session.prepareDraft', { draftId: 'fresh-draft' })).result).toBeUndefined()
    expect(existsSync(fresh.cwd)).toBe(false)

    // 4. 入口校验：draftId 形状与 prepareDraft 参数形状
    for (const [method, params] of [
      ['session.create', { draftId: '../escape' }],
      ['session.create', { draftId: '' }],
      ['session.create', { draftId: 'UPPER-CASE' }],
      ['session.prepareDraft', { draftId: 'a/b' }],
      ['session.prepareDraft', { draftId: 'UPPER-CASE' }],
      ['session.prepareDraft', { draftId: 'ok', reuse: 'yes' }],
      ['session.prepareDraft', {}]
    ] as const) expect((await engine.send(method, params)).error?.code, `${method} ${JSON.stringify(params)}`).toBe(RpcErrorCode.InvalidParams)
    expect((await engine.send('session.list')).result).toHaveLength(3)

    // 5. 首次请求：系统提示词的工作区声明与 cwd 段都是受管目录，不出现主目录回退
    await engine.send('agent.submit', { sessionId: created.id, text: '你好', model: 'mock', provider: 'custom/mock', thinkingLevel: 'off' })
    await engine.waitEvent('run.completed', (params) => params.sessionId === created.id, 30_000)
    const declared = created.cwd!.replaceAll('\\', '/')
    expect(observed.request).toContain('# 工作区')
    expect(observed.request).toContain(declared)
    // pi 追加的 <cwd> 段（JSON 体里的换行是转义的 \n）同样是受管目录，不是主目录回退
    expect(observed.request).toContain(`<cwd>\\n${declared}\\n</cwd>`)
    expect(observed.request).not.toContain(`<cwd>\\n${homedir().replaceAll('\\', '/')}\\n</cwd>`)
  } finally {
    await engine?.stop()
    await closeLoopback(server)
  }

  // 6. 重启：接管事实来自会话文档，幂等回执与目录复核照旧；被移走的目录只报缺失
  try {
    engine = startEngine(home)
    await engine.send('initialize', { client: 'draft-workspace-it-2', protocolVersion: 3 })
    expect((await engine.send<SessionSummary>('session.create', { draftId })).result!.id).toBe(created.id)
    expect((await engine.send('session.list')).result).toHaveLength(3)
    rmSync(created.cwd!, { recursive: true, force: true })
    expect((await engine.send('session.prepareDraft', { draftId })).error?.message).toContain('不存在或已被移走')
    expect((await engine.send<SessionSummary>('session.create', { draftId })).result!.id).toBe(created.id)
    expect(existsSync(created.cwd!)).toBe(false)
    expect((await engine.send('session.list')).result).toHaveLength(3)
  } finally { await engine.stop(); engine = undefined }
  // 历史无根会话（旧盘文档）重启后原样：不迁入受管目录
  const legacy = 'legacy-rootless'
  writeFileSync(join(home, 'sessions', `${legacy}.json`), JSON.stringify({ version: 2, piCwd: homedir(),
    summary: { id: legacy, title: '旧会话', createdAt: 1, updatedAt: 1, permissionMode: 'ask' } }))
  try {
    engine = startEngine(home)
    await engine.send('initialize', { client: 'draft-workspace-it-3', protocolVersion: 3 })
    const restored = (await engine.send<SessionSummary[]>('session.list')).result!.find((summary) => summary.id === legacy)!
    expect(restored.cwd).toBeUndefined()
    expect(restored.managedWorkspace).toBeUndefined()
    expect(existsSync(join(home, 'workspace', `draft-${legacy}`))).toBe(false)
  } finally { await engine?.stop(); removeDir(home) }
})

it('项目与显式 cwd 的创建回执独立于根，跨重启幂等且不搬已准备的默认目录', async () => {
  const home = makeTempDir('cogent-draft-project-'), workspace = makeTempDir('cogent-draft-project-root-')
  let engine = startEngine(home)
  let projectSession!: SessionSummary, explicitSession!: SessionSummary
  try {
    await engine.send('initialize', { client: 'draft-project', protocolVersion: 3 })
    const project = (await engine.send<ProjectCreateResult>('project.create', { name: '项目', cwds: [workspace] })).result!.summary
    const prepared = (await engine.send<SessionPrepareDraftResult>('session.prepareDraft', { draftId: 'project-create' })).result!
    writeFileSync(join(prepared.cwd, '保留.txt'), '不搬迁')
    projectSession = (await engine.send<SessionSummary>('session.create', { draftId: 'project-create', projectId: project.id })).result!
    explicitSession = (await engine.send<SessionSummary>('session.create', { draftId: 'explicit-create', cwd: workspace })).result!
    expect(projectSession).toMatchObject({ projectId: project.id })
    expect(projectSession.cwd).toBeUndefined()
    expect(projectSession.managedWorkspace).toBeUndefined()
    expect(explicitSession).toMatchObject({ cwd: workspace })
    expect(explicitSession.managedWorkspace).toBeUndefined()
    expect((await engine.send('session.create', { draftId: 'project-create', cwd: home })).result).toEqual(projectSession)
    expect((await engine.send('session.create', { draftId: 'explicit-create' })).result).toEqual(explicitSession)
    expect(readFileSync(join(prepared.cwd, '保留.txt'), 'utf8')).toBe('不搬迁')
    expect(existsSync(join(home, 'workspace', 'draft-explicit-create'))).toBe(false)
    const stored = JSON.parse(readFileSync(join(home, 'sessions', `${projectSession.id}.json`), 'utf8')) as { creationDraftId: string; summary: SessionSummary }
    expect(stored.creationDraftId).toBe('project-create')
    expect(stored.summary).not.toHaveProperty('creationDraftId')
    await engine.stop()
    engine = startEngine(home)
    await engine.send('initialize', { client: 'draft-project-restart', protocolVersion: 3 })
    expect((await engine.send('session.create', { draftId: 'project-create' })).result).toEqual(projectSession)
    expect((await engine.send('session.create', { draftId: 'explicit-create', cwd: home })).result).toEqual(explicitSession)
    expect((await engine.send('session.list')).result).toHaveLength(2)
  } finally { await engine.stop(); removeDir(home); removeDir(workspace) }
})
