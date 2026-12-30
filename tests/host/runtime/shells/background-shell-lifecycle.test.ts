/**
 * 后台 Shell 生命周期、通知两阶段提交、项目换根隔离、回退、上下文与工作区投影回归
 * （真 SessionManager + loopback SSE，对应 M1 审计修复清单 P1-3/P1-4/P2-1/P2-2/P2-4/P2-5/P2-6 及关闭对照）。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { InspectStore, JsonStorageDriver } from '../../../../src/host/storage'
import { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { McpRuntimeManager } from '../../../../src/host/runtime/mcp/runtime'
import { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SessionManager } from '../../../../src/host/runtime/session/manager'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'
import { SkillStore } from '../../../../src/host/runtime/skills/store'
import { WorkspaceStatusBridge } from '../../../../src/host/runtime/workspace-context/status'
import { SHELL_NOT_FOUND_ERROR } from '../../../../src/host/runtime/shells'

vi.setConfig({ testTimeout: 60_000 })

const PROVIDER = 'custom/shell-lifecycle-e2e'
const MODEL = 'e2e-model'

interface Step { text?: string; calls?: Array<{ name: string; args: object }> }
interface CapturedRequest {
  messages: Array<{ role: string; content: unknown }>
  tools?: Array<{ function: { name: string } }>
}

let root: string
let ws: string
let hostRoot: string
let server: Server
let runtime: ModelRuntime
let mcpRuntime: McpRuntimeManager
let manager: SessionManager
let projects: ProjectRegistry
let script: Step[]
let chats: CapturedRequest[]
let events: Array<{ method: string; params: unknown }>
let callSeq: number
let sessionId: string
const savedRuntimeResourcesDir = process.env.COGENT_RUNTIME_RESOURCES_DIR
const savedUsageWorker = process.env.COGENT_USAGE_WORKER

beforeEach(async (ctx) => {
  if (process.platform === 'win32') {
    process.env.COGENT_RUNTIME_RESOURCES_DIR = resolve('resources/runtime')
  }
  const builtUsageWorker = resolve('out/main/usage-worker.js')
  process.env.COGENT_USAGE_WORKER = builtUsageWorker
  root = mkdtempSync(join(tmpdir(), 'cogent-shell-lifecycle-'))
  ws = join(root, 'ws')
  hostRoot = join(root, 'home')
  mkdirSync(ws)
  mkdirSync(hostRoot)
  script = []
  chats = []
  events = []
  callSeq = 0
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (part: Buffer) => { body += part.toString() })
    request.on('end', () => {
      if (body.includes('"tools"')) chats.push(JSON.parse(body) as CapturedRequest)
      const step = body.includes('"tools"') ? script.shift() : { text: '会话标题' }
      const frame = (delta: object, finish: string | null) => ({
        id: 'shell-lifecycle', object: 'chat.completion.chunk', created: 0, model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }]
      })
      const usage = { prompt_tokens: 12_000, completion_tokens: 2, total_tokens: 12_002 }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (step?.calls !== undefined) {
        const tool_calls = step.calls.map((call, index) => ({
          index,
          id: `call-${callSeq++}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) }
        }))
        response.write(`data: ${JSON.stringify(frame({ role: 'assistant', tool_calls }, null))}\n\n`)
        response.write(`data: ${JSON.stringify({ ...frame({}, 'tool_calls'), usage })}\n\n`)
      } else {
        response.write(`data: ${JSON.stringify(frame({ role: 'assistant', content: step?.text ?? '' }, null))}\n\n`)
        response.write(`data: ${JSON.stringify({ ...frame({}, 'stop'), usage })}\n\n`)
      }
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  runtime = await ModelRuntime.create({
    modelsPath: null,
    modelsStorePath: join(root, 'models-cache.json'),
    refreshOnCreate: false,
    credentials: {
      read: () => Promise.resolve(undefined),
      list: () => Promise.resolve([]),
      modify: () => Promise.resolve(undefined),
      delete: () => Promise.resolve(undefined)
    }
  })
  await runtime.setRuntimeApiKey(PROVIDER, 'test-key')
  const storage = new JsonStorageDriver(hostRoot)
  const mcpConfig = new McpConfigStore(hostRoot)
  mcpRuntime = new McpRuntimeManager({ config: mcpConfig, hostRoot })
  const registry = new AgentRegistry(hostRoot)
  projects = new ProjectRegistry(storage)
  const enableShell = !ctx.task.name.includes('[disabled]')
  manager = new SessionManager(
    new CredentialRegistry(),
    storage,
    (method, params) => { events.push({ method, params }) },
    projects,
    new ApprovalRegistry(hostRoot),
    mcpConfig,
    new SkillStore(hostRoot, join(hostRoot, 'agents')),
    new InspectStore(hostRoot),
    runtime,
    hostRoot,
    mcpRuntime,
    undefined,
    undefined,
    registry,
    enableShell
  )
  manager.syncCustomProviders([{
    id: PROVIDER,
    name: 'Shell 生命周期回归',
    baseUrl,
    models: [],
    modelDefs: [{ id: MODEL, reasoning: false, input: ['text' as const], contextWindow: 128_000, maxTokens: 4_096 }]
  }], [])
  sessionId = manager.create({ cwd: ws, permissionMode: 'auto' }).id
})

afterEach(async () => {
  if (savedRuntimeResourcesDir === undefined) delete process.env.COGENT_RUNTIME_RESOURCES_DIR
  else process.env.COGENT_RUNTIME_RESOURCES_DIR = savedRuntimeResourcesDir
  if (savedUsageWorker === undefined) delete process.env.COGENT_USAGE_WORKER
  else process.env.COGENT_USAGE_WORKER = savedUsageWorker
  await manager.shutdown()
  await mcpRuntime.disposeAll()
  server.closeAllConnections()
  await new Promise<void>((done) => { server.close(() => done()) })
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const terminals = () => events.filter((event) => event.method === 'run.completed' || event.method === 'run.failed')
const until = (assert: () => void): Promise<void> => vi.waitFor(assert, { timeout: 15_000 })
const submit = (text = 'go', desktopOrigin = true) =>
  manager.submitInput({ sessionId, text, model: MODEL, provider: PROVIDER }, undefined, desktopOrigin)
const sessionState = () => (manager as unknown as {
  sessions: Map<string, { pi?: { compact: (...args: unknown[]) => Promise<unknown>; sessionManager: { appendMessage: (msg: unknown) => string } }; workspace?: { cwd: string } }>
}).sessions.get(sessionId)!
const jobRecords = () => (manager.shellService as unknown as {
  jobs: Map<string, { callId: string; notificationState: string; userStopNoticeSent: boolean }>
}).jobs

const firstTurn = async (): Promise<void> => {
  script.push({ text: 'ready' })
  submit('init')
  await until(() => expect(terminals()).toHaveLength(1))
}

const mockJob = async (command = 'printf "sample"; exit 7', turnId = 'turn1', callId = 'c1', timeoutSec?: number): Promise<string> => {
  const started = await manager.shellService!.start({
    sessionId,
    turnId,
    callId,
    command,
    cwd: ws,
    isAllowed: () => true,
    timeoutSec
  })
  return started.summary.jobId
}

const readJob = async (jobId: string, waitMs = 5_000) =>
  (await manager.shellService!.readOutput({ sessionId, jobId, waitMs })).result

const launchGated = async (command = 'while [ ! -f release ]; do sleep 0.05; done; exit 7'): Promise<string> => {
  const before = terminals().length
  script.push(
    { calls: [{ name: 'bash', args: { command, run_in_background: true } }] },
    { text: 'started' }
  )
  submit('launch')
  await until(() => expect(terminals()).toHaveLength(before + 1))
  const running = manager.listShellJobs(sessionId).find((j) => j.status === 'running')
  expect(running).toBeDefined()
  return running!.jobId
}

describe('Background Shell session lifecycle regressions', () => {
  it('routes completion that arrived during manual compaction automatically when compaction ends', async () => {
    const id = await launchGated()
    const pi = sessionState().pi!
    let enter!: () => void
    let finish!: () => void
    const started = new Promise<void>((r) => { enter = r })
    const gate = new Promise<void>((r) => { finish = r })
    const stub = vi.spyOn(pi, 'compact').mockImplementationOnce(async () => {
      enter()
      await gate
      return { tokensBefore: 200, estimatedTokensAfter: 99 }
    })
    script.push({ text: 'observed failure' })
    const operation = manager.compactSession(sessionId)
    await started
    writeFileSync(join(ws, 'release'), '')
    expect((await readJob(id)).status).toBe('failed')
    expect(jobRecords().get(id)?.notificationState).toBe('pending')
    finish()
    await operation
    stub.mockRestore()

    await until(() => expect(terminals()).toHaveLength(2))
    const autoStarts = events.filter((e) => e.method === 'run.started' && (e.params as { origin?: { kind?: string } }).origin?.kind === 'shell')
    expect(autoStarts).toHaveLength(1)
    expect(jobRecords().get(id)?.notificationState).toBe('done')
  })

  it('retires old Shell jobs and pending notices on project root change while keeping them on rename-only', async () => {
    const project = projects.create('root-test', [ws])
    sessionId = manager.create({ projectId: project.id, permissionMode: 'auto' }).id
    const id = await launchGated()
    manager.shellService!.deferDelivery(sessionId)
    writeFileSync(join(ws, 'release'), '')
    expect((await readJob(id)).status).toBe('failed')

    // 仅重命名（根目录未变）不应清理旧作业。
    await manager.updateProject(project.id, 'renamed-only', [ws])
    expect(manager.listShellJobs(sessionId).some((j) => j.jobId === id)).toBe(true)

    // 更换根目录后旧作业和待送提醒均须退场隔离。
    const newRoot = join(root, 'second')
    mkdirSync(newRoot)
    await manager.updateProject(project.id, 'renamed-only', [newRoot])
    expect(manager.listShellJobs(sessionId)).toEqual([])
    await expect(readJob(id)).rejects.toThrow(SHELL_NOT_FOUND_ERROR)

    script.push({ text: 'second root' })
    submit('new project directory')
    await until(() => expect(terminals()).toHaveLength(2))
    expect(sessionState().workspace?.cwd).toBe(newRoot)
    const stale = chats.at(-1)!.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(id))
    expect(stale).toBe(false)
  })

  it('preserves pending failure notice, user-stop notice, and partial multi-prefix batch on appendMessage failure', async () => {
    await firstTurn()
    manager.shellService!.deferDelivery(sessionId)

    // 场景 A：待送失败提醒在 appendMessage 前失败 -> 保持 pending，中间 HTTP 请求不消费，重试桌面输入收到 1 次。
    const failId = await mockJob('printf "boom"; exit 7', 't-a', 'c-fail')
    expect((await readJob(failId)).status).toBe('failed')
    expect(jobRecords().get(failId)?.notificationState).toBe('pending')

    const piMgr = sessionState().pi!.sessionManager
    const origAppend = piMgr.appendMessage.bind(piMgr)
    let failCount = 0
    const failStub = vi.spyOn(piMgr, 'appendMessage').mockImplementation((message: unknown) => {
      if (failCount === 0 && JSON.stringify(message).includes('[cogent:shell]')) {
        failCount++
        throw new Error('simulated transcript write error')
      }
      return origAppend(message)
    })
    submit('fault-1')
    await until(() => expect(terminals()).toHaveLength(2))
    failStub.mockRestore()
    expect(failCount).toBe(1)
    expect(jobRecords().get(failId)?.notificationState).toBe('pending')

    // 非桌面 HTTP 请求不得消费暂存通知。
    script.push({ text: 'http reply' })
    submit('http-in-between', false)
    await until(() => expect(terminals()).toHaveLength(3))
    expect(chats.at(-1)!.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(failId))).toBe(false)
    expect(jobRecords().get(failId)?.notificationState).toBe('pending')

    script.push({ text: 'retry ok' })
    submit('retry desktop')
    await until(() => expect(terminals()).toHaveLength(4))
    expect(chats.at(-1)!.messages.filter((m) => m.role === 'user' && JSON.stringify(m.content).includes(failId))).toHaveLength(1)
    expect(jobRecords().get(failId)?.notificationState).toBe('done')

    // 场景 B：双条前缀（用户点停 + 失败提醒）里第 2 条写入失败 -> 第 1 条已确认不重发，第 2 条重试送达。
    const stopId = await mockJob('sleep 5', 't-b', 'c-stop')
    expect((await manager.stopShellJob(sessionId, stopId)).status).toBe('stopped')
    manager.shellService!.deferDelivery(sessionId)
    const failId2 = await mockJob('printf "boom2"; exit 9', 't-b', 'c-fail-2')
    expect((await readJob(failId2)).status).toBe('failed')

    let shellWrites = 0
    const secondFailStub = vi.spyOn(piMgr, 'appendMessage').mockImplementation((message: unknown) => {
      if (JSON.stringify(message).includes('[cogent:shell]')) {
        shellWrites++
        if (shellWrites === 2) throw new Error('simulated second prefix error')
      }
      return origAppend(message)
    })
    submit('fault-second')
    await until(() => expect(terminals()).toHaveLength(5))
    secondFailStub.mockRestore()
    expect(shellWrites).toBe(2)
    expect(jobRecords().get(stopId)?.userStopNoticeSent).toBe(true)
    expect(jobRecords().get(failId2)?.notificationState).toBe('pending')

    script.push({ text: 'recovered second' })
    submit('retry second')
    await until(() => expect(terminals()).toHaveLength(6))
    const finalMsgs = chats.at(-1)!.messages.filter((m) => m.role === 'user')
    expect(finalMsgs.filter((m) => JSON.stringify(m.content).includes(stopId))).toHaveLength(1)
    expect(finalMsgs.filter((m) => JSON.stringify(m.content).includes(failId2))).toHaveLength(1)
    expect(jobRecords().get(failId2)?.notificationState).toBe('done')
  })

  it('keeps earlier turn job when rewinding a later turn that reused the same tool callId', async () => {
    const startAndStop = async (text: string): Promise<string> => {
      callSeq = 0
      const before = terminals().length
      script.push(
        { calls: [{ name: 'bash', args: { command: 'sleep 8', run_in_background: true } }] },
        { text: 'started' }
      )
      submit(text)
      await until(() => expect(terminals()).toHaveLength(before + 1))
      const running = manager.listShellJobs(sessionId).find((j) => j.status === 'running')
      expect(running).toBeDefined()
      await manager.stopShellJob(sessionId, running!.jobId)
      return running!.jobId
    }

    const oldId = await startAndStop('turn one')
    const newId = await startAndStop('turn two')
    expect(jobRecords().get(oldId)?.callId).toBe(jobRecords().get(newId)?.callId)

    const entryId = manager.messages(sessionId).find((m) => m.role === 'user' && m.content === 'turn two')?.fileContext?.userEntryId
    expect(entryId).toBeTruthy()
    await manager.rewind(sessionId, entryId!)
    expect(manager.listShellJobs(sessionId).map((j) => j.jobId)).toEqual([oldId])
  })

  it('executes 30-day timeout job normally without premature timeout', async () => {
    const id = await mockJob('sleep 0.4; echo finished', 'turn', 'timer', 2_592_000)
    const output = await readJob(id)
    expect(output.status).toBe('exited')
    expect(output.stopReason).toBeUndefined()
    expect(output.text).toContain('finished')
  })

  it('[disabled] exposes no phantom shell tools in cold, live, replay context, or outbound requests', async () => {
    expect(manager.shellService).toBeUndefined()
    const shellNames = (at?: string) =>
      manager.context(sessionId, at).parts.find((p) => p.kind === 'tools')?.items.map((i) => i.name).filter((n) => n.startsWith('shell_')) ?? []
    expect(shellNames()).toEqual([])
    await firstTurn()
    expect(shellNames()).toEqual([])
    const point = manager.context(sessionId).series.at(-1)
    expect(point?.id).toBeTruthy()
    expect(shellNames(point!.id)).toEqual([])
    const sentTools = (chats.at(-1)!.tools ?? []).map((t) => t.function.name).filter((n) => n.startsWith('shell_'))
    expect(sentTools).toEqual([])
  })

  it('excludes carried shell notice from live and replay user turn counts while counting real user [cogent:shell] text', async () => {
    await firstTurn()
    manager.shellService!.deferDelivery(sessionId)
    const id = await mockJob()
    await readJob(id)
    script.push({ text: 'received' })
    submit('[cogent:shell] my real user message')
    await until(() => expect(terminals()).toHaveLength(2))

    const users = manager.messages(sessionId).filter((m) => m.role === 'user' && !m.hidden)
    expect(users).toHaveLength(2)
    const liveContext = manager.context(sessionId)
    const replayContext = manager.context(sessionId, liveContext.series.at(-1)!.id)
    expect(liveContext.turns).toBe(2)
    expect(replayContext.turns).toBe(2)
    expect(chats.at(-1)!.messages.filter((m) => m.role === 'user' && JSON.stringify(m.content).includes(id))).toHaveLength(1)
  })

  it('keeps workspace snapshot anchored during same-turn shell steer while letting real user [cogent:shell] anchor it', async () => {
    sessionId = manager.create({ cwd: ws, permissionMode: 'ask' }).id
    const bridge = new WorkspaceStatusBridge(() => {})
    const obs = bridge.bind(sessionId, {
      bindingId: 'b-d9',
      snapshot: {
        status: 'ok',
        observedAt: 1,
        revision: 3,
        panel: 'visible',
        total: 1,
        omitted: 0,
        visibleTabId: 't',
        selectedTabId: 't',
        tabs: [{ id: 't', kind: 'browser', title: 'snapshot-d9' }]
      }
    })
    const approvals = () => events.filter((e) => e.method === 'approval.request').map((e) => (e.params as { requestId: string }).requestId)
    script.push(
      { calls: [{ name: 'bash', args: { command: 'while [ ! -f release ]; do sleep 0.05; done; exit 0', run_in_background: true } }] },
      { calls: [{ name: 'bash', args: { command: 'printf checkpoint' } }] },
      { text: 'finished' }
    )
    try {
      manager.submitInput({ sessionId, text: 'same turn', model: MODEL, provider: PROVIDER }, obs, true)
      await until(() => expect(approvals()).toHaveLength(1))
      manager.respondApproval(approvals()[0], true)
      await until(() => expect(approvals()).toHaveLength(2))
      writeFileSync(join(ws, 'release'), '')
      const id = manager.listShellJobs(sessionId)[0].jobId
      expect((await readJob(id)).status).toBe('exited')
      manager.respondApproval(approvals()[1], true)
      await until(() => expect(terminals().length).toBeGreaterThanOrEqual(1))
      const positions = (req: CapturedRequest) => ({
        snapshot: req.messages.findIndex((m) => JSON.stringify(m.content).includes('snapshot-d9')),
        user: req.messages.findIndex((m) => JSON.stringify(m.content).includes('same turn')),
        notice: req.messages.findIndex((m) => JSON.stringify(m.content).includes('[cogent:shell]'))
      })
      const sent = chats.slice(0, 3).map(positions)
      expect(sent[0].snapshot).toBeGreaterThanOrEqual(0)
      expect(sent[2].notice).toBeGreaterThanOrEqual(0)
      expect(sent[2].snapshot).toBe(sent[0].snapshot)

      // 对照：真实用户输入以 [cogent:shell] 开头时，工作区快照仍锚在该条用户消息后。
      const obs2 = bridge.bind(sessionId, {
        bindingId: 'b-d9-user',
        snapshot: {
          status: 'ok',
          observedAt: 2,
          revision: 4,
          panel: 'visible',
          total: 1,
          omitted: 0,
          visibleTabId: 't2',
          selectedTabId: 't2',
          tabs: [{ id: 't2', kind: 'browser', title: 'snapshot-user-prefix' }]
        }
      })
      const before2 = terminals().length
      script.push({ text: 'ok-user-prefix' })
      manager.submitInput({ sessionId, text: '[cogent:shell] user typed prefix', model: MODEL, provider: PROVIDER }, obs2, true)
      await until(() => expect(terminals()).toHaveLength(before2 + 1))
      await delay(50)
      const lastReq = chats.at(-1)!
      const userIdx = lastReq.messages.findIndex((m) => m.role === 'user' && JSON.stringify(m.content).includes('user typed prefix'))
      const snapIdx = lastReq.messages.findIndex((m) => JSON.stringify(m.content).includes('snapshot-user-prefix'))
      expect(userIdx).toBeGreaterThan(0)
      expect(snapIdx).toBe(userIdx + 1)
    } finally {
      bridge.dispose()
    }
  })

  it.each(['shell_output', 'shell_stop', 'shell_list'] as const)(
    'keeps first-turn background job after rewinding a later turn that only called %s',
    async (tool) => {
      const jobId = await launchGated('printf KEEP_JOB; while [ ! -f release ]; do sleep 0.05; done')
      if (tool !== 'shell_stop') {
        await manager.stopShellJob(sessionId, jobId)
      }
      script.push({ calls: [{ name: tool, args: tool === 'shell_list' ? {} : { job_id: jobId } }] }, { text: 'queried' })
      submit('later action')
      await until(() => expect(terminals()).toHaveLength(2))
      const entryId = manager.messages(sessionId).find((m) => m.role === 'user' && m.content === 'later action')?.fileContext?.userEntryId
      expect(entryId).toBeTruthy()
      await manager.rewind(sessionId, entryId!)
      expect(manager.listShellJobs(sessionId).map((j) => j.jobId)).toEqual([jobId])
      expect((await readJob(jobId)).jobId).toBe(jobId)
    }
  )

  it('keeps shell notice hidden and delivered once when writing cogent.shell-origin.v1 mirror entry fails', async () => {
    await firstTurn()
    manager.shellService!.deferDelivery(sessionId)
    const id = await mockJob()
    expect((await readJob(id)).status).toBe('failed')

    const pm = sessionState().pi!.sessionManager as unknown as {
      appendCustomEntry: (customType: string, data: unknown) => string
      getEntries: () => Array<{ type: string; message?: { role?: string; content?: unknown } }>
    }
    const origAppendCustom = pm.appendCustomEntry.bind(pm)
    let faultCount = 0
    const stub = vi.spyOn(pm, 'appendCustomEntry').mockImplementation((kind: string, data: unknown) => {
      if (faultCount === 0 && kind === 'cogent.shell-origin.v1') {
        faultCount++
        throw new Error('simulated failure writing origin')
      }
      return origAppendCustom(kind, data)
    })
    submit('fault')
    await until(() => expect(terminals()).toHaveLength(2))
    stub.mockRestore()
    expect(faultCount).toBe(1)

    const visibleShellUsers = () => manager.messages(sessionId).filter((m) => m.role === 'user' && m.content.includes(id))
    expect(visibleShellUsers()).toHaveLength(0)

    script.push({ text: 'recovered' })
    submit('retry')
    await until(() => expect(terminals()).toHaveLength(3))
    expect(visibleShellUsers()).toHaveLength(0)
    expect(chats.at(-1)!.messages.filter((m) => m.role === 'user' && JSON.stringify(m.content).includes(id))).toHaveLength(1)
    expect(pm.getEntries().filter((e) => e.message?.role === 'user' && JSON.stringify(e.message.content).includes(id))).toHaveLength(1)
  })
})
